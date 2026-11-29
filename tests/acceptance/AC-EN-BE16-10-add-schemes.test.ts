import { randomUUID } from 'node:crypto';
import { auditEvents, eq, withTenant } from '@italent/db';
import { expect, it } from 'vitest';
import { json, START, world, type Code, type Explanation, type Receipt } from './AC-EN-BE16-10-support.js';

type Scheme = Receipt & {
  name: string;
  orgId: string;
  validityDays: number;
  enabled: boolean;
  fields: { code: string; required: boolean }[];
};
const fields = [
  { code: 'name', required: true },
  { code: 'mobile', required: true },
  { code: 'email', required: false },
];

it('AC-EN-BE16-10 添加方案：有效期默认 30、范围 1～365，白名单字段，组织须在设置范围内', async () => {
  const w = await world('ZZ_BE16_SCHEME_INPUT', { now: new Date(START) });
  const body = { name: 'ZZ_BE16_SCHEME', orgId: w.org.id, fields };
  w.rights.admin = false;
  await json(await w.request('POST', '/add-schemes', { ifMatch: 0, body }), 403);
  w.rights.admin = true;
  w.rights.edit = false;
  await json(await w.request('POST', '/add-schemes', { ifMatch: 0, body }), 403);
  w.rights.edit = true;
  for (const bad of [
    { ...body, validityDays: 0 },
    { ...body, validityDays: 366 },
    { ...body, fields: [{ code: 'bankCard', required: true }] },
    { ...body, fields: [{ code: 'mobile', required: true }] },
    { ...body, fields: [{ code: 'name', required: false }] },
    { ...body, fields: [...fields, fields[0]] },
    { ...body, extra: true },
  ])
    await json(await w.request('POST', '/add-schemes', { ifMatch: 0, body: bad }), 400);
  await json(await w.request('POST', '/add-schemes', { ifMatch: 0, body: { ...body, orgId: randomUUID() } }), 404);
  const created = await json<Receipt>(await w.request('POST', '/add-schemes', { ifMatch: 0, body }), 201);
  expect(created).toMatchObject({ revision: 1, status: 'saved' });
  const detail = await json<Scheme>(await w.request('GET', '/add-schemes/' + created.id), 200);
  expect(detail).toMatchObject({ name: 'ZZ_BE16_SCHEME', orgId: w.org.id, validityDays: 30, enabled: true, fields });
  const { items } = await json<{ items: Scheme[] }>(await w.request('GET', '/add-schemes'), 200);
  expect(items.map(({ id }) => id)).toEqual([created.id]);
  const max = await json<Receipt>(
    await w.request('POST', '/add-schemes', { ifMatch: 0, body: { ...body, name: 'ZZ_BE16_MAX', validityDays: 365 } }),
    201,
  );
  expect((await json<Scheme>(await w.request('GET', '/add-schemes/' + max.id), 200)).validityDays).toBe(365);
  await json(await w.request('POST', '/add-schemes', { ifMatch: 0, body }), 409);
});

it('AC-EN-BE16-10 方案按 DEC-983 归档：沿用编辑权，范围外 404，重放重新检查权限，写审计', async () => {
  const w = await world('ZZ_BE16_SCHEME_ARCHIVE', { now: new Date(START) });
  const created = await w.scheme('ZZ_BE16_SCHEME');
  const path = '/add-schemes/' + created.id;
  const orgIds = w.rights.settingsOrgs;
  w.rights.settingsOrgs = [];
  expect(await json(await w.request('GET', '/add-schemes'), 200)).toEqual({ items: [] });
  await json(await w.request('GET', path), 404);
  await json(await w.request('PATCH', path, { ifMatch: 1, body: { name: 'ZZ_BE16_HIDDEN' } }), 404);
  w.rights.settingsOrgs = orgIds;
  await json(await w.request('PATCH', path, { ifMatch: 7, body: { name: 'ZZ_BE16_STALE' } }), 409);
  const saved = await json<Receipt>(
    await w.request('PATCH', path, { ifMatch: 1, body: { name: 'ZZ_BE16_UPDATED' } }),
    200,
  );
  expect(saved.revision).toBe(2);
  await json(await w.request('DELETE', path, { ifMatch: 1 }), 409);
  const commandId = randomUUID();
  const archive = { ifMatch: saved.revision, idempotencyKey: commandId };
  expect((await w.request('DELETE', path, archive)).status).toBe(204);
  expect((await w.request('DELETE', path, archive)).status).toBe(204);
  w.rights.edit = false;
  await json(await w.request('DELETE', path, archive), 403);
  w.rights.edit = true;
  await json(await w.request('GET', path), 404);
  await json(await w.request('PATCH', path, { ifMatch: 3, body: { name: 'ZZ_BE16_AGAIN' } }), 404);
  const audit = await withTenant(w.db, w.tenant, (tx) =>
    tx.select().from(auditEvents).where(eq(auditEvents.commandId, commandId)),
  );
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({ action: 'onboarding.addSchemes.archive', objectId: created.id });
});

it('AC-EN-BE16-10 方案的目标组织、字段、有效期变化或停用、归档，在同一事务撤销旧添加码；改名不影响', async () => {
  const w = await world('ZZ_BE16_SCHEME_REVOKE', { now: new Date(START) });
  const scheme = await w.scheme('ZZ_BE16_SCHEME', { fields });
  const path = '/add-schemes/' + scheme.id;
  const codeStatus = async (id: string) =>
    (await json<{ items: Code[] }>(await w.request('GET', '/codes?purpose=add_pending'), 200)).items.find(
      (item) => item.id === id,
    )!.status;
  const available = async (token: string) =>
    (await json<Explanation>(await w.explain('add_pending', token), 200)).available;
  let revision = 1;
  const patch = async (body: Record<string, unknown>) => {
    const receipt = await json<Receipt>(await w.request('PATCH', path, { ifMatch: revision, body }), 200);
    revision = receipt.revision;
  };
  let code = await w.issue({ purpose: 'add_pending', schemeId: scheme.id });
  let token = await w.tokenOf(code.id);
  await patch({ name: 'ZZ_BE16_RENAMED' });
  expect(await codeStatus(code.id)).toBe('active');
  expect(await available(token)).toBe(true);
  for (const change of [{ fields: [fields[0]!, fields[1]!] }, { validityDays: 60 }, { enabled: false }]) {
    await patch(change);
    expect(await codeStatus(code.id), JSON.stringify(change)).toBe('revoked');
    expect(await available(token)).toBe(false);
    if ('enabled' in change) {
      await json(
        await w.request('POST', '/codes', { ifMatch: 0, body: { purpose: 'add_pending', schemeId: scheme.id } }),
        409,
      );
      await patch({ enabled: true });
    }
    code = await w.issue({ purpose: 'add_pending', schemeId: scheme.id });
    token = await w.tokenOf(code.id);
  }
  expect((await w.request('DELETE', path, { ifMatch: revision })).status).toBe(204);
  expect(await codeStatus(code.id)).toBe('revoked');
  expect(await available(token)).toBe(false);
  await json(
    await w.request('POST', '/codes', { ifMatch: 0, body: { purpose: 'add_pending', schemeId: scheme.id } }),
    404,
  );
});
