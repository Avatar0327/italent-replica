import { randomUUID } from 'node:crypto';
import { createTenant, type Db, eq, jobFailureCounts, setTenantStatus, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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

const testDb = useTestDb();
const db = () => testDb().db;
const meta = () => ({ actorUserId: null, commandId: randomUUID() });
const tenant = () => createTenant(db(), { code: randomUUID(), name: '合成租户' }, meta());
const marker = 'EMP-合成业务值-7429';
const fault = () => new AppError('SERVICE_UNAVAILABLE', marker);
const credential = 'survey360.credential-maintenance';
const sequence = 'job.sequence-sync';
const log = vi.fn();
beforeEach(() => {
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
  await start(source).stop();
  expect(log.mock.calls.filter(([line]) => line === 'SERVICE_UNAVAILABLE')).toHaveLength(2);
  await start(db()).stop();
  await start(source).stop();
  expect(events(job)).toEqual([
    [id, 'SERVICE_UNAVAILABLE', 1],
    [id, 'SERVICE_UNAVAILABLE', 2],
  ]);
  fail = false;
  await start(source).stop();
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
  await startQualificationSyncScheduler(brokenScan).stop();
  await startQualificationSyncScheduler(brokenScan).stop();
  await startQualificationSyncScheduler(db()).stop();
  await startQualificationSyncScheduler(brokenScan).stop();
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
  for (let i = 0; i < 4; i++) await startSequenceSyncScheduler(source).stop();
  await startSequenceSyncScheduler(db()).stop();
  await startSequenceSyncScheduler(source).stop();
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
  for (let i = 0; i < 4; i++) await startCredentialMaintenanceScheduler(source, { onError }).stop();
  expect(onError).toHaveBeenCalledTimes(4);
  for (const [e] of onError.mock.calls) expect(e).toBe(error);
  expect(await count(credential, c!.id)).toBe(1);
  expect(await count(credential, a!.id)).toBe(0);
  await startCredentialMaintenanceScheduler(db(), { onError }).stop();
  await startCredentialMaintenanceScheduler(source, { onError }).stop();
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
  await startCredentialMaintenanceScheduler(source, { onError }).stop();
  expect(events(credential)).toEqual([[null, 'SERVICE_UNAVAILABLE', 1]]);
  const monitor = { failure: vi.fn().mockRejectedValue(fault()), success: vi.fn() };
  const options = { onError, monitor };
  await startCredentialMaintenanceScheduler(source, options).stop();
  expect(monitor.failure).toHaveBeenCalledTimes(1);
  expect(onError.mock.calls).toEqual([[error], [error]]);
  expect(await count(credential, id)).toBe(1);
});
