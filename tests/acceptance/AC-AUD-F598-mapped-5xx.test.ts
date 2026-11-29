/**
 * F-598 第 3 轮：执行器外层把异常再映射成别的状态的出口（并发中止 → 409、约束错误 → 400 / 409 / 503）。
 * 失败命令审计由 runCommand 在错误离开执行器时就写（那时外层映射尚未发生），只能凭原异常补 500；
 * 本文件在业务写入阶段（早于命令台账写入）注入原异常，走真实 HTTP，断言：
 * 响应是外层映射后的状态、审计 http_status 是实际响应状态而不是 500、本人原键回查 4xx 为 200 failed、映射成 503 仍为 404（F-120 口径）。
 * 22023 → 500 → 404 的正例仍在 AC-AUD-F598-5xx-class。不含命令结果作废回执（归 F-599）。
 */
import { randomUUID } from 'node:crypto';
import { auditCommandFailures, sql, withTenant, type Db } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as approvalDefinitions from '../../apps/api/src/modules/approval/definitions.js';
import * as offerApproval from '../../apps/api/src/modules/offer/approval.js';
import * as fieldCatalog from '../../apps/api/src/modules/talent-review/field-catalog.js';
import { offerApprovalWorld } from './AC-OF-BE14a3-support.js';
import { boundWorld, calcBody, calcItem, catalogVersion } from './AC-TR-F082-support.js';
import { seedTenantWithMember, tenantApi } from './support/tenant-api.js';

const database = useTestDb();

afterEach(() => {
  vi.restoreAllMocks();
});

const pgError = (code: string) => Object.assign(new Error('合成数据库错误'), { code });

/** 在业务表写入阶段（早于命令台账写入）抛出指定 SQLSTATE；用完撤掉触发器。 */
async function withFault<T>(db: Db, table: string, code: string, run: () => Promise<T>): Promise<T> {
  const name = `f598_fault_${randomUUID().replaceAll('-', '')}`;
  await db.execute(
    sql.raw(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic fault' USING ERRCODE = '${code}'; END $$`),
  );
  await db.execute(
    sql.raw(`CREATE TRIGGER ${name} BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}()`),
  );
  try {
    return await run();
  } finally {
    await db.execute(sql.raw(`DROP TRIGGER ${name} ON ${table}`));
    await db.execute(sql.raw(`DROP FUNCTION ${name}()`));
  }
}

type Requester = (method: string, path: string, user: string, options?: object) => Promise<Response>;

/** 断言：租户内唯一的失败审计按请求原键记实际响应状态，本人按同一原键回查 200 failed（5xx 仍 404）。 */
async function expectAuditedAs(
  response: Response,
  tenantId: string,
  userId: string,
  request: Requester,
  commandId: string,
  expected: { status: number; errorCode: string; code: string },
) {
  expect(response.status, await response.clone().text()).toBe(expected.status);
  expect(((await response.clone().json()) as { error: { code: string } }).error.code).toBe(expected.code);
  const rows = await withTenant(database().db, tenantId, (tx) => tx.select().from(auditCommandFailures));
  expect(rows).toEqual([
    expect.objectContaining({
      commandId,
      outcome: 'business_failed',
      errorCode: expected.errorCode,
      httpStatus: expected.status,
    }),
  ]);
  const lookup = await request('GET', `/api/tenant/commands/${commandId}/result`, userId);
  // F-120：4xx 是确定失败，回查 200 failed；5xx（含映射成 503）仍按结果未知处理，回查 404
  const definite = expected.status < 500;
  expect(lookup.status, await lookup.clone().text()).toBe(definite ? 200 : 404);
  if (definite) expect(await lookup.json()).toMatchObject({ status: 'failed' });
}

async function plainWorld(tag: string) {
  const { tenant, user } = await seedTenantWithMember(database().db, tag);
  const api = tenantApi(database().db);
  const request: Requester = (method, path, userId, options = {}) =>
    api.request(method, path, { user: userId, tenant: tenant.id, ...options });
  return { tenant, user, api, request };
}

describe('F-598 第 3 轮 C 类：外层包住执行器、审计写完才映射', () => {
  it('人才盘点字段（concurrentOr）：40001 → 409 CONFLICT，审计记 409，回查 200 failed', async () => {
    const w = await plainWorld('f598-tr-field');
    const commandId = randomUUID();
    const response = await withFault(database().db, 'talent_review_fields', '40001', () =>
      w.request('POST', '/api/tenant/talent-review/fields', w.user.id, {
        ifMatch: 0,
        idempotencyKey: commandId,
        body: { code: 'f598_field', name: '合成字段', kind: 'number', group: 'result' },
      }),
    );
    await expectAuditedAs(response, w.tenant.id, w.user.id, w.request, commandId, {
      status: 409,
      errorCode: '40001',
      code: 'CONFLICT',
    });
  });

  it('人才盘点计算规则（concurrentOr）：40P01 → 409 CONFLICT，审计记 409，回查 200 failed', async () => {
    const w = await boundWorld(database().db, 'f598-tr-calc');
    const [target] = [await w.numberField(), await w.field('number', { name: '合成源' })];
    const body = calcBody([calcItem(target, '盘点对象.合成源 + 1')], {
      fieldCatalogVersion: await catalogVersion(database().db, w),
    });
    vi.spyOn(fieldCatalog, 'shareLockFieldCatalog').mockRejectedValueOnce(pgError('40P01'));
    const commandId = randomUUID();
    const response = await w.post(body, { idempotencyKey: commandId });
    const request: Requester = (method, path, userId) =>
      w.api.request(method, path, { user: userId, tenant: w.as.tenant });
    await expectAuditedAs(response, w.as.tenant, w.as.user, request, commandId, {
      status: 409,
      errorCode: '40P01',
      code: 'CONFLICT',
    });
  });

  it.each([
    ['23514', 400, 'VALIDATION_FAILED'],
    ['23505', 409, 'CONFLICT'],
    ['22023', 503, 'SERVICE_UNAVAILABLE'],
  ] as const)(
    '人员档案序码设置（safe 捕获执行器内异常）：%s → %d %s，审计记实际状态',
    async (sqlstate, status, code) => {
      const w = await plainWorld(`f598-order-${sqlstate}`);
      const commandId = randomUUID();
      const response = await withFault(database().db, 'personnel_order_settings', sqlstate, () =>
        w.request('PUT', '/api/tenant/personnel/order-code/settings', w.user.id, {
          ifMatch: 0,
          idempotencyKey: commandId,
          body: { enabled: true, items: [{ field: 'code', direction: 'asc', enabled: true }] },
        }),
      );
      await expectAuditedAs(response, w.tenant.id, w.user.id, w.request, commandId, {
        status,
        errorCode: sqlstate,
        code,
      });
    },
  );

  it('合同（模块边界）：执行器内抛 40001 → 409 REVISION_CONFLICT，审计记 409，回查 200 failed', async () => {
    const w = await plainWorld('f598-contract-inner');
    const commandId = randomUUID();
    const response = await withFault(database().db, 'contract_settings', '40001', () =>
      w.request('PUT', '/api/tenant/contracts/settings', w.user.id, {
        ifMatch: 0,
        idempotencyKey: commandId,
        body: {},
      }),
    );
    await expectAuditedAs(response, w.tenant.id, w.user.id, w.request, commandId, {
      status: 409,
      errorCode: '40001',
      code: 'REVISION_CONFLICT',
    });
  });

  it('360（模块边界）：执行器内抛 40001 → 409 REVISION_CONFLICT，审计记 409，回查 200 failed', async () => {
    const w = await plainWorld('f598-s360-inner');
    const commandId = randomUUID();
    const response = await withFault(database().db, 'survey360_settings', '40001', () =>
      w.request('PUT', '/api/tenant/survey360/settings', w.user.id, {
        ifMatch: 0,
        idempotencyKey: commandId,
        body: { finePermission: true },
      }),
    );
    await expectAuditedAs(response, w.tenant.id, w.user.id, w.request, commandId, {
      status: 409,
      errorCode: '40001',
      code: 'REVISION_CONFLICT',
    });
  });

  it('审批中心（LOCK_CONFLICTS）：55P03 → 409 CONFLICT，审计记 409，回查 200 failed', async () => {
    const w = await plainWorld('f598-approval-lock');
    vi.spyOn(approvalDefinitions, 'installPresets').mockRejectedValueOnce(pgError('55P03'));
    const commandId = randomUUID();
    const response = await w.request('POST', '/api/tenant/approval/presets/install', w.user.id, {
      ifMatch: 0,
      idempotencyKey: commandId,
    });
    await expectAuditedAs(response, w.tenant.id, w.user.id, w.request, commandId, {
      status: 409,
      errorCode: '55P03',
      code: 'CONFLICT',
    });
  });

  it('Offer（lockConflict）：失效遇 40P01 → 409 CONFLICT，审计记 409，回查 200 failed', async () => {
    const w = await offerApprovalWorld(database().db, 'f598-offer-lock');
    const offer = await w.social(w.applicant);
    await w.json(await w.submitRaw(offer));
    vi.spyOn(offerApproval, 'lockOfferBatches').mockRejectedValueOnce(pgError('40P01'));
    const commandId = randomUUID();
    const response = await w.invalidateRaw(await w.get(offer.id), w.applicant, { idempotencyKey: commandId });
    const request: Requester = (method, path, userId) => w.request(userId, method, path);
    await expectAuditedAs(response, w.tenant.id, w.applicant.userId, request, commandId, {
      status: 409,
      errorCode: '40P01',
      code: 'CONFLICT',
    });
  });

  it('对照：未映射的原异常仍是 500，审计记 500，回查 404（保留 22023 → 500 → 404 口径）', async () => {
    const w = await plainWorld('f598-contract-500');
    const commandId = randomUUID();
    const response = await withFault(database().db, 'contract_settings', '22023', () =>
      w.request('PUT', '/api/tenant/contracts/settings', w.user.id, {
        ifMatch: 0,
        idempotencyKey: commandId,
        body: {},
      }),
    );
    expect(response.status, await response.clone().text()).toBe(500);
    const rows = await withTenant(database().db, w.tenant.id, (tx) => tx.select().from(auditCommandFailures));
    expect(rows).toEqual([expect.objectContaining({ commandId, errorCode: '22023', httpStatus: 500 })]);
    const lookup = await w.request('GET', `/api/tenant/commands/${commandId}/result`, w.user.id);
    expect(lookup.status, await lookup.clone().text()).toBe(404);
  });
});
