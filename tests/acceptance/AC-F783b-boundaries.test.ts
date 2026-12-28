import './support/exit-gate-enforced.js';
import { randomUUID } from 'node:crypto';
import {
  auditEvents,
  commandLedger,
  eq,
  onboardingIntegrationPlans,
  platformCommandLedger,
  sql,
  tenantSettingOverrides,
  tenants,
  withTenant,
  withPlatform,
  type Db,
} from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, expect, it, vi } from 'vitest';
import * as commands from '../../apps/api/src/commands.js';
import * as platformRoutes from '../../apps/api/src/modules/succession/platform-routes.js';
import { seedTenantWithMember, tenantApi } from './support/tenant-api.js';
import { newUser, provision, seedOperator } from './support/platform-api.js';
import { withLedgerFault, resultPath } from './support/f537-rollback.js';
import { conflict, failures, expectPlatformFailure } from './AC-F783b-support.js';
import { FUTURE_LAST_WORK_DATE, handoverWorld } from './AC-EXIT-handover-support.js';
import { prepWorld, json } from './AC-EN-BE16-06-support.js';
import { offerApprovalWorld } from './AC-OF-BE14a3-support.js';
import { flowWorld } from './AC-OA-approval-support.js';
import { BASE as adjustmentBase } from './AC-OA-head-support.js';
import { base, world } from './support/integration-plans-world.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
afterEach(() => {
  vi.restoreAllMocks();
});
const fault = (code = '40P01') => Object.assign(new Error('合成数据库异常，不应返回给用户'), { code });
const internal = { code: 'INTERNAL_ERROR', message: '服务器内部错误' };

// 只替换选中命令的业务回调，保留真实写入、事务回滚、失败回查与外层错误处理。
function interruptCommand(at: number, code = '40P01', before = false) {
  const run = commands.runCommand;
  let index = 0;
  return vi.spyOn(commands, 'runCommand').mockImplementation((db, ctx, command) => {
    if (++index !== at) return run(db, ctx, command);
    return run(db, ctx, {
      ...command,
      execute: async (tx, key) => {
        if (!before) await command.execute(tx, key);
        throw fault(code);
      },
    });
  });
}

async function setting(db: Db) {
  const { tenant, user } = await seedTenantWithMember(db, 'f783b');
  const as = { tenant: tenant.id, user: user.id };
  const key = randomUUID();
  const api = tenantApi(db);
  const put = (client = api) =>
    client.request('PUT', '/api/tenant/settings/audit.retention', {
      ...as,
      ifMatch: 0,
      idempotencyKey: key,
      body: { value: { queryMonths: 1, retainMonths: 1 } },
    });
  const read = () =>
    withTenant(db, tenant.id, async (tx) => ({
      revisions: (
        await tx.select().from(tenantSettingOverrides).where(eq(tenantSettingOverrides.key, 'audit.retention'))
      ).map((r) => r.revision),
      ledger: (await tx.select().from(commandLedger).where(eq(commandLedger.commandId, key))).map(
        (r) => r.responseStatus,
      ),
    }));
  return { tenant: tenant.id, key, put, read, lookup: () => api.request('GET', resultPath(key), as) };
}

it('AC-F783b-D2 执行期死锁回查为确定失败，原键原内容重发后再重放只写一次', async () => {
  const { db } = database();
  const w = await setting(db);
  const log = vi.spyOn(console, 'error');
  const spy = interruptCommand(1);
  const response = await w.put();
  expect(spy).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith('40P01');
  expect(await w.read()).toEqual({ revisions: [], ledger: [] });
  expect.soft(response.status).toBe(409);
  expect.soft(await response.json()).toEqual({ error: conflict });
  expect
    .soft(await failures(db, w.tenant, w.key))
    .toEqual([expect.objectContaining({ outcome: 'business_failed', httpStatus: 409, errorCode: '40P01' })]);
  const lookup = await w.lookup();
  expect.soft(lookup.status).toBe(200);
  expect.soft(await lookup.json()).toMatchObject({ status: 'failed', httpStatus: 409, commandId: w.key });
  expect((await w.put()).status).toBe(200);
  expect((await w.put()).status).toBe(200);
  expect(await w.read()).toEqual({ revisions: [1], ledger: [200] });
  expect(await (await w.lookup()).json()).toMatchObject({ status: 'succeeded', httpStatus: 200 });
});

function ledgerRows(db: Db, tenant: string, key: string) {
  return withTenant(db, tenant, (tx) => tx.select().from(commandLedger).where(eq(commandLedger.commandId, key)));
}

async function expectInternalDeadlock(db: Db, tenant: string, key: string, response: Response) {
  expect.soft(response.status).toBe(500);
  expect.soft(await response.json()).toEqual({ error: internal });
  expect
    .soft(await failures(db, tenant, key))
    .toEqual([expect.objectContaining({ outcome: 'business_failed', httpStatus: 500, errorCode: '40P01' })]);
}

it('AC-F783b-D2 P2-1 成功台账写入遇死锁仍为 500，原键作废且不可重用', async () => {
  const { db } = database();
  const w = await setting(db);
  const afterInsert = vi.fn(() => {
    throw fault();
  });
  const response = await w.put(tenantApi(withLedgerFault(db, afterInsert)));
  expect(afterInsert).toHaveBeenCalledTimes(1);
  await expectInternalDeadlock(db, w.tenant, w.key, response);
  expect(await w.read()).toEqual({ revisions: [], ledger: [409] });
  const rows = await ledgerRows(db, w.tenant, w.key);
  expect(rows[0]!.responseBody).toEqual({ code: 'COMMAND_VOIDED', rollbackHttpStatus: 500 });
  const result = await w.lookup();
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ commandId: w.key, status: 'not_executed', httpStatus: 500 });
  const retry = await w.put();
  expect(retry.status).toBe(409);
  expect(await retry.json()).toEqual({ error: { code: 'COMMAND_VOIDED', message: '原命令已作废，请核对后重新提交' } });
  expect(await w.read()).toEqual({ revisions: [], ledger: [409] });
  expect(await ledgerRows(db, w.tenant, w.key)).toEqual(rows);
});

it.each(['55P03', '40001', '22023'])('AC-F783b-D5 未映射的 %s 仍是 500，回查 404', async (code) => {
  const { db } = database();
  const w = await setting(db);
  interruptCommand(1, code);
  const response = await w.put();
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: internal });
  expect(await failures(db, w.tenant, w.key)).toEqual([
    expect.objectContaining({ httpStatus: 500, errorCode: code, outcome: 'business_failed' }),
  ]);
  expect((await w.lookup()).status).toBe(404);
});

it('AC-F783b-D4 写入回执后提交失联仍为 RESULT_UNKNOWN', async () => {
  const { db } = database();
  const w = await setting(db);
  const response = await w.put(tenantApi(withLedgerFault(db, () => {}, true)));
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { details: { reason: 'RESULT_UNKNOWN', commandId: w.key } } });
  expect(await failures(db, w.tenant, w.key)).toEqual([
    expect.objectContaining({ outcome: 'unknown', httpStatus: null }),
  ]);
  expect((await w.lookup()).status).toBe(404);
});

it('AC-F783b-D4 存储故障仍为 STORAGE_UNWRITABLE', async () => {
  const { db } = database();
  const w = await setting(db);
  interruptCommand(1, '53100');
  const response = await w.put();
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { details: { reason: 'STORAGE_UNWRITABLE' } } });
  expect(await failures(db, w.tenant, w.key)).toEqual([
    expect.objectContaining({ outcome: 'storage_unwritable', httpStatus: null }),
  ]);
});

it('AC-F783b-D4 成功台账已提交，独立投影抛 40P01，失败审计不覆盖成功回查', async () => {
  const { db } = database();
  const w = await setting(db);
  const run = commands.runCommand;
  vi.spyOn(commands, 'runCommand').mockImplementationOnce(async (...args) => {
    await run(...args);
    return commands.projectBatchReceipt(db, args[1], async () => {
      throw fault();
    });
  });
  const res = await w.put();
  expect(res.status).toBe(500);
  expect(await w.read()).toEqual({ revisions: [1], ledger: [200] });
  expect(await failures(db, w.tenant, w.key)).toEqual([
    expect.objectContaining({ errorCode: '40P01', httpStatus: 500 }),
  ]);
  expect(await (await w.lookup()).json()).toMatchObject({ status: 'succeeded', httpStatus: 200 });
});

// 只拦截整单只读快照的台账查询，保留命令事务、失败回查和审计使用的真实连接。
function interruptSnapshotLedger(db: Db) {
  const transaction = db.transaction.bind(db);
  const hit = vi.fn(() => {
    throw fault();
  });
  vi.spyOn(db, 'transaction').mockImplementation((fn, config) =>
    transaction(async (tx) => {
      if (config?.accessMode === 'read only' && config.isolationLevel === 'repeatable read') {
        const select = tx.select.bind(tx);
        tx.select = ((...args: Parameters<typeof select>) => {
          const query = select(...args);
          query.from = new Proxy(query.from, {
            apply(target, receiver, tables) {
              if (tables[0] === commandLedger) hit();
              return Reflect.apply(target, receiver, tables);
            },
          });
          return query;
        }) as typeof tx.select;
      }
      return fn(tx);
    }, config),
  );
  return hit;
}

it('AC-F783b-D4 P2-3 组织调整重放在整单快照读台账时死锁仍为 500，原提交不变', async () => {
  const { db } = database();
  const w = await flowWorld(db, 'f783b-snapshot');
  const { id } = await w.draft();
  const key = randomUUID();
  const ifMatch = await w.revisionOf(id);
  const submit = () => w.call('POST', `${adjustmentBase}/${id}/submit`, { ifMatch, idempotencyKey: key, body: {} });
  const committed = async () => ({
    ledger: await ledgerRows(db, w.tenant.id, key),
    audits: await withTenant(db, w.tenant.id, async (tx) => {
      const events = await tx.select().from(auditEvents).where(eq(auditEvents.objectId, id));
      return events.filter((event) => event.action === 'org-adjustment.submit');
    }),
    state: await w.state(id),
  });
  expect((await submit()).status).toBe(200);
  const before = await committed();
  expect(before.ledger).toEqual([expect.objectContaining({ responseStatus: 200 })]);
  expect(before.audits).toHaveLength(1);
  expect(before.state.approval).toBe(1);
  const hit = interruptSnapshotLedger(db);
  const replay = await submit();
  expect(hit).toHaveBeenCalledTimes(1);
  await expectInternalDeadlock(db, w.tenant.id, key, replay);
  expect(await committed()).toEqual(before);
});

const revision = { code: 'REVISION_CONFLICT', message: '数据正在变更，请刷新后显式重提' };
const moduleCases = [
  ['合同', 'PUT', 'contracts/settings', {}, revision],
  ['360', 'PUT', 'survey360/settings', { finePermission: true }, revision],
  [
    '审批',
    'POST',
    'approval/presets/install',
    {},
    {
      code: 'CONFLICT',
      message: '单据正被他人处理，请刷新后重试',
      details: { reason: 'APPROVAL_CONCURRENT_CONFLICT' },
    },
  ],
  [
    '电子签',
    'POST',
    'esign/records/remind',
    { items: [{ id: randomUUID(), revision: 1 }] },
    {
      code: 'CONFLICT',
      message: '签署任务正被并发处理，请刷新后重试',
      details: { reason: 'ESIGN_CONCURRENT_CONFLICT' },
    },
  ],
  [
    '人才盘点',
    'POST',
    'talent-review/fields',
    { code: 'f783b', name: '合成字段', kind: 'number', group: 'result' },
    { ...conflict, message: '并发写入冲突，请刷新后显式重提' },
  ],
] as const;
it.each(moduleCases)('AC-F783b-D3 %s 保留模块的 40P01 映射与审计', async (_module, method, path, body, error) => {
  const { db } = database();
  const { tenant, user } = await seedTenantWithMember(db, 'f783b-mapped');
  const key = randomUUID();
  interruptCommand(1, '40P01', true);
  const res = await tenantApi(db).request(method, '/api/tenant/' + path, {
    body,
    user: user.id,
    tenant: tenant.id,
    idempotencyKey: key,
    ifMatch: 0,
  });
  expect(res.status, await res.clone().text()).toBe(409);
  expect(await res.json()).toEqual({ error });
  expect(await failures(db, tenant.id, key)).toEqual([
    expect.objectContaining({ httpStatus: 409, errorCode: '40P01' }),
  ]);
});

it('AC-F783b-D3 Offer 仍使用 OFFER_CONCURRENT_CONFLICT', async () => {
  const { db } = database();
  const w = await offerApprovalWorld(db, 'f783b-offer');
  const offer = await w.social(w.applicant);
  await w.json(await w.submitRaw(offer));
  const key = randomUUID();
  const target = await w.get(offer.id);
  interruptCommand(1, '40P01', true);
  const response = await w.invalidateRaw(target, w.applicant, { idempotencyKey: key });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: {
      code: 'CONFLICT',
      message: 'Offer 正被并发处理，请刷新后重试',
      details: { reason: 'OFFER_CONCURRENT_CONFLICT' },
    },
  });
  expect(await failures(db, w.tenant.id, key)).toEqual([
    expect.objectContaining({ httpStatus: 409, errorCode: '40P01' }),
  ]);
});

async function batchFailure(tenant: string, key: string, response: Response, ...statuses: (number | null)[]) {
  expect(response.status, await response.clone().text()).toBe(500);
  expect(await response.json()).toEqual({ error: internal });
  const { db } = database();
  const recorded = await failures(db, tenant, key);
  // 总回执失败时执行器和批量外层都以原键记一条，外层没有补状态。
  expect(recorded).toHaveLength(statuses.length);
  expect(recorded).toEqual(
    expect.arrayContaining(statuses.map((httpStatus) => expect.objectContaining({ errorCode: '40P01', httpStatus }))),
  );
  const ledger = await withTenant(db, tenant, (tx) =>
    tx.select().from(commandLedger).where(eq(commandLedger.commandId, key)),
  );
  expect(ledger).toEqual([]);
}

it('AC-F783b-D4 交接首项已提交，第二项 40P01 仍返回 500', async () => {
  const x = await handoverWorld(database().db, 'f783b-exit');
  await x.addSettingItems();
  await x.publishHandoverProcess();
  const items = [];
  for (const name of ['交接甲', '交接乙']) {
    const person = await x.colleague(name);
    await x.applicantAccount(person.id);
    const entry = await x.createdExit(person.id, FUTURE_LAST_WORK_DATE, 'direct', {
      exitTypeCode: 'voluntary',
      handoverEmployeeId: x.workOwner.employeeId,
    });
    items.push({ exitRequestId: entry.id, revision: entry.revision });
  }
  const key = randomUUID();
  interruptCommand(3);
  const response = await x.session.request('POST', '/exits/handover/batch-submit', {
    idempotencyKey: key,
    body: { items },
  });
  await batchFailure(x.tenantId, key, response, 500);
  const rows = await x.sqlRows<{ id: string }>(sql`SELECT exit_request_id AS id FROM exit_handover_requests`);
  expect(rows).toEqual([{ id: items[0]!.exitRequestId }]);
});

it('AC-F783b-D4 入职准备首项已提交，第二项 40P01 仍返回 500', async () => {
  const w = await prepWorld(database().db, 'f783b-prep');
  const actor = await w.member('准备办理人');
  for (let i = 0; i < 2; i++) await w.configure([{ kind: 'member', id: actor.id }]);
  await w.pending('准备员工', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  type Item = { id: string; revision: number; businessId: string; businessRevision: number };
  const { items } = await json<{ items: Item[] }>(await actor.request('GET', '/my/preparations'));
  const targets = items.map(({ id, revision, businessId, businessRevision }) => ({
    id,
    revision,
    businessId,
    businessRevision,
  }));
  expect(targets).toHaveLength(2);
  const key = randomUUID();
  interruptCommand(3);
  const res = await actor.request('POST', '/my/preparations/complete-batch', {
    ifMatch: 0,
    idempotencyKey: key,
    body: { targets, values: { remark: '已办' } },
  });
  await batchFailure(w.tenant, key, res, null);
  expect((await w.tasks()).map((row) => row.status).sort()).toEqual(['completed', 'open']);
});

it.each([3, 4])('AC-F783b-D4 融入批量第 %i 条命令（第二项或总回执）40P01，保留已提交计划', async (at) => {
  const w = await world(database, 'f783b-integration');
  const a = await w.hire('合成员工甲', w.orgA);
  const b = await w.hire('合成员工乙', w.orgA);
  const { items } = await w.json<{ items: { cycleId: string; revision: number }[] }>(await w.get('/views/not-started'));
  const targets = [a, b].map(({ cycleId }) => ({
    id: cycleId,
    revision: items.find((row) => row.cycleId === cycleId)!.revision,
  }));
  const key = randomUUID();
  interruptCommand(at);
  const res = await w.api.request('POST', base + '/plans/start-batch', {
    ...w.as,
    ifMatch: 0,
    idempotencyKey: key,
    body: { targets },
  });
  await batchFailure(w.tenantId, key, res, ...(at === 3 ? [null] : [null, 500]));
  const plans = await w.run((tx) => tx.select().from(onboardingIntegrationPlans));
  expect(plans.map((row) => row.employeeId).sort()).toEqual(
    (at === 3 ? [a.employeeId] : [a.employeeId, b.employeeId]).sort(),
  );
});

it('AC-F783b-D6 平台开通写成功台账时死锁，租户与成功台账均回滚，平台保留原分类', async () => {
  const { db } = database();
  const op = await seedOperator(db);
  const admin = await newUser(db, 'f783b');
  const key = randomUUID(),
    code = 'f783b-' + uniqueSuffix();
  await db.execute(sql`CREATE FUNCTION f783_interrupt() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN RAISE EXCEPTION 'synthetic' USING ERRCODE='40P01'; END $$`);
  await db.execute(sql`CREATE TRIGGER f783_interrupt AFTER INSERT ON platform_command_ledger
 FOR EACH ROW EXECUTE FUNCTION f783_interrupt()`);
  try {
    const res = await provision(
      tenantApi(db),
      op,
      { firstAdminUserId: admin.id, exceptionAdminUserId: admin.id, code },
      key,
    );
    await expectPlatformFailure(db, key);
    await withPlatform(db, async (tx) => {
      expect(await tx.select().from(tenants).where(eq(tenants.code, code))).toEqual([]);
      expect(await tx.select().from(platformCommandLedger).where(eq(platformCommandLedger.commandId, key))).toEqual([]);
    });
    expect(res.status, await res.clone().text()).toBe(409);
    expect(await res.json()).toEqual({ error: conflict });
  } finally {
    await db.execute(sql`DROP TRIGGER f783_interrupt ON platform_command_ledger`);
    await db.execute(sql`DROP FUNCTION f783_interrupt()`);
  }
});

it('AC-F783b-D6 平台派发计划提交后复核死锁，保留计划和审计，响应 500', async () => {
  const { db } = database();
  const op = await seedOperator(db);
  const key = randomUUID();
  const check = platformRoutes.recheckPlatform;
  let calls = 0;
  vi.spyOn(platformRoutes, 'recheckPlatform').mockImplementation(async (...args) => {
    if (++calls === 3) throw fault();
    return check(...args);
  });
  const res = await tenantApi(db).request('POST', '/api/platform/succession/jobs/run', {
    user: op.id,
    idempotencyKey: key,
    body: { kind: 'position_risk' },
  });
  expect(res.status, await res.clone().text()).toBe(500);
  await expectPlatformFailure(db, key);
  const plans = await withPlatform(db, (tx) =>
    tx.select().from(platformCommandLedger).where(eq(platformCommandLedger.commandId, key)),
  );
  expect(plans).toHaveLength(1);
});
