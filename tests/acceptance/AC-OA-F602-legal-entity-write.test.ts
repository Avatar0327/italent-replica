import { randomUUID } from 'node:crypto';
import { contractCompanies, eq, sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { legalEntityApi } from './AC-OA-F574-support.js';
import { transferWorld } from './AC-OA-11cb-support.js';
import { only } from './AC-OA-head-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const BUTTON = 'setLegalEntity';
const START = '2026-01-01';
const LATER = '2026-12-01';

async function setup(label: string) {
  const w = await transferWorld(testDb().db, label);
  const company = await w.otherLegalCompany();
  const path = (orgId = w.a) => `/api/tenant/org/organizations/${orgId}/legal-entity`;
  const write = (
    over: {
      companyId?: string;
      startDate?: string;
      orgId?: string;
      revision?: number;
      key?: string;
    } = {},
  ) =>
    w.call('POST', path(over.orgId), {
      ifMatch: over.revision ?? 0,
      idempotencyKey: over.key,
      body: { companyId: over.companyId ?? company, startDate: over.startDate ?? START },
    });
  const read = (asOf: string, orgId?: string) => w.call('GET', `${path(orgId)}?asOf=${asOf}`);
  return { w, company, write, read, ...legalEntityApi(w) };
}

async function status(response: Response, expected: number, code?: string, reason?: string) {
  expect(response.status, await response.clone().text()).toBe(expected);
  if (code) {
    const error = await response.json();
    expect(error).toMatchObject({ error: { code, ...(reason ? { details: { reason } } : {}) } });
  }
}

it('AC-OA-F602 / AC-OA-09：追加后 F-574 和 HTTP 按生效日解析，重放不重复写，变更日志记录前后法人', async () => {
  const { w, company, write, read, attribution } = await setup('f602-chain');
  const laterCompany = await w.otherLegalCompany();
  const first = await write();
  await status(first, 201);
  expect(first.headers.get('etag')).toBe('"1"');

  const options = { companyId: laterCompany, startDate: LATER, revision: 1, key: randomUUID() };
  const second = await write(options);
  await status(second, 201);
  expect(second.headers.get('etag')).toBe('"2"');
  const replay = await write(options);
  await status(replay, 201);
  expect(await replay.json()).toEqual(await second.json());

  expect(await attribution(w.a, '2025-12-31')).toBeNull();
  expect((await attribution(w.a, '2026-11-30'))?.companyId).toBe(company);
  expect((await attribution(w.a, LATER))?.companyId).toBe(laterCompany);
  const historical = await read('2026-11-30');
  await status(historical, 200);
  expect(historical.headers.get('etag')).toBe('"2"');
  expect(await historical.json()).toMatchObject({ companyId: company, startDate: START });
  const current = await read(LATER);
  await status(current, 200);
  expect(await current.json()).toMatchObject({ companyId: laterCompany, startDate: LATER });

  const audits = await w.inTenant(async (tx) =>
    resultRows<{ id: string; before: unknown; after: unknown }>(
      await tx.execute(sql`SELECT id, before, after FROM audit_events WHERE object_id = ${w.a}
        AND action = 'org.legal-entity.append' ORDER BY after->>'startDate'`),
    ),
  );
  expect(audits).toMatchObject([
    { before: null, after: { companyId: company } },
    { before: { companyId: company }, after: { companyId: laterCompany } },
  ]);
  const url = `/api/tenant/audit/data-changes/${audits[1]!.id}`;
  const audit = await w.call('GET', url);
  await status(audit, 200);
  expect(await audit.json()).toMatchObject({ before: { companyId: company }, after: { companyId: laterCompany } });

  w.access.hiddenFields.add('companyId');
  const trimmed = await read(LATER);
  await status(trimmed, 200);
  expect(await trimmed.json()).not.toHaveProperty('companyId');
  const trimmedAudit = await w.call('GET', url);
  await status(trimmedAudit, 200);
  const auditBody = await trimmedAudit.json();
  expect(auditBody).not.toHaveProperty('before.companyId');
  expect(auditBody).not.toHaveProperty('after.companyId');
  expect(JSON.stringify(auditBody)).not.toContain(laterCompany);

  w.access.deniedButtons.add(BUTTON);
  await status(await w.call('GET', url), 404, 'NOT_FOUND');
});

it('AC-OA-F602：有组织更新权但缺法人归属按钮时读写均 403，撤回按钮或字段编辑权后也不能重放', async () => {
  const { w, write, read } = await setup('f602-revocation');
  w.access.deniedButtons.add(BUTTON);
  await status(await write(), 403, 'FORBIDDEN');
  await status(await read(START), 403, 'FORBIDDEN');
  w.access.deniedButtons.delete(BUTTON);

  const options = { key: randomUUID() };
  await status(await write(options), 201);
  w.access.deniedButtons.add(BUTTON);
  await status(await read(START), 403, 'FORBIDDEN');
  await status(await write(options), 403, 'FORBIDDEN');
  w.access.deniedButtons.delete(BUTTON);

  w.access.deniedFields.add('companyId');
  await status(await read(START), 403, 'FORBIDDEN');
  await status(await write(options), 403, 'FORBIDDEN');
  w.access.deniedFields.delete('companyId');

  w.access.org = only(w.b);
  await status(await read(START), 404, 'NOT_FOUND');
  await status(await write(options), 404, 'NOT_FOUND');
});

it('AC-OA-F602：不存在、外租户或停用的法人不落库，外租户部门与缺失部门同口径', async () => {
  const { w, company, write, read, attribution } = await setup('f602-local');
  const other = await setup('f602-other');
  for (const companyId of [randomUUID(), other.company]) {
    await status(await write({ companyId }), 400, 'VALIDATION_FAILED', 'ORG_LEGAL_ENTITY_COMPANY_UNAVAILABLE');
  }
  await w.inTenant((tx) =>
    tx.update(contractCompanies).set({ enabled: false }).where(eq(contractCompanies.id, company)),
  );
  await status(await write(), 400, 'VALIDATION_FAILED', 'ORG_LEGAL_ENTITY_COMPANY_UNAVAILABLE');
  for (const orgId of [randomUUID(), other.w.a]) {
    await status(await write({ orgId }), 404, 'NOT_FOUND');
    await status(await read(START, orgId), 404, 'NOT_FOUND');
  }
  await status(
    await write({ startDate: '2019-12-31' }),
    400,
    'VALIDATION_FAILED',
    'ORG_LEGAL_ENTITY_DEPARTMENT_INACTIVE',
  );
  expect(await attribution(w.a, START)).toBeNull();
});

it('AC-OA-F602：同日冲突、倒插、过期 revision、同键异内容均不生成新版本', async () => {
  const { w, write, attribution } = await setup('f602-conflict');
  const key = randomUUID();
  await status(await write({ key }), 201);
  await status(await write({ key, startDate: LATER }), 409, 'IDEMPOTENCY_CONFLICT');
  await status(await write({ startDate: LATER }), 409, 'REVISION_CONFLICT');
  await status(await write({ revision: 1 }), 409, 'CONFLICT', 'ORG_LEGAL_ENTITY_DATE_CONFLICT');
  await status(await write({ revision: 1, startDate: '2025-12-31' }), 409, 'ORG_FUTURE_VERSION_EXISTS');
  expect((await attribution(w.a, LATER))?.versionNo).toBe(1);
});
