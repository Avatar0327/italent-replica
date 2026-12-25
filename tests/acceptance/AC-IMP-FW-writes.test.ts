import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { eq, exitImportBatches, importRowResults, sql, withTenant, type Tx } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, expect, it, vi } from 'vitest';
import { AppError } from '../../apps/api/src/errors.js';
import { startEmploymentActivationScheduler } from '../../apps/api/src/modules/employment/activation-scheduler.js';
import * as worker from '../../apps/api/src/modules/employment/exit-import-worker.js';
import { ImportAuthorities } from '../../apps/api/src/modules/employment/import-authority.js';
import { ImportKindRegistry, type ImportKind } from '../../apps/api/src/modules/employment/import-kind.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { batchWorld, fakeKind } from './AC-IMP-FW-S27-support.js';
import { tenantApi, type RequestOptions } from './support/tenant-api.js';

const database = useTestDb();
const clock = () => new Date('2030-02-10T00:00:00Z');
const ops = ['decisions', 'execute'] as const;
type Op = (typeof ops)[number];
const pick = (rowNo: number, decision = 'skip') => ({ sheet: '任职', rowNo, decision });
const fill = (fillRemaining = 'skip', revision = 1) => ({ revision, decisions: [], fillRemaining });
const execute = { revision: 1 };
const wake = () => vi.spyOn(worker, 'wakeImports');

afterEach(async () => {
  await worker.exitImportIdle(database().db);
  vi.restoreAllMocks();
});

async function setup(kind: ImportKind = 'assignment', overwrite = true, hardOnly = false) {
  const db = database().db;
  const { ctx, id, peer, other } = await batchWorld(db, kind);
  const { tenantId, userId, kinds } = ctx;
  const rights = { allowed: true, admin: true, all: true, fail: false };
  const targets = [randomUUID(), randomUUID()];
  const hidden = new Set<string>();
  const denied = new Set<number>();
  const written: number[] = [];
  const authorities = new ImportAuthorities();
  authorities.register('transfer', async () => ({
    keyDomainAll: true,
    writeKeys: new Set<string>(),
    scopePredicate: async (target) => 'id' in target && !hidden.has(target.id),
  }));
  if (kind !== 'exit')
    kinds.register(
      fakeKind(kind, {
        object: () => 'transfer',
        readObjects: ['transfer'],
        authorize: async () => {
          if (rights.fail) throw new AppError('CONFLICT', '业务冲突');
          return rights.allowed;
        },
        canReadTenantResults: async () => rights.all,
        ...(overwrite
          ? {
              canOverwrite: async (
                _tx: Tx,
                viewer: { userId: string },
                rows: readonly (typeof importRowResults.$inferSelect)[],
              ) => rows.filter((row) => viewer.userId === userId && !denied.has(row.rowNo)),
            }
          : {}),
        async writeUnit({ tx }, unit) {
          const { rowNos } = unit as { rowNos: number[] };
          written.push(...rowNos);
          await tx.execute(sql`UPDATE import_row_results SET status='overwritten'
        WHERE tenant_id=${tenantId} AND batch_id=${id} AND row_no=${rowNos[0]} AND decision='overwrite'`);
        },
      }),
    );
  const run = <T>(action: (tx: Tx) => Promise<T>) => withTenant(db, tenantId, action);
  const batch = (changes: Partial<typeof exitImportBatches.$inferInsert>) =>
    run((tx) => tx.update(exitImportBatches).set(changes).where(eq(exitImportBatches.id, id)));
  await batch({
    status: 'prechecked',
    total: hardOnly ? 1 : 4,
    conflictCount: hardOnly ? 0 : 2,
    precheckExpiresAt: new Date(clock().getTime() + 60000),
  });
  const key = { tenantId, batchId: id, sheet: '任职' };
  if (kind !== 'exit')
    await run((tx) =>
      tx.insert(importRowResults).values([
        ...(hardOnly
          ? []
          : [
              ...targets.map((targetId, i) => ({
                ...key,
                rowNo: i + 1,
                conflictKind: 'ASSIGNMENT_EXISTS',
                targetId,
              })),
              { ...key, rowNo: 3 },
            ]),
        { ...key, rowNo: 4, status: 'failed', errors: [{ column: null, reason: 'REF_NOT_FOUND' }] },
      ]),
    );
  const imports = { kinds, authorities };
  const { request } = tenantApi(db, {
    clock,
    imports,
    authorize: (r) => r.action !== 'admin.other_settings' || rights.admin,
  });
  const send = (op: Op, body: unknown, options: RequestOptions = {}, batchId: string = id) =>
    request(op === 'decisions' ? 'PUT' : 'POST', '/api/tenant/imports/batches/' + batchId + '/' + op, {
      user: userId,
      tenant: tenantId,
      body,
      ...options,
    });
  const state = () =>
    run(async (tx) => {
      const [head] = await tx.select().from(exitImportBatches).where(eq(exitImportBatches.id, id));
      const rows = await tx
        .select()
        .from(importRowResults)
        .where(eq(importRowResults.batchId, id))
        .orderBy(importRowResults.rowNo);
      const audits = rowsOf<{ action: string; after: Record<string, unknown> }>(
        await tx.execute(sql`
      SELECT action,after FROM audit_events WHERE tenant_id=${tenantId} AND object_id=${id}
        AND action LIKE 'import.batch.%' ORDER BY action`),
      );
      return { head: head!, rows, audits };
    });
  return {
    send,
    db,
    state,
    batch,
    run,
    imports,
    id,
    userId,
    tenantId,
    rights,
    peer,
    other,
    targets,
    hidden,
    denied,
    written,
  };
}

async function missing(r: Response) {
  expect(r.status).toBe(404);
  const raw = await r.text();
  expect(JSON.parse(raw)).toEqual({ error: { code: 'NOT_FOUND', message: '导入批次不存在' } });
  return raw;
}

async function error(r: Response, status: number, code: string) {
  expect(r.status).toBe(status);
  const body = await r.json();
  expect(body).toMatchObject({ error: { code } });
  return body;
}

it('AC-IMP-FW V1 勾选后提交，唤醒只写覆盖和新增行，跳过行落终态，硬错误不挡执行', async () => {
  const x = await setup();
  const spy = wake();
  const result = await x.send('decisions', { ...fill('overwrite'), decisions: [pick(1)] });
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ batchId: x.id, status: 'prechecked', revision: 2 });
  const saved = await x.state();
  expect(saved.rows.slice(0, 2)).toMatchObject(
    ['skip', 'overwrite'].map((decision) => ({
      decision,
      decidedBy: x.userId,
      decidedAt: clock(),
    })),
  );
  expect(saved.audits).toEqual([{ action: 'import.batch.decisions', after: { skip: 1, overwrite: 1 } }]);
  expect(spy).not.toHaveBeenCalled();
  const queued = await x.send('execute', { revision: 2 });
  expect(queued.status).toBe(202);
  expect(await queued.json()).toEqual({ batchId: x.id, status: 'queued', revision: 3 });
  await worker.exitImportIdle(x.db);
  expect(spy).toHaveBeenCalledExactlyOnceWith(x.db, x.tenantId, x.imports.kinds);
  expect(x.written).toEqual([2, 3]);
  const { head, rows, audits } = await x.state();
  expect(rows.map((row) => row.status)).toEqual(['skipped', 'overwritten', 'succeeded', 'failed']);
  expect(head).toMatchObject({
    status: 'completed',
    createdCount: 1,
    skippedCount: 1,
    overwrittenCount: 1,
    errorCount: 1,
  });
  expect(audits.map((a) => a.action)).toEqual(['import.batch.decisions', 'import.batch.submitted']);
});

it.each(ops)('AC-IMP-FW V2 %s 准入先于坏体、旧版和过期检查（S-11/S-13/T-01）', async (op) => {
  const x = await setup();
  const exit = await setup('exit');
  const ref = await missing(await x.send(op, op === 'decisions' ? fill() : execute, {}, randomUUID()));
  await x.batch({ revision: 2, precheckExpiresAt: clock() });
  for (const body of [{ revision: '坏' }, op === 'decisions' ? fill() : execute]) {
    for (const id of ['非UUID', randomUUID()]) expect(await missing(await x.send(op, body, {}, id))).toBe(ref);
    for (const tenant of [x.other, x.tenantId])
      expect(await missing(await x.send(op, body, { tenant, user: x.peer }))).toBe(ref);
    expect(await missing(await exit.send(op, body))).toBe(ref);
    x.rights.allowed = false;
    expect(await missing(await x.send(op, body))).toBe(ref);
    x.rights.allowed = true;
    const { kinds, authorities } = x.imports;
    x.imports.kinds = new ImportKindRegistry();
    expect(await missing(await x.send(op, body))).toBe(ref);
    x.imports.kinds = kinds;
    x.imports.authorities = new ImportAuthorities();
    expect(await missing(await x.send(op, body))).toBe(ref);
    x.imports.authorities = authorities;
  }
  x.rights.fail = true;
  expect(await error(await x.send(op, {}), 409, 'CONFLICT')).toEqual({
    error: { code: 'CONFLICT', message: '业务冲突' },
  });
});

it.each(ops)('AC-IMP-FW V3 %s 一键能力和整租户结果范围缺一不可，审计员不能代办', async (op) => {
  const x = await setup('tenant');
  const body = op === 'decisions' ? fill() : execute;
  const ref = await missing(await x.send(op, body, {}, randomUUID()));
  for (const tenant of [x.tenantId, x.other])
    expect(await missing(await x.send(op, body, { tenant, user: x.peer }))).toBe(ref);
  x.rights.admin = false;
  expect(await missing(await x.send(op, body))).toBe(ref);
  x.rights.admin = true;
  x.rights.all = false;
  expect(await missing(await x.send(op, body))).toBe(ref);
  x.rights.all = true;
  expect((await x.send(op, body)).status).toBe(op === 'decisions' ? 200 : 409);
});

it('AC-IMP-FW V4 修改反复勾选，每次加一，只填未决，旧版本拒绝', async () => {
  const x = await setup();
  const first = await x.send('decisions', { revision: 1, decisions: [pick(1), pick(2)] });
  expect(await first.json()).toEqual({ batchId: x.id, status: 'prechecked', revision: 2 });
  for (const op of ops) await error(await x.send(op, op === 'decisions' ? fill() : execute), 409, 'REVISION_CONFLICT');
  await error(await x.send('decisions', { revision: 1, decisions: [pick(1), pick(1)] }), 400, 'VALIDATION_FAILED');
  const second = await x.send('decisions', { ...fill('overwrite', 2), decisions: [pick(1, 'overwrite')] });
  expect(await second.json()).toEqual({ batchId: x.id, status: 'prechecked', revision: 3 });
  expect((await x.state()).rows.map((row) => row.decision)).toEqual(['overwrite', 'skip', null, null]);
});

it('AC-IMP-FW V4 重复行、非法决定、缺参数拒绝，两条写请求上限 1 MiB', async () => {
  const x = await setup();
  const before = await x.state();
  for (const decisions of [[pick(1), pick(1, 'overwrite')], [pick(1, 'other')]]) {
    await error(await x.send('decisions', { revision: 1, decisions }), 400, 'VALIDATION_FAILED');
  }
  for (const op of ops) {
    await error(await x.send(op, {}), 400, 'VALIDATION_FAILED');
    await error(await x.send(op, { revision: 'x'.repeat(40000) }), 400, 'VALIDATION_FAILED');
    await error(await x.send(op, { revision: 'x'.repeat(1048576) }), 413, 'PAYLOAD_TOO_LARGE');
    await error(await x.send(op, {}, { idempotencyKey: null }), 400, 'IDEMPOTENCY_KEY_REQUIRED');
  }
  expect(await x.state()).toEqual(before);
});

it('AC-IMP-FW V5 B-04 过期后两种操作均无改动', async () => {
  const x = await setup();
  await x.batch({ precheckExpiresAt: new Date(clock().getTime() - 1) });
  const before = await x.state();
  for (const op of ops) await error(await x.send(op, op === 'decisions' ? fill() : execute), 409, 'PRECHECK_EXPIRED');
  expect(await x.state()).toEqual(before);
});

it('AC-IMP-FW V6 未决冲突阻断且不披露行号和条数，只有硬错误可提交', async () => {
  const pending = await setup();
  const body = await error(await pending.send('execute', execute), 409, 'DECISIONS_INCOMPLETE');
  expect(body).toEqual({ error: { code: 'DECISIONS_INCOMPLETE', message: '仍有未决冲突行' } });
  const x = await setup('assignment', true, true);
  expect((await x.send('execute', execute)).status).toBe(202);
  await worker.exitImportIdle(x.db);
  expect((await x.state()).head).toMatchObject({ status: 'completed', errorCount: 1 });
  expect(x.written).toEqual([]);
});

it.each([false, true])(
  'AC-IMP-FW V7 S-06 canOverwrite 实现=%s，缺一行覆盖权即整单拒绝，可跳过',
  async (implemented) => {
    const x = await setup('assignment', implemented);
    x.denied.add(2);
    const before = await x.state();
    for (const body of [fill('overwrite'), { revision: 1, decisions: [pick(1, 'overwrite'), pick(2, 'overwrite')] }]) {
      await error(await x.send('decisions', body), 403, 'FORBIDDEN');
      expect(await x.state()).toEqual(before);
    }
    expect((await x.send('decisions', fill())).status).toBe(200);
  },
);

it('AC-IMP-FW V8 不存在、非冲突、终态、投影遮蔽或整行消失均同形拒绝', async () => {
  const x = await setup();
  x.hidden.add(x.targets[0]!);
  x.hidden.add(x.targets[1]!);
  await x.run((tx) =>
    tx.execute(sql`UPDATE import_row_results SET conflict_kind='TARGET_CHANGED',
    target_id=coalesce(target_id,gen_random_uuid())
    WHERE tenant_id=${x.tenantId} AND batch_id=${x.id} AND row_no IN (2,4)`),
  );
  const before = await x.state();
  const reject = async (rowNo: number) => {
    const r = await x.send('decisions', { revision: 1, decisions: [pick(rowNo)] });
    expect(r.status).toBe(400);
    return r.text();
  };
  const ref = await reject(99);
  for (const n of [3, 4, 1, 2]) expect(await reject(n)).toBe(ref);
  expect(await x.state()).toEqual(before);
});

it('AC-IMP-FW V9 覆盖只填可见未决行，拒绝透露隐藏行数，跳过可收尾', async () => {
  const x = await setup();
  x.hidden.add(x.targets[1]!);
  x.denied.add(2);
  const ref = await error(await x.send('execute', execute), 409, 'DECISIONS_INCOMPLETE');
  expect((await x.send('decisions', fill('overwrite'))).status).toBe(200);
  expect((await x.state()).rows.map((r) => r.decision)).toEqual(['overwrite', null, null, null]);
  expect(await error(await x.send('execute', { revision: 2 }), 409, 'DECISIONS_INCOMPLETE')).toEqual(ref);
  expect((await x.send('decisions', fill('skip', 2))).status).toBe(200);
  expect((await x.send('execute', { revision: 3 })).status).toBe(202);
  await worker.exitImportIdle(x.db);
  expect(x.written).toEqual([1, 3]);
  expect((await x.state()).rows[1]).toMatchObject({ decision: 'skip', status: 'skipped' });
});

it('AC-IMP-FW V10 执行后即使用最新版本也不能再勾选或提交', async () => {
  const x = await setup();
  wake().mockImplementation(() => {});
  expect((await x.send('decisions', fill())).status).toBe(200);
  expect((await x.send('execute', { revision: 2 })).status).toBe(202);
  const before = await x.state();
  for (const op of ops)
    await error(await x.send(op, op === 'decisions' ? fill('overwrite', 3) : { revision: 3 }), 409, 'CONFLICT');
  expect(await x.state()).toEqual(before);
});

it.each(ops)('AC-IMP-FW V11 %s 同键回执、冲突都复核现权，撤登记同形拒绝，不重复审计或唤醒', async (op) => {
  const x = await setup();
  const spy = wake();
  const submitting = op === 'execute';
  if (submitting) expect((await x.send('decisions', fill())).status).toBe(200);
  const body = submitting ? { revision: 2 } : fill();
  const options = { idempotencyKey: randomUUID() };
  const send = (input: unknown = body) => x.send(op, input, options);
  const ref = await missing(await x.send(op, body, {}, randomUUID()));
  const original = await send();
  expect(original.status).toBe(submitting ? 202 : 200);
  await worker.exitImportIdle(x.db);
  const replay = await send();
  expect(replay.status).toBe(original.status);
  expect(await replay.text()).toBe(await original.text());
  const different = { ...body, revision: 10 };
  await error(await send(different), 409, 'IDEMPOTENCY_CONFLICT');
  x.rights.allowed = false;
  for (const input of [body, different]) expect(await missing(await send(input))).toBe(ref);
  x.rights.allowed = true;
  x.imports.kinds = new ImportKindRegistry();
  for (const input of [body, different]) expect(await missing(await send(input))).toBe(ref);
  expect(spy).toHaveBeenCalledTimes(submitting ? 1 : 0);
  const action = submitting ? 'import.batch.submitted' : 'import.batch.decisions';
  expect((await x.state()).audits.filter((a) => a.action === action)).toHaveLength(1);
});

it('AC-IMP-FW V12 回执入库失败，行、批次、审计回滚且不唤醒', async () => {
  const x = await setup();
  expect((await x.send('decisions', fill())).status).toBe(200);
  const before = await x.state();
  const spy = wake();
  await x.db.transaction(async (tx) => {
    await tx.execute(sql`CREATE FUNCTION fw_reject_queue() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'reject queued receipt'; END $$`);
    await tx.execute(sql`CREATE TRIGGER fw_reject_queue BEFORE INSERT ON command_ledger FOR EACH ROW
      WHEN (NEW.response_body->>'status'='queued') EXECUTE FUNCTION fw_reject_queue()`);
  });
  try {
    const res = await x.send('execute', { revision: 2 });
    expect(res.status).toBeGreaterThanOrEqual(500);
    await worker.exitImportIdle(x.db);
    expect(spy).not.toHaveBeenCalled();
    expect(await x.state()).toEqual(before);
  } finally {
    await x.db.transaction(async (tx) => {
      await tx.execute(sql`DROP TRIGGER fw_reject_queue ON command_ledger`);
      await tx.execute(sql`DROP FUNCTION fw_reject_queue()`);
    });
  }
});

it.skipIf(!process.env.TEST_DATABASE_URL).each([
  ['decisions', 'decisions'],
  ['decisions', 'execute'],
  ['execute', 'execute'],
] as const)('AC-IMP-FW V13 PG16 并发 %s 与 %s，两个连接均已到达锁屏障', async (a, b) => {
  const x = await setup();
  wake().mockImplementation(() => {});
  expect((await x.send('decisions', fill())).status).toBe(200);
  const submit = (op: Op, index: number) =>
    x.send(
      op,
      op === 'execute' ? { revision: 2 } : { revision: 2, decisions: [pick(1, index ? 'skip' : 'overwrite')] },
      { idempotencyKey: randomUUID() },
    );
  const { requests } = await x.run(async (tx) => {
    await tx.execute(sql`SELECT id FROM exit_import_batches WHERE tenant_id=${x.tenantId} AND id=${x.id} FOR UPDATE`);
    const requests = Promise.all([submit(a, 0), submit(b, 1)]);
    await vi.waitFor(
      async () => {
        // app_owner 可读 pg_stat_activity，租户角色只能看到自己的等待事件。
        const blocked = rowsOf(
          await x.db.execute(sql`SELECT pid FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()`),
        );
        expect(blocked).toHaveLength(2);
      },
      { timeout: 5000 },
    );
    return { requests };
  });
  const responses = await requests;
  const statuses = responses.map((r) => r.status);
  expect(
    statuses.filter((s) => s === 409),
    JSON.stringify(statuses),
  ).toHaveLength(1);
  const winner = statuses.findIndex((s) => s !== 409);
  const queued = [a, b][winner] === 'execute';
  expect(statuses[winner]).toBe(queued ? 202 : 200);
  await error(responses[1 - winner]!, 409, 'REVISION_CONFLICT');
  const { head, rows, audits } = await x.state();
  expect(head).toMatchObject({ revision: 3, status: queued ? 'queued' : 'prechecked' });
  expect(rows[0]).toMatchObject({
    status: queued ? 'skipped' : 'pending',
    decision: queued || winner ? 'skip' : 'overwrite',
  });
  expect(audits).toHaveLength(2);
});

it('AC-IMP-FW V14 服务入口只建一份登记并交给路由、定时生效入口', () => {
  const source = readFileSync('apps/api/src/server.ts', 'utf8');
  expect(source.match(/new ImportKindRegistry\(\)/g)).toHaveLength(1);
  expect(source).toMatch(
    /const imports = \{ kinds: new ImportKindRegistry\(\), authorities: new ImportAuthorities\(\) \}/,
  );
  expect(source).toMatch(/fetch: createApp\(\{\s*imports,/);
  expect(source).toMatch(
    /startEmploymentActivationScheduler\(handle.db, \{ intervalMs: interval, imports: imports.kinds \}/,
  );
});

it('AC-IMP-FW V14 即时唤醒丢失时，定时生效入口用同一份登记领走批次', async () => {
  // 定时器扫描所有租户，单独用 onboard 隔开 V10/V13 刻意不唤醒的 assignment 批次。
  const x = await setup('onboard');
  wake().mockImplementation(() => {});
  expect((await x.send('decisions', fill())).status).toBe(200);
  expect((await x.send('execute', { revision: 2 })).status).toBe(202);
  expect((await x.state()).head.status).toBe('queued');
  const errors: unknown[] = [];
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const scheduler = startEmploymentActivationScheduler(x.db, {
      imports: x.imports.kinds,
      clock,
      intervalMs: 1000,
      onError: (e) => errors.push(e),
    });
    vi.advanceTimersByTime(1000);
    await scheduler.stop();
  } finally {
    vi.useRealTimers();
  }
  expect(errors).toEqual([]);
  expect(x.written).toEqual([3]);
  expect((await x.state()).head.status).toBe('completed');
});
