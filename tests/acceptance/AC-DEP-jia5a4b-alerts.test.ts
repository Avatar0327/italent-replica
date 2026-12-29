import { randomUUID } from 'node:crypto';
import {
  createTenant,
  type Db,
  eq,
  jobFailureCounts,
  platformJobFailureCounts,
  setTenantStatus,
  sql,
  withPlatform,
  withTenant,
} from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../apps/api/src/errors.js';
import { createJobFailureMonitor } from '../../apps/api/src/job-failure-alert.js';
import { startAuditRetentionScheduler } from '../../apps/api/src/audit/retention.js';
import { runSequenceSyncJobs, startSequenceSyncScheduler } from '../../apps/api/src/modules/job/sequence-worker.js';
import { maybeStartLeaveConsumerScheduler } from '../../apps/api/src/modules/evaluation/leave-consumer.js';
import { runEvaluationLeave } from '../../apps/api/src/modules/evaluation/leave-handler.js';
import { startQualificationSyncScheduler } from '../../apps/api/src/modules/qualification/sync-worker.js';
import { startReviewGroupExitScheduler } from '../../apps/api/src/modules/evaluation/review-group-exit-worker.js';
import {
  runCredentialMaintenance,
  startCredentialMaintenanceScheduler,
} from '../../apps/api/src/modules/survey360/credential-maintenance.js';
import { sceneB } from './AC-360-B-support.js';
import { portalCredentials, resetCredentialConfig, rowsOf } from './AC-360-F076-support.js';

const testDb = useTestDb();
const db = () => testDb().db;
const meta = () => ({ actorUserId: null, commandId: randomUUID() });
const tenant = () => createTenant(db(), { code: randomUUID(), name: '合成租户' }, meta());
const marker = 'EMP-合成业务值-7429';
const fault = () => new AppError('SERVICE_UNAVAILABLE', marker);
const credential = 'survey360.credential-maintenance';
const sequence = 'job.sequence-sync';
const log = vi.fn();

// 平台计数跨用例共享，后续用例的轮次不能退回已登记的槽（DEC-1462）。
let tick = 0;
function runRound(start: () => { stop(): Promise<void> }) {
  // 首轮同步进入 monitoredSweep 取槽。只错开不同轮次，同轮失败仍优先（DEC-1310）。
  const time = vi.spyOn(Date, 'now').mockReturnValueOnce(++tick);
  try {
    return start().stop();
  } finally {
    time.mockRestore();
  }
}

beforeEach(() => {
  tick = Math.max(tick, Date.now());
  vi.stubEnv('JOB_FAILURE_ALERT_THRESHOLD', '3');
  vi.spyOn(console, 'error').mockImplementation(log.mockClear());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  expect(log.mock.calls.map(String).join()).not.toContain(marker);
});
const events = (job: string, level = 'error') =>
  log.mock.calls
    .flatMap(([line]) => (String(line).startsWith('{') ? [JSON.parse(line)] : []))
    .filter((r) => r.event === 'job.failure' && r.job === job && r.level === level)
    .map((r) => [r.tenantId, r.code, r.count]);
const seed = (job: string, id: string) => createJobFailureMonitor(db()).failure(job, id, fault());
const count = (job: string, id: string) =>
  withTenant(
    db(),
    id,
    async (tx) => (await tx.select().from(jobFailureCounts).where(eq(jobFailureCounts.job, job)))[0]?.count,
  );

// 仅替换指定的取数或故障点，事务、租户上下文、调度、台账和告警计数走真实数据库。
function intercept(replace: (sql: string, id: string) => unknown[] | undefined): Db {
  return new Proxy(db(), {
    get(target, prop) {
      if (prop !== 'transaction') return Reflect.get(target, prop, target);
      return (fn: (tx: unknown) => Promise<unknown>, config?: unknown) =>
        target.transaction((tx) => {
          let id = '';
          return fn(
            new Proxy(tx, {
              get(inner, key) {
                if (key !== 'execute') return Reflect.get(inner, key, inner);
                return (query: Parameters<typeof tx.execute>[0]) => {
                  const text = JSON.stringify(query);
                  if (text.includes('app.tenant_id')) id = text.match(/[a-f0-9-]{36}/)?.[0] ?? '';
                  return replace(text, id) ?? inner.execute(query);
                };
              },
            }),
          );
        }, config as never);
    },
  });
}

it.each([
  ['evaluation_leave', (d: Db) => maybeStartLeaveConsumerScheduler(d, {})!],
  ['qualification_sync', (d: Db) => startQualificationSyncScheduler(d)],
  ['review_group_exit', (d: Db) => startReviewGroupExitScheduler(d)],
] as const)('AC-DEP-jia5a4b %s 同轮两行失败只计一次，退避空轮不清零，成功跳过才复位', async (job, start) => {
  const { id } = await tenant();
  const row = {
    id: randomUUID(),
    employeeId: randomUUID(),
    recordId: randomUUID(),
    attempts: 0,
    nextAttemptAt: new Date(0),
  };
  let fail = true;
  const source = intercept((sql, current) => {
    if (current !== id) return;
    if (sql.includes('JOIN employment_outbox') && sql.includes(job)) return fail ? [row, row] : [row];
    if (sql.includes('FROM employment_employees') && sql.includes('FOR NO KEY UPDATE')) {
      if (fail) throw fault();
      return [{ id: row.employeeId }];
    }
    if (sql.includes('FOR UPDATE OF q') || sql.includes('FOR UPDATE SKIP LOCKED')) return [row];
  });
  await runRound(() => start(source));
  expect(log.mock.calls.filter(([line]) => line === 'SERVICE_UNAVAILABLE')).toHaveLength(2);
  await runRound(() => start(db()));
  await runRound(() => start(source));
  expect(events(job)).toEqual([
    [id, 'SERVICE_UNAVAILABLE', 1],
    [id, 'SERVICE_UNAVAILABLE', 2],
  ]);
  fail = false;
  await runRound(() => start(source));
  expect(await count(job, id)).toBe(0);
  if (job === 'evaluation_leave')
    expect(await runEvaluationLeave(source, id)).toEqual({ picked: 1, done: 0, skipped: 1, failed: 0 });
});

it('AC-DEP-jia5a4b 资格同步扫描正常跑完空轮时，平台计数清零，退避租户保留计数', async () => {
  const job = 'qualification_sync';
  const { id } = await tenant();
  await seed(job, id);
  log.mockClear();
  const brokenScan = intercept((sql) => {
    if (sql.includes('SELECT id FROM tenants')) throw fault();
    return undefined;
  });
  await runRound(() => startQualificationSyncScheduler(brokenScan));
  await runRound(() => startQualificationSyncScheduler(brokenScan));
  await runRound(() => startQualificationSyncScheduler(db()));
  await runRound(() => startQualificationSyncScheduler(brokenScan));
  expect(events(job)).toEqual([1, 2, 1].map((n) => [null, 'SERVICE_UNAVAILABLE', n]));
  expect(events(job, 'alert')).toEqual([]);
  expect(await count(job, id)).toBe(1);
});

const queued = () => ({
  id: randomUUID(),
  commandId: randomUUID(),
  payload: { after: { recipientUserId: randomUUID() } },
});
it('AC-DEP-jia5a4b 序列同步吞下的逐行故障到阈值只告警一次，完整成功一轮后从头计数', async () => {
  const { id } = await tenant();
  const source = intercept((sql, current) => {
    if (id !== current || !sql.includes('job.sequence-sync.requested')) return;
    if (sql.includes('AND NOT EXISTS')) throw fault();
    return [queued(), queued()];
  });
  expect(await runSequenceSyncJobs(source, id)).toEqual({ completed: 0, failed: 2, nextCursor: null });
  for (let i = 0; i < 4; i++) await runRound(() => startSequenceSyncScheduler(source));
  await runRound(() => startSequenceSyncScheduler(db()));
  await runRound(() => startSequenceSyncScheduler(source));
  expect(events(sequence)).toEqual([1, 2, 3, 4, 1].map((n) => [id, 'SERVICE_UNAVAILABLE', n]));
  expect(events(sequence, 'alert')).toEqual([[id, 'SERVICE_UNAVAILABLE', 3]]);
});

it('AC-DEP-jia5a4b 序列同步有下一页时不能提前清零，续页异常保留原计数且不清后面的租户', async () => {
  const [a, b] = [(await tenant()).id, (await tenant()).id].sort() as [string, string];
  await seed(sequence, a);
  await seed(sequence, b);
  log.mockClear();
  let pages = 0;
  const source = intercept((sql, current) => {
    if (current !== a || !sql.includes('job.sequence-sync.requested')) return;
    if (sql.includes('AND NOT EXISTS')) return [];
    if (++pages === 2) throw fault();
    return Array.from({ length: 101 }, queued);
  });
  await startSequenceSyncScheduler(source).stop();
  expect(pages).toBe(2);
  expect(events(sequence)).toEqual([[a, 'SERVICE_UNAVAILABLE', 2]]);
  expect(await count(sequence, b)).toBe(1);
});

// 槽号按清理间隔取整。间隔调长并重启后，首个新时段的槽号可能早于已登记的槽号，这一次的失败不计、成功也不清零；
// 之后的时段恢复正常。每个计数最多漏一个新时段，告警可能推迟一次，也可能提前一次，是已接受的代价（DEC-1465）。
it('AC-DEP-jia5a4b 审计清理同槽台账重放只累计一次，原回调仍各一次，预算用尽的租户不清零', async () => {
  const job = 'audit.retention';
  const a = (await tenant()).id;
  const b = (await tenant()).id;
  const c = (await tenant()).id;
  await seed(job, b);
  await seed(job, c);
  log.mockClear();
  const at = new Date();
  const onError = vi.fn();
  let batches = 0;
  const source = intercept((sql) => {
    if (!sql.includes('purge_expired_audit')) return;
    if (sql.includes(a)) throw Object.assign(new Error(marker), { code: '23505' });
    if (sql.includes(b)) {
      batches++;
      return [
        {
          remaining: true,
          retainMonths: 6,
          cutoff: at.toISOString(),
          dataChanges: 1,
          operationLogs: 0,
          commandFailures: 0,
        },
      ];
    }
  });
  for (let i = 0; i < 2; i++) await startAuditRetentionScheduler(source, { clock: () => at, onError }).stop();
  expect(batches).toBe(200);
  expect(onError).toHaveBeenCalledTimes(2);
  for (const [e] of onError.mock.calls) {
    expect(e.message).toMatch(/^日志清理部分租户失败：/);
    expect(JSON.parse(e.message.split('：')[1])).toEqual([{ tenantId: a, code: '23505' }]);
  }
  expect(events(job)).toEqual([[a, 'INTERNAL_ERROR', 1]]);
  expect(await count(job, b)).toBe(1);
  expect(await count(job, c)).toBe(0);
});

it('AC-DEP-jia5a4b 凭据维护清理抛错原样中断，已跑的停用租户清零，未轮到的不清；连续失败只告警一次', async () => {
  const [a, b, c] = (await Promise.all([tenant(), tenant(), tenant()])).sort((x, y) => x.id.localeCompare(y.id));
  await setTenantStatus(db(), { tenantId: a!.id, expectedRevision: a!.revision, status: 'suspended' }, meta());
  for (const t of [a!, c!]) await seed(credential, t.id);
  log.mockClear();
  const error = fault();
  const onError = vi.fn();
  const source = intercept((sql, id) => {
    if (id === b!.id && sql.includes('SELECT scope, key_hash')) throw error;
    return undefined;
  });
  for (let i = 0; i < 4; i++) await runRound(() => startCredentialMaintenanceScheduler(source, { onError }));
  expect(onError).toHaveBeenCalledTimes(4);
  for (const [e] of onError.mock.calls) expect(e).toBe(error);
  expect(await count(credential, c!.id)).toBe(1);
  expect(await count(credential, a!.id)).toBe(0);
  await runRound(() => startCredentialMaintenanceScheduler(db(), { onError }));
  await runRound(() => startCredentialMaintenanceScheduler(source, { onError }));
  expect(events(credential)).toEqual([1, 2, 3, 4, 1].map((n) => [b!.id, 'SERVICE_UNAVAILABLE', n]));
  expect(events(credential, 'alert')).toEqual([[b!.id, 'SERVICE_UNAVAILABLE', 3]]);
});

it('AC-DEP-jia5a4b 凭据维护逐行写回失败仍返回汇总，清理成功不能抹掉本轮失败', async () => {
  const { id } = await tenant();
  let picked = false;
  const source = intercept((sql, current) => {
    if (current !== id) return;
    if (sql.includes('SELECT id, activity_id FROM survey360_links')) {
      if (picked) return [];
      picked = true;
      return Array.from({ length: 2 }, () => ({ id: randomUUID(), activity_id: randomUUID() }));
    }
    if (sql.includes('pg_advisory_xact_lock_shared')) throw fault();
  });
  expect(await runCredentialMaintenance(source, { tenantId: id })).toEqual({
    issued: 0,
    conflicts: 2,
    lost: 0,
    batches: [2],
    sessionsDeleted: 0,
    throttleDeleted: 0,
    unlocked: 0,
  });
  picked = false;
  const onError = vi.fn();
  await startCredentialMaintenanceScheduler(source, { onError }).stop();
  expect(onError).not.toHaveBeenCalled();
  expect(events(credential)).toEqual([[id, 'SERVICE_UNAVAILABLE', 1]]);
});

it('AC-DEP-jia5a4b 凭据版本预检失败归平台，不清租户，监控故障也不替换原异常', async () => {
  const { id } = await tenant();
  await seed(credential, id);
  log.mockClear();
  const error = fault();
  const source = intercept((sql) => {
    if (sql.includes('max(version)::int')) throw error;
    return undefined;
  });
  const onError = vi.fn();
  // 平台预检失败必须晚于前面凭据清理已登记的成功轮。
  await runRound(() => startCredentialMaintenanceScheduler(source, { onError }));
  expect(events(credential)).toEqual([[null, 'SERVICE_UNAVAILABLE', 1]]);
  const monitor = { failure: vi.fn().mockRejectedValue(fault()), success: vi.fn() };
  const options = { onError, monitor };
  await startCredentialMaintenanceScheduler(source, options).stop();
  expect(monitor.failure).toHaveBeenCalledTimes(1);
  expect(onError.mock.calls).toEqual([[error], [error]]);
  expect(await count(credential, id)).toBe(1);
});

it('AC-DEP-jia5a4b P2-1 前一批已结算，后一整批无进展时不清零', async () => {
  const job = 'qualification_sync';
  const { id } = await tenant();
  await seed(job, id);
  await seed(job, id);
  const row = { id: randomUUID(), employeeId: randomUUID(), recordId: randomUUID(), attempts: 0 };
  let page = 0;
  let settled = 0;
  const source = intercept((query, current) => {
    if (current !== id) return;
    if (query.includes('JOIN employment_outbox') && query.includes(job)) {
      page++;
      return page <= 2 ? Array(100).fill(row) : [];
    }
    if (query.includes('FROM employment_employees') && query.includes('FOR NO KEY UPDATE'))
      return [{ id: row.employeeId }];
    if (query.includes('FOR UPDATE SKIP LOCKED')) return page === 1 ? [row] : [];
    if (query.includes('UPDATE ev_sync_queue SET state=')) settled++;
  });
  await startQualificationSyncScheduler(source).stop();
  expect([page, settled]).toEqual([2, 100]);
  expect(await count(job, id)).toBe(2);
});

it.each([false, true])('AC-DEP-jia5a4b P2-3 首租户复位受阻时下一租户已跑完，末租户抛错=%s', async (abort) => {
  const a = (await tenant()).id;
  const b = (await tenant()).id;
  const c = (await tenant()).id;
  for (const id of [a, b]) await seed(sequence, id);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let signal!: (completed: boolean) => void;
  const observed = new Promise<boolean>((resolve) => (signal = resolve));
  // 只拦首笔清零的连接获取。若旧实现等到监控自身期限才继续，先收到 false。
  const blocked = createJobFailureMonitor(
    new Proxy(db(), {
      get(target, key) {
        if (key !== 'transaction') return Reflect.get(target, key, target);
        return async (...args: Parameters<Db['transaction']>) => {
          await gate;
          return target.transaction(...args);
        };
      },
    }),
  );
  const real = createJobFailureMonitor(db());
  const resets: (string | null)[] = [];
  const source = intercept((query) => {
    if (query.includes('SELECT id FROM tenants')) return [{ id: a }, { id: b }, { id: c }];
    // 逐租户串行遍历，开始 C 的查询证明 B 的业务已返回。
    if (query.includes('SELECT timezone FROM tenants') && query.includes(c)) {
      signal(true);
      if (abort) throw fault();
    }
    return undefined;
  });
  const stopped = startSequenceSyncScheduler(source, undefined, {
    ...real,
    async success(job, id) {
      resets.push(id);
      if (id !== a) return real.success(job, id);
      await blocked.success(job, id);
      signal(false);
    },
  }).stop();
  try {
    expect(await observed).toBe(true);
    expect(resets).toEqual([a]);
    expect(await count(sequence, a)).toBe(1);
  } finally {
    release();
    await stopped;
  }
  expect(resets).toEqual(abort ? [a, b] : [a, b, c, null]);
  for (const id of [a, b]) expect(await count(sequence, id)).toBe(0);
  if (abort) expect(await count(sequence, c)).toBe(1);
});

it('AC-DEP-jia5a4b P2-2 写回 lost 后即使链接已消失也不清零', async () => {
  const { id } = await tenant();
  await seed(credential, id);
  await seed(credential, id);
  let picks = 0;
  const source = intercept((query, current) => {
    if (current !== id || !query.includes('SELECT id, activity_id FROM survey360_links')) return;
    return ++picks === 1 ? [{ id: randomUUID(), activity_id: randomUUID() }] : [];
  });
  await startCredentialMaintenanceScheduler(source).stop();
  expect(picks).toBe(2);
  expect(await count(credential, id)).toBe(2);
  await startCredentialMaintenanceScheduler(db()).stop();
  expect(await count(credential, id)).toBe(0);
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('AC-DEP-jia5a4b P2-2 PG16 跨实例凭据维护', () => {
  afterEach(() => resetCredentialConfig());
  const run = (at: Date) => startCredentialMaintenanceScheduler(db(), { clock: () => at }).stop();

  it.each(['锁住', '认领'])('另一实例%s唯一待签发行，保留原计数，释放后才清零', async (mode) => {
    portalCredentials(true, { kdf: { N: 1024, r: 8, p: 1 } });
    const { w } = await sceneB(db(), mode === '锁住' ? 'j5lock' : 'j5claim');
    const id = w.tenantId;
    const at = new Date();
    const link = await withTenant(db(), id, async (tx) => {
      const [pending] = rowsOf<{ id: string }>(
        await tx.execute(sql`SELECT id FROM survey360_links WHERE credential_state='pending' LIMIT 1`),
      );
      await tx.execute(sql`UPDATE survey360_links SET revoked=true WHERE id<>${pending!.id}::uuid`);
      return pending!.id;
    });
    const state = () =>
      withTenant(
        db(),
        id,
        async (tx) =>
          rowsOf<{ state: string }>(
            await tx.execute(sql`SELECT credential_state AS state FROM survey360_links WHERE id=${link}::uuid`),
          )[0]!.state,
      );
    await seed(credential, id);
    await seed(credential, id);
    if (mode === '锁住') {
      // 取得行锁后再启动另一连接的调度，等它跑完才提交释放。
      await withTenant(db(), id, async (tx) => {
        await tx.execute(sql`SELECT id FROM survey360_links WHERE id=${link}::uuid FOR UPDATE`);
        await run(at);
      });
    } else {
      await withTenant(db(), id, (tx) =>
        tx.execute(sql`UPDATE survey360_links
        SET credential_claimed_at=${at.toISOString()}::timestamptz WHERE id=${link}::uuid`),
      );
      await run(at);
    }
    expect(await state()).toBe('pending');
    expect(await count(credential, id)).toBe(2);
    await run(new Date(at.getTime() + 6 * 60_000));
    expect(await state()).toBe('issued');
    expect(await count(credential, id)).toBe(0);
  });

  it('到期锁定行被另一事务锁住，释放后清理完成才清零', async () => {
    const { id } = await tenant();
    const at = new Date();
    await withTenant(db(), id, (tx) =>
      tx.execute(sql`INSERT INTO survey360_login_throttle
      (tenant_id, scope, key_hash, window_started_at, updated_at, locked_until)
      VALUES (${id}, 'pair', ${randomUUID()}, now(), now(), ${at.toISOString()}::timestamptz)`),
    );
    await seed(credential, id);
    await seed(credential, id);
    const locked = () =>
      withTenant(
        db(),
        id,
        async (tx) =>
          rowsOf(await tx.execute(sql`SELECT 1 FROM survey360_login_throttle WHERE locked_until IS NOT NULL`)).length,
      );
    await withTenant(db(), id, async (tx) => {
      await tx.execute(sql`SELECT 1 FROM survey360_login_throttle FOR UPDATE`);
      await run(at);
    });
    expect(await locked()).toBe(1);
    expect(await count(credential, id)).toBe(2);
    await run(at);
    expect(await locked()).toBe(0);
    expect(await count(credential, id)).toBe(0);
  });
});

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { wait, release };
}

describe('AC-DEP-jia5a4b DEC-1462 序列同步', () => {
  const scan = (...ids: string[]) =>
    intercept((query) => (query.includes('SELECT id FROM tenants') ? ids.map((id) => ({ id })) : undefined));
  const broken = (id: string | null) =>
    intercept((query) => {
      if (query.includes('SELECT id FROM tenants')) {
        if (id === null) throw fault();
        return [{ id }];
      }
      if (query.includes('SELECT timezone FROM tenants')) throw fault();
    });
  const read = (id: string | null) =>
    id
      ? count(sequence, id)
      : withPlatform(
          db(),
          async (tx) =>
            (await tx.select().from(platformJobFailureCounts).where(eq(platformJobFailureCounts.job, sequence)))[0]
              ?.count,
        );
  const real = () => createJobFailureMonitor(db());
  function run(source: Db, monitor = real()) {
    return runRound(() => startSequenceSyncScheduler(source, undefined, monitor));
  }
  beforeEach(async () => {
    await run(scan());
  });
  async function failBoth(id: string) {
    await run(broken(id));
    await run(broken(null));
  }
  const alerts = (id: string | null) => events(sequence, 'alert').filter(([owner]) => owner === id);

  it('旧轮 A 清零受阻，排队的 B 和平台清零都不能抹掉新失败', async () => {
    const a = (await tenant()).id;
    const b = (await tenant()).id;
    const c = (await tenant()).id;
    const gate = barrier();
    const scanned = barrier();
    const resets: (string | null)[] = [];
    const monitor = real();
    const source = intercept((query) => {
      if (query.includes('SELECT id FROM tenants')) return [{ id: a }, { id: b }, { id: c }];
      // 已进入 C，说明 B 已完成并排在 A 后面。
      if (query.includes('SELECT timezone FROM tenants') && query.includes(c)) scanned.release();
    });
    const first = run(source, {
      ...monitor,
      async success(job, id, slot) {
        resets.push(id);
        if (id === a) await gate.wait;
        await monitor.success(job, id, slot);
      },
    });
    try {
      await scanned.wait;
      await failBoth(b);
      await failBoth(b);
      expect(resets).toEqual([a]);
      expect(await read(b)).toBe(2);
      expect(await read(null)).toBe(2);
    } finally {
      gate.release();
      await first;
    }
    expect(resets).toEqual([a, b, c, null]);
    expect.soft(await read(b)).toBe(2);
    expect.soft(await read(null)).toBe(2);
    await failBoth(b);
    for (const id of [b, null]) {
      expect.soft(await read(id)).toBe(3);
      expect.soft(alerts(id)).toEqual([[id, 'SERVICE_UNAVAILABLE', 3]]);
    }
  });

  it('较新一轮成功后租户和平台均清零，空扫描只清平台', async () => {
    const { id } = await tenant();
    await failBoth(id);
    await failBoth(id);
    expect(await read(id)).toBe(2);
    expect(await read(null)).toBe(2);
    await run(scan(id));
    expect(await read(id)).toBe(0);
    expect(await read(null)).toBe(0);
    await failBoth(id);
    await failBoth(id);
    expect(await read(null)).toBe(2);
    await run(scan());
    expect(await read(null)).toBe(0);
    expect(await read(id)).toBe(2);
  });

  it('相邻轮次按开始顺序上报，租户和平台逐轮累加，达到阈值各告警一次', async () => {
    const { id } = await tenant();
    for (const n of [1, 2, 3, 4]) {
      await failBoth(id);
      expect(await read(id)).toBe(n);
      expect(await read(null)).toBe(n);
    }
    expect(alerts(id)).toEqual([[id, 'SERVICE_UNAVAILABLE', 3]]);
    expect(alerts(null)).toEqual([[null, 'SERVICE_UNAVAILABLE', 3]]);
    expect(log.mock.calls.filter(([line]) => line === 'SERVICE_UNAVAILABLE')).toHaveLength(8);
  });

  it.each(['租户', '平台'])('%s较早轮失败迟到，告警只推迟，不会一直漏', async (scope) => {
    const id = scope === '租户' ? (await tenant()).id : null;
    const gate = barrier();
    const ready = barrier();
    const monitor = real();
    const source = broken(id);
    const first = run(source, {
      ...monitor,
      async failure(...args) {
        ready.release();
        await gate.wait;
        await monitor.failure(...args);
      },
    });
    const counts = [];
    try {
      await ready.wait;
      await run(source);
      counts.push(await read(id));
    } finally {
      gate.release();
      await first;
    }
    counts.push(await read(id));
    await run(source);
    counts.push(await read(id));
    expect.soft(alerts(id)).toEqual([]);
    await run(source);
    counts.push(await read(id));
    expect.soft(counts).toEqual([1, 1, 2, 3]);
    expect.soft(events(sequence)).toEqual([1, 2, 3].map((n) => [id, 'SERVICE_UNAVAILABLE', n]));
    expect(alerts(id)).toEqual([[id, 'SERVICE_UNAVAILABLE', 3]]);
    expect(log.mock.calls.filter(([line]) => line === 'SERVICE_UNAVAILABLE')).toHaveLength(4);
  });
});

it('AC-DEP-jia5a4b DEC-1462 凭据写回失败正常落库不补日志，重领后只补一条错误码', async () => {
  portalCredentials(true, { kdf: { N: 1024, r: 8, p: 1 } });
  try {
    const { w } = await sceneB(db(), 'j5reclaim');
    const id = w.tenantId;
    const link = await withTenant(db(), id, async (tx) => {
      const [row] = rowsOf<{ id: string }>(
        await tx.execute(sql`SELECT id FROM survey360_links WHERE credential_state='pending' LIMIT 1`),
      );
      await tx.execute(sql`UPDATE survey360_links SET revoked=true WHERE id<>${row!.id}::uuid`);
      return row!.id;
    });
    const state = () =>
      withTenant(
        db(),
        id,
        async (tx) =>
          rowsOf(
            await tx.execute(sql`SELECT credential_state, credential_attempts, credential_error
        FROM survey360_links WHERE id=${link}::uuid`),
          )[0],
      );
    const writeError = new AppError('SERVICE_UNAVAILABLE', `${marker} ${link} fake-credential`);
    const cleanupError = new AppError('INTERNAL_ERROR', marker);
    const source = (old: boolean) =>
      intercept((query, current) => {
        if (query.includes('SELECT id::text AS id FROM tenants')) return [{ id }];
        if (current !== id) return;
        if (old && query.includes('SELECT id, event_type, payload FROM survey360_outbox')) throw writeError;
        if (!old && query.includes('SELECT scope, key_hash')) throw cleanupError;
      });
    const onError = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    log.mockClear();
    await runRound(() => startCredentialMaintenanceScheduler(source(true), { onError }));
    expect(await state()).toEqual({
      credential_state: 'pending',
      credential_attempts: 1,
      credential_error: 'WRITE_FAILED',
    });
    expect(events(credential)).toEqual([[id, 'SERVICE_UNAVAILABLE', 1]]);
    expect(log).toHaveBeenCalledTimes(1);
    log.mockClear();

    // 旧事务回滚后再挡住异常返回，不持有数据库连接。新实例过认领期限后签发成功，清理失败先登记。
    const gate = barrier();
    const rolledBack = barrier();
    const delayed = new Proxy(source(true), {
      get(target, key) {
        if (key !== 'transaction') return Reflect.get(target, key, target);
        return async (...args: Parameters<Db['transaction']>) => {
          try {
            return await target.transaction(...args);
          } catch (error) {
            if (error === writeError) {
              rolledBack.release();
              await gate.wait;
            }
            throw error;
          }
        };
      },
    });
    const at = Date.now();
    const first = runRound(() => startCredentialMaintenanceScheduler(delayed, { clock: () => new Date(at), onError }));
    try {
      await rolledBack.wait;
      await runRound(() =>
        startCredentialMaintenanceScheduler(source(false), {
          clock: () => new Date(at + 6 * 60_000),
          onError,
        }),
      );
      expect(events(credential)).toEqual([[id, 'INTERNAL_ERROR', 2]]);
      expect(log).toHaveBeenCalledTimes(1);
      log.mockClear();
    } finally {
      gate.release();
      await first;
    }
    expect(onError.mock.calls).toEqual([[cleanupError]]);
    expect(warn).not.toHaveBeenCalled();
    expect(await state()).toEqual({ credential_state: 'issued', credential_attempts: 1, credential_error: null });
    expect(log.mock.calls).toEqual([['SERVICE_UNAVAILABLE']]);
    expect(await count(credential, id)).toBe(2);
  } finally {
    resetCredentialConfig();
  }
});
