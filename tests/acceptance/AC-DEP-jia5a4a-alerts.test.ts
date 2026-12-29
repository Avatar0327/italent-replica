import { randomUUID } from 'node:crypto';
import {
  createTenant,
  eq,
  jobFailureCounts,
  platformJobFailureCounts,
  successionCalcRuns,
  successionSyncBatches,
  withPlatform,
  withTenant,
  type Db,
  type Tx,
} from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as commands from '../../apps/api/src/commands.js';
import { AppError } from '../../apps/api/src/errors.js';
import { createJobFailureMonitor } from '../../apps/api/src/job-failure-alert.js';
import { startAttachmentCleanupScheduler } from '../../apps/api/src/modules/attachments/cleanup-scheduler.js';
import { startContractScheduler } from '../../apps/api/src/modules/contracts/scheduler.js';
import { runESignJobs, startESignScheduler } from '../../apps/api/src/modules/esign/scheduler.js';
import * as offers from '../../apps/api/src/modules/offer/sync.js';
import { runOfferSyncSweep, startOfferSyncScheduler } from '../../apps/api/src/modules/offer/sync-scheduler.js';
import { startOrderCodeScheduler } from '../../apps/api/src/modules/personnel/order-code-scheduler.js';
import { SUCCESSION_PRODUCERS } from '../../apps/api/src/modules/succession/calc-jobs.js';
import * as worker from '../../apps/api/src/modules/succession/calc-worker.js';
import { registerSuccessionSync } from '../../apps/api/src/modules/succession/ports.js';
import { startSuccessionScheduler, SUCCESSION_JOBS } from '../../apps/api/src/modules/succession/scheduler.js';
import * as sync from '../../apps/api/src/modules/succession/sync-consume.js';

import { createInMemoryTalentReviewSyncPort } from '../../apps/api/src/modules/talent-review/sync-port-memory.js';
import { syncFixture, FX } from './support/sync-port-contract.js';
import { syncTestTransaction } from './AC-SC-sync-support.js';
import { enableHealthRunner } from './AC-SC-07-health-support.js';
import { successionWorld, SC_NOW, SC_TODAY } from './AC-SC-support.js';

// 只替换候选、锁和业务写入。真实 start 首轮、租户循环、回执、监控与计数库，stop 等到上报完成。
const testDb = useTestDb();
const sample = randomUUID();
const fault = new AppError('CONFLICT', sample);
const item = { id: sample, employeeId: sample, kind: 'activate' };
const tenant = (id: string) => ({ id, timezone: 'UTC', status: 'active' });
let a: string;
let b: string;
let monitor: ReturnType<typeof createJobFailureMonitor>;
const onError = vi.fn();
let logs: string[];
beforeEach(async () => {
  const seed = async () =>
    (
      await createTenant(
        testDb().db,
        { code: randomUUID(), name: '合成租户' },
        { actorUserId: null, commandId: randomUUID() },
      )
    ).id;
  a = await seed();
  b = await seed();
  logs = [];
  onError.mockReset();
  vi.stubEnv('JOB_FAILURE_ALERT_THRESHOLD', '3');
  monitor = createJobFailureMonitor(testDb().db);
  vi.spyOn(console, 'error').mockImplementation((...args) => void logs.push(args.join(' ')));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  expect(logs.join(' ')).not.toContain(sample);
});
const seen = (job: string, level = 'error') =>
  logs
    .filter((s) => s.startsWith('{'))
    .map((s) => JSON.parse(s))
    .filter((r) => r.job === job && r.level === level && r.event === 'job.failure')
    .map((r) => [r.tenantId, r.code, r.count]);

function fixture(query: () => unknown, where: () => unknown = () => []) {
  return {
    transaction: async (work: (tx: Tx) => Promise<unknown>) => {
      let setup = 2; // withPlatform / withTenant 的 set_config 和 SET LOCAL ROLE
      return work({
        execute: async () => (setup-- > 0 ? [] : query()),
        select: () => ({ from: () => ({ where }) }),
        insert: () => ({ values: () => ({ onConflictDoUpdate: async () => undefined }) }),
      } as unknown as Tx);
    },
  } as unknown as Db;
}
const sequence =
  (...pages: unknown[]) =>
  () =>
    pages.shift() ?? [];
const options = () => ({ monitor, onError });

// 平台计数跨用例共享，不能从上一例已写入的槽之前重新起算。
let lastRound = 0;
function distinctRounds() {
  lastRound = Math.max(lastRound, Date.now());
  return (start: () => { stop(): Promise<void> }) => {
    // JobRound 在 start 首轮同步取槽。同槽失败优先（DEC-1310），只在启动时为不同轮各推进 1ms。
    const clock = vi.spyOn(Date, 'now').mockReturnValue(++lastRound);
    try {
      return start().stop();
    } finally {
      clock.mockRestore();
    }
  };
}

it('A1/A4 合同只清本轮完整租户，截断、后续租户保留计数，失败保留原汇总回调', async () => {
  const job = 'contracts';
  const run = (query: () => unknown) =>
    startContractScheduler(fixture(query, sequence([], [], [], [{ status: 'cancelled' }])), options()).stop();
  await monitor.failure(job, b, fault);
  // 第一条锁定后申请已丢失，回查无成功记录；第二租户实际处理一条已撤销申请，记录 skipped。
  await run(sequence([tenant(a), tenant(b)], [item], [item], [], [], [], [], [item], [item], [], []));
  expect(onError.mock.calls).toEqual([[new Error('合同任务失败 1 条，请查看失败列表')]]);
  expect(seen(job)).toEqual([
    [b, 'CONFLICT', 1],
    [a, 'NOT_FOUND', 1],
  ]);
  await monitor.failure(job, b, fault);
  await run(sequence([tenant(a), tenant(b)], Array(101).fill(item)));
  await monitor.failure(job, a, fault);
  await monitor.failure(job, b, fault);
  expect(seen(job).slice(-3)).toEqual([
    [b, 'CONFLICT', 1],
    [a, 'CONFLICT', 2],
    [b, 'CONFLICT', 2],
  ]);
});

it('A1/A2/A3/A6 电子签两类扫描失败只计一次，保留逐类回调、原返回，空轮保留计数', async () => {
  const job = 'esign';
  const scan = () => {
    let n = 0;
    return fixture(() => {
      if (++n === 1) return [tenant(a), tenant(b)];
      if (n <= 3) throw fault;
      return [];
    });
  };
  expect(await runESignJobs(scan(), { onError })).toEqual({ expired: 0, reminded: 0, skipped: 0, failed: 2 });
  const original = onError.mock.calls.map(([err]) => err.message);
  onError.mockClear();
  await monitor.failure(job, b, fault);
  const run = distinctRounds();
  for (let i = 0; i < 4; i++) await run(() => startESignScheduler(scan(), options()));
  expect(onError.mock.calls.map(([err]) => err.message)).toEqual(Array(4).fill(original).flat());
  expect(seen(job, 'alert')).toEqual([[a, 'CONFLICT', 3]]);
  await run(() => startESignScheduler(fixture(sequence([tenant(a)])), options()));
  await run(() => startESignScheduler(scan(), options()));
  await monitor.failure(job, b, fault);
  expect(seen(job).map((r) => r[2])).toEqual([1, 1, 2, 3, 4, 5, 2]);
});

it('A1/A4/A6 Offer 只报 errors，保留两字段结构；业务失败不告警，空轮和满额不清零', async () => {
  const job = 'offer.sync';
  vi.spyOn(offers, 'readOfferSyncSetting').mockResolvedValue({
    enabled: true,
    mode: 'on_accept',
    days: 30,
    internConversion: true,
  });
  const attempt = vi.spyOn(offers, 'syncOfferWhenDue').mockRejectedValue(fault);
  const db = () => fixture(sequence([tenant(a)], [item]));
  const errors = [{ offerId: sample, code: 'CONFLICT' }];
  expect(await runOfferSyncSweep(db())).toEqual({ scanned: 1, synced: [], failed: [], errors });
  await startOfferSyncScheduler(db(), options()).stop();
  expect(onError.mock.calls).toEqual([[new Error(`Offer 补同步部分未处理：${JSON.stringify(errors)}`)]]);
  expect(seen(job)).toEqual([[a, 'CONFLICT', 1]]);
  await startOfferSyncScheduler(fixture(sequence([tenant(a)])), options()).stop();
  attempt.mockResolvedValue({ attempted: true, row: { syncStatus: 'success' } as never });
  vi.spyOn(await import('../../apps/api/src/tenant-init-gate.js'), 'lockTenantInitGateShared').mockResolvedValue();
  const full = fixture(sequence([tenant(a)], ...Array(25).fill(Array(200).fill(item))));
  await startOfferSyncScheduler(full, options()).stop();
  expect(attempt).toHaveBeenCalledTimes(5002);
  await monitor.failure(job, a, fault);
  expect(seen(job).at(-1)).toEqual([a, 'CONFLICT', 2]);
  attempt.mockResolvedValue({ attempted: true, row: { syncStatus: 'failed' } as never });
  await startOfferSyncScheduler(db(), options()).stop();
  expect(seen(job)).toHaveLength(2);
});

it('A1/A5 单号同一时段两实例计一次，回执写失败不另计，原回调仍各两次', async () => {
  const clock = vi.fn(() => new Date(36000000));
  vi.spyOn(commands, 'runCommand').mockRejectedValue(fault);
  const run = () => {
    let first = true;
    const db = fixture(() => {
      if (!first) throw fault;
      first = false;
      return [tenant(a)];
    });
    return startOrderCodeScheduler(db, { ...options(), clock }).stop();
  };
  await Promise.all([run(), run()]);
  expect(clock).toHaveBeenCalledTimes(2);
  const errors = [{ tenantId: a, state: 'failed', error: 'CONFLICT' }];
  expect(onError.mock.calls.map(([e]) => e.message).sort()).toEqual(
    Array(2)
      .fill(['人员排序失败回执无法保存', `人员排序重算失败：${JSON.stringify(errors)}`])
      .flat()
      .sort(),
  );
  expect(seen('personnel.order-code')).toEqual([[a, 'CONFLICT', 1]]);
});

it('A1/A4 附件失败不被清零，500 个候选即使全被锁跳过也不清零', async () => {
  const job = 'attachments.cleanup';
  const run = (count: number, fail: boolean) => {
    let read = 0;
    const where = () => ({
      for: () => {
        if (!fail) return [];
        if (++read === 1) throw fault;
        return [{ status: 'registered' }];
      },
      [Symbol.iterator]: () => [][Symbol.iterator](),
    });
    return startAttachmentCleanupScheduler(
      fixture(sequence([tenant(a)], Array(count).fill(item)), where),
      options(),
    ).stop();
  };
  await run(1, true);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(onError.mock.calls[0]![0].message).toContain('附件清理失败 1 条');
  expect(seen(job)).toEqual([[a, 'INTERNAL_ERROR', 1]]);
  await run(500, false);
  await monitor.failure(job, a, fault);
  expect(seen(job).at(-1)).toEqual([a, 'CONFLICT', 2]);
});

it('A2 整轮抛错归平台，第四次不重复告警，成功清零，原附件回调仍脱敏', async () => {
  const job = 'attachments.cleanup';
  const run = distinctRounds();
  const fail = () =>
    run(() =>
      startAttachmentCleanupScheduler(
        fixture(() => {
          throw fault;
        }),
        options(),
      ),
    );
  for (let i = 0; i < 4; i++) await fail();
  expect(seen(job, 'alert')).toEqual([[null, 'CONFLICT', 3]]);
  await run(() => startAttachmentCleanupScheduler(fixture(sequence([])), options()));
  await fail();
  expect(seen(job).map((r) => r[2])).toEqual([1, 2, 3, 4, 1]);
  expect(onError.mock.calls).toEqual(Array(5).fill([new Error('附件清理运行失败：app_error: 业务校验未通过')]));
});

it('A1 继任逐 kind 计，租户汇总、整轮抛错均不阻断后续任务，监控抛错也隔离', async () => {
  const next = vi.fn(async () => {});
  const jobs = [
    SUCCESSION_JOBS.find((j) => j.kind === 'exit_sweep')!,
    {
      kind: 'org_stats' as const,
      run: async () => {
        throw fault;
      },
    },
    { kind: 'org_health' as const, run: next },
  ];
  vi.spyOn(
    SUCCESSION_PRODUCERS.find((p) => p.kind === 'exit_sweep')!,
    'runTenant',
  ).mockRejectedValue(fault);
  const run = () => startSuccessionScheduler(fixture(sequence([tenant(a)])), { ...options(), jobs }).stop();
  await run();
  expect(seen('succession.exit_sweep')).toEqual([[a, 'SERVICE_UNAVAILABLE', 1]]);
  expect(seen('succession.org_stats')).toEqual([[null, 'CONFLICT', 1]]);
  vi.spyOn(monitor, 'failure').mockRejectedValue(fault);
  vi.spyOn(monitor, 'success').mockRejectedValue(fault);
  await run();
  expect(next).toHaveBeenCalledTimes(2);
  expect(onError.mock.calls).toEqual([
    ['org_stats', fault],
    ['org_stats', fault],
  ]);
});

it('A1/A4 继任恢复吞下的批次异常计一次，退避跳过不清零，实际完成才清零', async () => {
  const job = 'succession.sync_recovery';
  const jobs = SUCCESSION_JOBS.filter((j) => j.kind === 'sync_recovery');
  const batch = { id: sample, status: 'waiting', autoRetryCount: 0, revision: 1 };
  const consume = vi.spyOn(sync, 'consumeRun').mockRejectedValue(fault);
  const save = vi.spyOn(sync, 'save').mockResolvedValue(batch as never);
  const nextRound = distinctRounds();
  const run = async (retry: boolean) => {
    const page = sequence([retry ? { ...batch, nextRetryAt: new Date(Date.now() + 600000) } : batch], []);
    const where = () => Object.assign([tenant(a)], { orderBy: () => ({ limit: page }), for: () => [batch] });
    const db = fixture(sequence([tenant(a)], []), where);
    registerSuccessionSync(db, (deps) => ({ ...deps, port: { loadRun: async () => ({}) } }) as never);
    await nextRound(() => startSuccessionScheduler(db, { ...options(), jobs }));
  };
  await run(false);
  await run(true);
  await run(false);
  expect(save).toHaveBeenCalledTimes(2);
  expect(seen(job)).toEqual([
    [a, 'CONFLICT', 1],
    [a, 'CONFLICT', 2],
  ]);
  // 重读别的实例已提交的终态不代表本轮处理成功或失败。
  for (const status of ['completed', 'blocked']) {
    consume.mockResolvedValueOnce({ status } as never);
    await run(false);
    expect(await count(a, job)).toBe(2);
  }
  const completed = { status: 'completed' } as NonNullable<Awaited<ReturnType<typeof sync.consumeRun>>>;
  sync.savedBatches.add(completed);
  consume.mockResolvedValueOnce(completed);
  await run(false);
  await run(false);
  expect(seen(job).at(-1)).toEqual([a, 'CONFLICT', 1]);
  expect(onError).not.toHaveBeenCalled();
});

async function count(tenantId: string, job: string) {
  const [row] = await withTenant(testDb().db, tenantId, (tx) =>
    tx.select().from(jobFailureCounts).where(eq(jobFailureCounts.job, job)),
  );
  return row?.count;
}

it('AC-DEP-jia5a4a A4 继任计算空轮只清平台，连续 blocked 累计到告警，成功推进后清租户', async () => {
  const w = await successionWorld(testDb().db, 'alert-health');
  const tenantId = w.tenant.id;
  const job = 'succession.org_health';
  const jobs = SUCCESSION_JOBS.filter((j) => j.kind === 'org_health');
  const nextRound = distinctRounds();
  const tick = () => nextRound(() => startSuccessionScheduler(w.db, { jobs, clock: () => SC_NOW, onError }));
  const advance = async () => {
    const id = await w.asTenant((tx) =>
      worker.enqueueCalcRun(
        tx,
        {
          tenantId,
          kind: 'org_health',
          trigger: 'manual',
          commandId: randomUUID(),
          requestedBy: w.user.id,
          businessDate: SC_TODAY,
          objects: [],
        },
        SC_NOW,
      ),
    );
    await tick();
    const [run] = await w.asTenant((tx) => tx.select().from(successionCalcRuns).where(eq(successionCalcRuns.id, id)));
    return run?.status;
  };
  // 未配置系统主体，真实 worker 将 run 落为 blocked，下一次扫描取不到该 run。
  expect(await advance()).toBe('blocked');
  expect(await count(tenantId, job)).toBe(1);
  await monitor.failure(job, null, fault);
  await tick();
  const [platform] = await withPlatform(w.db, (tx) =>
    tx.select().from(platformJobFailureCounts).where(eq(platformJobFailureCounts.job, job)),
  );
  expect(platform?.count).toBe(0);
  expect(await count(tenantId, job)).toBe(1);
  expect(await advance()).toBe('blocked');
  await tick();
  expect(await advance()).toBe('blocked');
  expect(await count(tenantId, job)).toBe(3);
  expect(seen(job, 'alert')).toEqual([[tenantId, 'INTERNAL_ERROR', 3]]);
  await enableHealthRunner(w);
  expect(await advance()).toBe('succeeded');
  expect(await count(tenantId, job)).toBe(0);
  expect(onError).not.toHaveBeenCalled();
});

it('AC-DEP-jia5a4a A4 合同未满额但员工行被锁或无候选时均保留计数', async () => {
  const job = 'contracts';
  const tick = (items: unknown[]) =>
    startContractScheduler(fixture(sequence([tenant(a)], items, [])), options()).stop();
  await monitor.failure(job, a, fault);
  await tick([item]);
  expect(await count(a, job)).toBe(1);
  await tick([]);
  expect(await count(a, job)).toBe(1);
  expect(onError).not.toHaveBeenCalled();
});

it('AC-DEP-jia5a4a A4 附件未满额但文件行被锁或无候选时均保留计数', async () => {
  const job = 'attachments.cleanup';
  const tick = (items: unknown[]) =>
    startAttachmentCleanupScheduler(
      fixture(sequence([tenant(a)], items, []), () => ({ for: () => [] })),
      options(),
    ).stop();
  await monitor.failure(job, a, fault);
  await tick([item]);
  expect(await count(a, job)).toBe(1);
  await tick([]);
  expect(await count(a, job)).toBe(1);
  expect(onError).not.toHaveBeenCalled();
});

it('AC-DEP-jia5a4a R1 电子签失败间隔空轮仍在第三次告警，实际执行 skipped 才复位', async () => {
  const job = 'esign';
  const command = vi.spyOn(commands, 'runCommand').mockRejectedValue(fault);
  const nextRound = distinctRounds();
  const tick = (items: unknown[]) =>
    nextRound(() =>
      startESignScheduler(
        fixture(sequence([tenant(a)], items, []), () => ({ for: () => [] })),
        options(),
      ),
    );
  await tick([item]);
  await tick([]);
  await tick([item]);
  await tick([]);
  await tick([item]);
  expect(seen(job).map((row) => row[2])).toEqual([1, 2, 3]);
  expect(seen(job, 'alert')).toEqual([[a, 'CONFLICT', 3]]);
  command.mockImplementationOnce((db, _, cmd) => db.transaction((tx) => cmd.execute(tx, cmd.id!)));
  await tick([item]);
  expect(await count(a, job)).toBe(0);
});

it.each(['contracts', 'esign', 'personnel.order-code'])('AC-DEP-jia5a4a R1 %s 只重读成功回执不清零', async (job) => {
  await monitor.failure(job, a, fault);
  vi.spyOn(commands, 'runCommand').mockResolvedValue({ status: 200, body: { outcome: 'expired' } });
  const db = fixture(sequence([tenant(a)], [item], [item], [item]));
  if (job === 'contracts') await startContractScheduler(db, options()).stop();
  if (job === 'esign') await startESignScheduler(db, options()).stop();
  if (job === 'personnel.order-code') await startOrderCodeScheduler(db, options()).stop();
  expect(await count(a, job)).toBe(1);
  expect(onError).not.toHaveBeenCalled();
});

it('AC-DEP-jia5a4a R1 单号从一小时改三小时，两个新周期继续累计，命令号仍按原槽序号', async () => {
  const hour = 3600000;
  const command = vi.spyOn(commands, 'runCommand').mockRejectedValue(fault);
  const tick = (period: number, time: number) =>
    startOrderCodeScheduler(fixture(sequence([tenant(a)])), {
      ...options(),
      intervalMs: period * hour,
      clock: () => new Date(time * hour),
    }).stop();
  await tick(1, 10);
  await tick(3, 12);
  await tick(3, 15);
  expect(command.mock.calls.map(([, , cmd]) => cmd.id)).toEqual([
    'person-order:3600000:10',
    'person-order:10800000:4',
    'person-order:10800000:5',
  ]);
  expect(await count(a, 'personnel.order-code')).toBe(3);
  expect(seen('personnel.order-code', 'alert')).toEqual([[a, 'CONFLICT', 3]]);
});

// DEC-1465 已接受的代价：首个新槽落在旧槽之前，漏记失败可使告警推迟一次，漏清成功可使告警提前一次。
it.each(['失败', '成功'])('AC-DEP-jia5a4a DEC-1465 单号调长间隔重启，首个新时段%s仍保留计数', async (outcome) => {
  const hour = 3600000;
  const job = 'personnel.order-code';
  const command = vi.spyOn(commands, 'runCommand').mockRejectedValue(fault);
  const success = vi.spyOn(monitor, 'success');
  const failure = vi.spyOn(monitor, 'failure');
  const tick = (period: number, time: number) =>
    startOrderCodeScheduler(fixture(sequence([tenant(a)])), {
      ...options(),
      intervalMs: period * hour,
      clock: () => new Date(time * hour),
    }).stop();
  await tick(1, 8);
  expect(await count(a, job)).toBe(1);
  await tick(1, 10);
  expect(await count(a, job)).toBe(2);
  if (outcome === '成功')
    command.mockImplementationOnce((_, ctx, cmd) =>
      withTenant(testDb().db, ctx.tenantId, (tx) => cmd.execute(tx, cmd.id!)),
    );
  await tick(3, 11);
  if (outcome === '成功') expect(success).toHaveBeenCalledWith(job, a, 9 * hour);
  else expect(failure).toHaveBeenCalledWith(job, a, expect.anything(), 9 * hour);
  expect(await count(a, job)).toBe(2);
  expect(seen(job, 'alert')).toEqual([]);
  await tick(3, 12);
  expect(await count(a, job)).toBe(3);
  expect(seen(job, 'alert')).toEqual([[a, 'CONFLICT', 3]]);
  expect(onError).toHaveBeenCalledTimes(outcome === '成功' ? 3 : 4);
});

function barrier() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

it('AC-DEP-jia5a4a R1 三个实例先选中同一条 run 再依次执行，只有落库 blocked 的实例记失败', async () => {
  const w = await successionWorld(testDb().db, 'alert-race');
  const tenantId = w.tenant.id;
  const job = 'succession.org_health';
  const jobs = SUCCESSION_JOBS.filter((j) => j.kind === 'org_health');
  const id = await w.asTenant((tx) =>
    worker.enqueueCalcRun(
      tx,
      {
        tenantId,
        kind: 'org_health',
        trigger: 'manual',
        commandId: randomUUID(),
        requestedBy: w.user.id,
        businessDate: SC_TODAY,
        objects: [],
      },
      SC_NOW,
    ),
  );
  const selected = barrier();
  const original = worker.runCalcPage;
  let arrivals = 0;
  let previous = selected.ready;
  vi.spyOn(worker, 'runCalcPage').mockImplementation(async (...args) => {
    if (args[2] !== id) return original(...args);
    const page = previous.then(() => original(...args));
    previous = page.then(() => undefined);
    if (++arrivals === 3) selected.release();
    return page;
  });
  const tick = () => startSuccessionScheduler(w.db, { jobs, clock: () => SC_NOW, onError }).stop();
  await Promise.all([tick(), tick(), tick()]);
  expect(arrivals).toBe(3);
  const [run] = await w.asTenant((tx) => tx.select().from(successionCalcRuns).where(eq(successionCalcRuns.id, id)));
  expect(run?.status).toBe('blocked');
  expect(await count(tenantId, job)).toBe(1);
  expect(seen(job, 'alert')).toEqual([]);
  expect(onError).not.toHaveBeenCalled();
});

async function plannedRecovery(code: string) {
  const w = await successionWorld(testDb().db, code);
  const tenantId = w.tenant.id;
  const std = await w.standard();
  await enableHealthRunner(w);
  const fixture = syncFixture();
  const source = fixture.runs![0]!;
  const runId = randomUUID();
  const port = createInMemoryTalentReviewSyncPort({
    ...fixture,
    tenantId,
    runs: [
      {
        ...source,
        header: {
          ...source.header,
          runId,
          actorUserId: w.user.id,
          ownerUserId: w.user.id,
          principalUserId: w.user.id,
          businessDate: SC_TODAY,
          scopeExplicit: true,
          scopeOrgIds: [std.orgA.id],
        },
        nominations: [std.successor1, std.successor2].map((employee, i) => ({
          ...source.nominations[0]!,
          nominationId: i ? FX.n2 : FX.n1,
          objectId: i ? FX.o2 : FX.o1,
          kind: 'org',
          orgId: std.orgA.id,
          positionId: null,
          successorEmployeeId: employee.id,
          readinessId: null,
          readinessCode: null,
        })),
        orgHealth: [],
      },
    ],
  });
  const deps = {
    db: w.db,
    port,
    clock: () => SC_NOW,
    authorize: () => true,
    transaction: syncTestTransaction(w.db, tenantId, port),
  };
  const batch = await sync.planSyncRun(deps, { tenantId, runId, leaseOwner: randomUUID() });
  expect(batch?.status).toBe('executing');
  return { w, tenantId, runId, deps, port };
}

it('AC-DEP-jia5a4a R1 恢复计划在执行前撤回来源权限，completed / partial 从 1 计到 2', async () => {
  const { w, tenantId, runId, deps, port } = await plannedRecovery('alert-sync');
  port.revoke({ objectIds: [FX.o1] });
  port.advance(121);
  registerSuccessionSync(w.db, () => deps);
  const job = 'succession.sync_recovery';
  await monitor.failure(job, tenantId, fault);
  const jobs = SUCCESSION_JOBS.filter((j) => j.kind === 'sync_recovery');
  await startSuccessionScheduler(w.db, { jobs, clock: deps.clock, onError }).stop();
  const [result] = await w.asTenant((tx) =>
    tx.select().from(successionSyncBatches).where(eq(successionSyncBatches.sourceRunId, runId)),
  );
  expect(result).toMatchObject({ status: 'completed', result: 'partial' });
  expect(await count(tenantId, job)).toBe(2);
  expect(seen(job).at(-1)).toEqual([tenantId, 'INTERNAL_ERROR', 2]);
  expect(onError).not.toHaveBeenCalled();
});

it('AC-DEP-jia5a4a R1 exit_sweep 失败上报受阻时 position_risk 已完成，stop 等上报释放', async () => {
  const entered = barrier();
  const resume = barrier();
  const failure = monitor.failure.bind(monitor);
  vi.spyOn(monitor, 'failure').mockImplementation(async (...args) => {
    entered.release();
    await resume.ready;
    await failure(...args);
  });
  let finished = false;
  const jobs = [
    {
      kind: 'exit_sweep' as const,
      run: async () => {
        throw fault;
      },
    },
    {
      kind: 'position_risk' as const,
      run: async () => {
        finished = true;
      },
    },
  ];
  let stopped = false;
  const stop = startSuccessionScheduler(testDb().db, { ...options(), jobs })
    .stop()
    .then(() => {
      stopped = true;
    });
  try {
    await entered.ready;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(finished).toBe(true);
    expect(stopped).toBe(false);
    expect(onError.mock.calls).toEqual([['exit_sweep', fault]]);
  } finally {
    resume.release();
    await stop;
  }
  expect(stopped).toBe(true);
  expect(seen('succession.exit_sweep')).toEqual([[null, 'CONFLICT', 1]]);
});

it.each(['租户', '平台'])('AC-DEP-jia5a4a %s迟到的清零不能覆盖另一个实例的两轮失败', async (scope) => {
  const rounds = delayedESign(scope === '平台', 'success');
  await rounds.interleave();
  expect(await rounds.read()).toBe(2);
  await rounds.tick(true);
  expect(await rounds.read()).toBe(3);
  expect(seen('esign', 'alert')).toEqual([[rounds.owner, 'CONFLICT', 3]]);
  await rounds.tick(false);
  expect(await rounds.read()).toBe(0);
});

it.each(['租户', '平台'])('AC-DEP-jia5a4a DEC-1462 %s较早失败迟到，告警只推迟，不会一直漏', async (scope) => {
  const rounds = delayedESign(scope === '平台', 'failure');
  await rounds.interleave();
  expect(await rounds.read()).toBe(2);
  expect(seen('esign')).toEqual([
    [rounds.owner, 'CONFLICT', 1],
    [rounds.owner, 'CONFLICT', 2],
  ]);
  expect(seen('esign', 'alert')).toEqual([]);
  await rounds.tick(true);
  expect({ count: await rounds.read(), alerts: seen('esign', 'alert') }).toEqual({
    count: 3,
    alerts: [[rounds.owner, 'CONFLICT', 3]],
  });
  await rounds.tick(false);
  expect(await rounds.read()).toBe(0);
});

function delayedESign(platform: boolean, delayed: 'success' | 'failure') {
  const owner = platform ? null : a;
  const entered = barrier();
  const resume = barrier();
  const nextRound = distinctRounds();
  vi.spyOn(commands, 'runCommand').mockImplementation((db, _, cmd) => db.transaction((tx) => cmd.execute(tx, cmd.id!)));
  const read = async () => {
    if (owner !== null) return count(owner, 'esign');
    const [row] = await withPlatform(testDb().db, (tx) =>
      tx.select().from(platformJobFailureCounts).where(eq(platformJobFailureCounts.job, 'esign')),
    );
    return row?.count;
  };
  const tick = (fail: boolean, reporter = monitor) => {
    const page = platform ? sequence([]) : sequence([tenant(a)], [item], []);
    let query = 0;
    const db = fixture(
      () => {
        if (++query === (platform ? 1 : 2) && fail) throw fault;
        return page();
      },
      () => ({ for: () => [] }),
    );
    return nextRound(() => startESignScheduler(db, { monitor: reporter, onError }));
  };
  const interleave = async () => {
    const slow = createJobFailureMonitor(testDb().db);
    const wait = async () => {
      entered.release();
      await resume.ready;
    };
    if (delayed === 'success') {
      slow.success = async (...args) => {
        if (args[1] === owner) await wait();
        await monitor.success(...args);
      };
    } else {
      slow.failure = async (...args) => {
        if (args[1] === owner) await wait();
        await monitor.failure(...args);
      };
    }
    const first = tick(delayed === 'failure', slow);
    try {
      await entered.ready;
      await tick(true);
      if (delayed === 'failure') expect(await read()).toBe(1);
      await tick(true);
      expect(await read()).toBe(2);
    } finally {
      resume.release();
      await first;
    }
  };
  return { owner, tick, read, interleave };
}

// DEC-1466 已知限制，F-767：回查时版本已变，不能确定归属，失败不增计、成功不清零。
it.each([
  { scenario: '本次 partial 已提交', size: 1 },
  { scenario: '本次 succeeded 已提交', size: 0 },
  { scenario: '本次只提交 running，另一实例接续写成 partial', size: 201 },
  { scenario: '本次 partial 已回滚，另一实例提交相同 revision 和状态', size: 1, rollback: true },
])('AC-DEP-jia5a4a F-767 计算提交确认丢失，$scenario，保持原计数', async ({ size, rollback }) => {
  const { tenantId, job } = await lostCalcConfirmation(size, rollback);
  expect(await count(tenantId, job)).toBe(1);
  expect(
    seen(job)
      .filter(([owner]) => owner === tenantId)
      .map(([, code]) => code),
  ).toEqual(['CONFLICT']);
});

it('AC-DEP-jia5a4a DEC-1466 继任计算和异常回查均不发出 txid_ 查询', async () => {
  const dialect = Reflect.get(testDb().db, 'dialect') as { sqlToQuery: (query: unknown) => { sql: string } };
  const trace = vi.spyOn(dialect, 'sqlToQuery');
  await lostCalcConfirmation(2);
  const statements = trace.mock.results.flatMap((r) => (r.type === 'return' ? [r.value.sql] : []));
  expect(statements.filter((s) => /from "succession_calc_runs".*for update/is.test(s)).length).toBeGreaterThanOrEqual(
    2,
  );
  expect(statements.filter((s) => /txid_/i.test(s))).toEqual([]);
});

// 拦截真实页事务的返回点。回滚场景在事务回调内抛错，其他场景在提交完成后才抛错。
async function lostCalcConfirmation(size: number, rollback = false) {
  const w = await successionWorld(testDb().db, `r3-calc-${size}-${Number(rollback)}`);
  await enableHealthRunner(w);
  const tenantId = w.tenant.id;
  const job = 'succession.org_health';
  const id = await w.asTenant((tx) =>
    worker.enqueueCalcRun(
      tx,
      {
        tenantId,
        kind: 'org_health',
        trigger: 'manual',
        commandId: randomUUID(),
        requestedBy: w.user.id,
        businessDate: SC_TODAY,
        // 合成的组织不存在，真实健康度处理器将对象记为失败。
        objects: Array.from({ length: size }, () => ({ objectId: randomUUID(), objectType: 'org' as const })),
      },
      SC_NOW,
    ),
  );
  const read = async (tx: Tx) => (await tx.select().from(successionCalcRuns).where(eq(successionCalcRuns.id, id)))[0]!;
  const original = worker.runCalcPage;
  const lost = new Error('合成提交确认丢失');
  const states: [string, number][] = [];
  let injected = false;
  const transaction: Db['transaction'] = async (work, config) => {
    if (injected) return w.db.transaction(work, config);
    try {
      await w.db.transaction(async (tx) => {
        await work(tx);
        const row = await read(tx);
        states.push([row.status, row.revision]);
        injected = true;
        if (rollback) throw lost;
      }, config);
    } catch (error) {
      if (error !== lost) throw error;
      const row = await w.asTenant(read);
      states.push([row.status, row.revision]);
    }
    if (rollback || size > 200) await original(w.db, tenantId, id, undefined, SC_NOW);
    throw lost;
  };
  const wrapped = new Proxy(w.db, {
    get: (db, key, receiver) => (key === 'transaction' ? transaction : Reflect.get(db, key, receiver)),
  });
  vi.spyOn(worker, 'runCalcPage').mockImplementation((...args) => {
    if (args[2] === id) {
      args[0] = wrapped;
      // 仅接续场景的第一页用无改动处理器，第二页仍走真实健康度处理器。
      if (size > 200)
        args[3] = [
          {
            kind: 'org_health',
            objectType: 'org',
            authorizePage: async () => w.user.id,
            execute: async () => 'unchanged',
          },
        ];
    }
    return original(...args);
  });
  await monitor.failure(job, tenantId, fault);
  const jobs = SUCCESSION_JOBS.filter((j) => j.kind === 'org_health');
  await startSuccessionScheduler(w.db, { jobs, clock: () => SC_NOW, onError }).stop();
  const final = await w.asTenant(read);
  expect(injected).toBe(true);
  const first = size > 200 ? 'running' : final.status;
  expect(states).toEqual(
    rollback
      ? [
          ['partial', 2],
          ['pending', 1],
        ]
      : [[first, 2]],
  );
  expect(final).toMatchObject({ status: size ? 'partial' : 'succeeded', revision: size > 200 ? 3 : 2 });
  expect(onError).not.toHaveBeenCalled();
  return { tenantId, job };
}

it.each([
  { result: 'partial', takeover: false, expected: 2 },
  { result: 'partial', takeover: true, expected: 1 },
  { result: 'succeeded', takeover: false, expected: 0 },
])(
  'AC-DEP-jia5a4a R2 同步恢复完成确认丢失，$result，其他执行者接管=$takeover',
  async ({ result, takeover, expected }) => {
    const { w, tenantId, runId, deps, port } = await plannedRecovery(`r2-sync-${expected}`);
    if (result === 'partial') port.revoke({ objectIds: [FX.o1] });
    port.advance(121);
    const lost = new Error('合成完成确认丢失');
    const otherOwner = randomUUID();
    const completions: { status: unknown; leaseOwner?: unknown }[] = [];
    const transaction: typeof deps.transaction = async (work) => {
      let drop = false;
      try {
        const value = await deps.transaction(async (tx) => {
          const row = await work(tx);
          if (row && typeof row === 'object' && 'status' in row && row.status === 'completed') {
            completions.push(row);
            drop = completions.length === 1;
            if (drop && takeover) throw lost;
          }
          return row;
        });
        if (drop) throw lost;
        return value;
      } catch (error) {
        if (error === lost && takeover) {
          // 原终结事务回滚，等原租约到期，由另一个真实执行者完成，旧执行者只能重读。
          port.advance(121);
          await sync.consumeRun(deps, { tenantId, runId, leaseOwner: otherOwner });
        }
        throw error;
      }
    };
    registerSuccessionSync(w.db, () => ({ ...deps, transaction }));
    const job = 'succession.sync_recovery';
    await monitor.failure(job, tenantId, fault);
    const jobs = SUCCESSION_JOBS.filter((j) => j.kind === 'sync_recovery');
    await startSuccessionScheduler(w.db, { jobs, clock: deps.clock, onError }).stop();
    expect(completions).toHaveLength(2);
    const [written, reread] = completions;
    expect(reread).not.toBe(written);
    expect(written?.leaseOwner).toBeTruthy();
    expect(reread).toMatchObject({
      sourceRunId: runId,
      status: 'completed',
      result,
      leaseOwner: takeover ? otherOwner : written!.leaseOwner,
    });
    expect(onError).not.toHaveBeenCalled();
    expect(await count(tenantId, job)).toBe(expected);
    expect(
      seen(job)
        .filter(([owner]) => owner === tenantId)
        .map(([, code]) => code),
    ).toEqual(expected === 2 ? ['CONFLICT', 'INTERNAL_ERROR'] : ['CONFLICT']);
  },
);
