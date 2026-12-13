import { randomUUID } from 'node:crypto';
import { createTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createJobFailureMonitor } from '../../apps/api/src/job-failure-alert.js';
import {
  startEmploymentActivationScheduler,
  type EmploymentActivationRun,
} from '../../apps/api/src/modules/employment/activation-scheduler.js';

const testDb = useTestDb();
const clock = () => new Date('2026-12-01T00:00:00Z');
const SECRET = 'EMP-合成员工号-9527';
const tenants: string[] = [];
beforeEach(async () => {
  tenants.length = 0;
  for (let i = 0; i < 3; i++) {
    const meta = { actorUserId: null, commandId: randomUUID() };
    tenants.push((await createTenant(testDb().db, { code: randomUUID(), name: '告警租户' }, meta)).id);
  }
});
afterEach(() => (vi.restoreAllMocks(), vi.unstubAllEnvs()));

const run = (tenantId: string, over: Partial<EmploymentActivationRun> = {}): EmploymentActivationRun => ({
  tenantId,
  businessDate: '2026-12-01',
  ranAt: clock().toISOString(),
  activated: [],
  failed: [],
  suspended: [],
  skippedLocked: 0,
  errors: [],
  nextCursor: null,
  ...over,
});
const records = (log: { mock: { calls: unknown[][] } }) =>
  log.mock.calls.map(([line]) => JSON.parse(line as string)).filter((r) => String(r.event).startsWith('job.failure'));

describe('AC-DEP-jia5a3a 定时生效接入失败告警', () => {
  const scenario = async (fake: (cursor?: string) => EmploymentActivationRun[]) => {
    const [, , c] = tenants as [string, string, string];
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const monitor = createJobFailureMonitor(testDb().db);
    await monitor.failure('employment.activation', c, new Error('早先失败')); // 跑完应被清零
    log.mockClear();
    const onError = vi.fn();
    const runFake = vi.fn(async (_db, _meta, input: { cursor?: string } = {}) => ({ runs: fake(input.cursor) }));
    const scheduler = startEmploymentActivationScheduler(testDb().db, {
      intervalMs: 60_000,
      clock,
      onError,
      monitor,
      run: runFake,
    });
    await scheduler.stop();
    const failures = records(log).filter((r) => r.job === 'employment.activation');
    return { failures: failures.map((r) => [r.tenantId, r.code, r.count]), log, onError, monitor };
  };
  const unavailable = () => Object.assign(new Error(SECRET), { code: 'SERVICE_UNAVAILABLE' });

  it('run.errors 逐租户上报且只带错误码，没出错的租户清零', async () => {
    const [a, b, c] = tenants as [string, string, string];
    const errors = [{ employeeId: SECRET, code: 'SERVICE_UNAVAILABLE' }];
    const { failures, log, onError, monitor } = await scenario(() => [run(a, { errors }), run(b), run(c)]);
    expect(failures).toEqual([[a, 'SERVICE_UNAVAILABLE', 1]]);
    expect(JSON.stringify(log.mock.calls) + onError.mock.calls.map(String)).not.toContain(SECRET);
    await monitor.failure('employment.activation', c, new Error('再失败'));
    expect(records(log).at(-1)).toMatchObject({ tenantId: c, count: 1 });
  });

  it('续页中途失败归到该租户上报，且不当作成功清零', async () => {
    const [a, b, c] = tenants as [string, string, string];
    const pages = (cursor?: string) => {
      if (cursor) throw unavailable();
      return [run(a), run(b, { nextCursor: randomUUID() }), run(c)];
    };
    const { failures, log, monitor } = await scenario(pages);
    expect(failures).toEqual([[b, 'SERVICE_UNAVAILABLE', 1]]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
    await monitor.failure('employment.activation', c, new Error('再失败'));
    expect(records(log).at(-1)).toMatchObject({ tenantId: c, count: 2 });
  });

  it('租户路径故障：定时生效、离职账号、离职导入各为故障租户写 alert，正常租户无记录', async () => {
    const [a, b] = tenants as [string, string];
    vi.stubEnv('JOB_FAILURE_ALERT_THRESHOLD', '1');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const real = testDb().db;
    const broken = new Proxy(real, {
      get(target, prop) {
        if (prop !== 'transaction') return Reflect.get(target, prop, target);
        return (fn: (tx: unknown) => Promise<unknown>, config?: unknown) =>
          target.transaction((tx) => {
            const guard = new Proxy(tx, {
              get(inner, key) {
                if (key !== 'execute') return Reflect.get(inner, key, inner);
                return (query: unknown, ...rest: unknown[]) => {
                  if (JSON.stringify(query).includes('app.tenant_id') && JSON.stringify(query).includes(b))
                    throw Object.assign(new Error(SECRET), { code: 'SERVICE_UNAVAILABLE' });
                  return (inner.execute as (...args: unknown[]) => unknown)(query, ...rest);
                };
              },
            });
            return fn(guard);
          }, config as never);
      },
    });
    const scheduler = startEmploymentActivationScheduler(broken, {
      intervalMs: 1000,
      clock,
      onError: () => {},
      monitor: createJobFailureMonitor(real),
    });
    await new Promise((resolve) => setTimeout(resolve, 1600));
    await scheduler.stop();
    const alerts = records(log).filter((r) => r.level === 'alert');
    const jobs = ['employment.activation', 'employment.exit-account', 'employment.exit-import'];
    for (const name of jobs) expect(alerts).toContainEqual(expect.objectContaining({ job: name, tenantId: b }));
    expect(records(log).some((r) => r.tenantId === a)).toBe(false);
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
  });
});
