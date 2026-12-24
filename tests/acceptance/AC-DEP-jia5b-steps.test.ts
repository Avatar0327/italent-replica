import { randomUUID } from 'node:crypto';
import { createTenant, type Db, type Tx } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runAuditRetention } from '../../apps/api/src/audit/retention.js';
import { JobRound } from '../../apps/api/src/job-round.js';
import { runAttachmentCleanup } from '../../apps/api/src/modules/attachments/cleanup.js';
import { runContractJobs } from '../../apps/api/src/modules/contracts/scheduler.js';
import { runCalcPageWith } from '../../apps/api/src/modules/succession/calc-runner.js';
import { consumeRun, planSyncRun } from '../../apps/api/src/modules/succession/sync-consume.js';
import { recoverSyncBatches } from '../../apps/api/src/modules/succession/sync-recovery.js';
import { SyncPortError } from '../../apps/api/src/modules/talent-review/sync-port.js';
import { createInMemoryTalentReviewSyncPort } from '../../apps/api/src/modules/talent-review/sync-port-memory.js';
import { syncFixture, FX } from './support/sync-port-contract.js';
import { syncTestTransaction } from './AC-SC-sync-support.js';
import { enableHealthRunner } from './AC-SC-07-health-support.js';
import { successionWorld, SC_NOW, SC_TODAY } from './AC-SC-support.js';

const testDb = useTestDb();
const sample = randomUUID();
const fault = Object.assign(new Error(sample), { code: '40001', params: [sample] });
const log = vi.fn();
const clock = () => SC_NOW;
const tenant = { id: randomUUID(), timezone: 'UTC', status: 'active' };
const candidate = { id: sample, employeeId: sample, kind: 'activate' };
beforeEach(() => {
  log.mockReset();
  vi.spyOn(console, 'error').mockImplementation(log);
});
afterEach(() => {
  vi.restoreAllMocks();
});

function check(job: string, tenantId: string = tenant.id, code = '40001') {
  expect(log.mock.calls).toEqual([[JSON.stringify({ event: 'job.step.failure', job, tenantId, code })]]);
}

// 只替换候选和加锁回读，保留任务的 catch、返回和计数路径。
function fixture(pages: unknown[], where: () => unknown = () => []) {
  return {
    transaction: async (work: (tx: Tx) => Promise<unknown>) => {
      let setup = 2;
      return work({
        execute: async () => {
          if (setup-- > 0) return [];
          const page = pages.shift();
          if (page === fault) throw fault;
          return page ?? [];
        },
        select: () => ({ from: () => ({ where }) }),
      } as unknown as Tx);
    },
  } as unknown as Db;
}

it('AC-DEP-jia5b B6 继任计算缺处理器后回读 revision 已推进，保留原状态与进度', async () => {
  const run = { kind: 'org_stats', revision: 1, status: 'pending' };
  const rows = [run, { ...run, revision: 2, status: 'succeeded' }];
  const db = fixture([], () => ({ for: () => [rows.shift()] }));
  const progress = { advanced: true };
  expect(await runCalcPageWith(db, tenant.id, sample, [], SC_NOW, progress)).toBe('succeeded');
  expect(progress.advanced).toBe(false);
  check('succession.org_stats', tenant.id, 'INTERNAL_ERROR');
});

it('AC-DEP-jia5b B6 附件回查已清理，不补失败回执也不计成功', async () => {
  let first = true;
  const db = fixture([[tenant], [candidate]], () => ({
    for: () => {
      if (!first) return [{ status: 'purged' }];
      first = false;
      throw fault;
    },
  }));
  const round = new JobRound();
  const fail = vi.spyOn(round, 'fail');
  const complete = vi.spyOn(round, 'complete');
  expect(await runAttachmentCleanup({ db, clock, round })).toEqual({ runs: [{ tenantId: tenant.id, outcomes: [] }] });
  expect(fail).not.toHaveBeenCalled();
  expect(complete).not.toHaveBeenCalled();
  check('attachments.cleanup');
});

it('AC-DEP-jia5b B6 合同处理异常后回查已成功，处理数仍为零', async () => {
  const db = fixture([[tenant], [candidate], fault, [], [candidate]]);
  const round = new JobRound();
  const fail = vi.spyOn(round, 'fail');
  const complete = vi.spyOn(round, 'complete');
  const result = await runContractJobs(db, {}, { clock, round });
  expect(result.runs[0]?.outcomes).toEqual([{ ...candidate, state: 'succeeded' }]);
  expect(fail).not.toHaveBeenCalled();
  expect(complete.mock.calls).toEqual([[tenant.id, 0]]);
  check('contracts');
});

it('AC-DEP-jia5b B6 同步恢复回查版本已变，保留一次失败登记，不写退避', async () => {
  const batch = { id: sample, revision: 1, status: 'waiting', autoRetryCount: 0 };
  const pages = [[batch], []];
  const db = fixture([], () =>
    Object.assign([tenant], {
      orderBy: () => ({ limit: () => pages.shift() }),
      for: () => [{ ...batch, revision: 2 }],
    }),
  );
  const port = createInMemoryTalentReviewSyncPort(syncFixture());
  vi.spyOn(port, 'loadRun').mockRejectedValue(fault);
  const round = new JobRound();
  const fail = vi.spyOn(round, 'fail');
  await expect(
    recoverSyncBatches({ db, clock, port, authorize: () => true }, tenant.id, round),
  ).resolves.toBeUndefined();
  expect(fail.mock.calls).toEqual([[tenant.id, fault]]);
  check('succession.sync_recovery');
});

async function syncCase(code: string) {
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
  return { deps, input: { tenantId, runId, leaseOwner: randomUUID() } };
}

it.each([
  ['plan', true],
  ['plan', false],
  ['execute', true],
  ['execute', false],
] as const)('AC-DEP-jia5b B6 同步 %s 提交=%s，回查或只重试一次，最终只推进一页', async (step, committed) => {
  const { deps, input } = await syncCase('step-' + step + '-' + String(committed));
  const page = step === 'plan' ? vi.spyOn(deps.port, 'registerTargets') : vi.spyOn(deps.port, 'recordOutcome');
  const proof = vi.spyOn(deps.port, 'getPageCommit');
  const original = deps.transaction;
  let attempts = 0;
  deps.transaction = async (work) => {
    const before = page.mock.calls.length;
    let drop = false;
    const result = await original(async (tx) => {
      const value = await work(tx);
      if (page.mock.calls.length > before && ++attempts === 1) {
        if (!committed) throw fault;
        drop = true;
      }
      return value;
    });
    if (drop) throw fault;
    return result;
  };
  expect(await consumeRun(deps, input)).toMatchObject({
    status: 'completed',
    result: 'succeeded',
    nextPageNo: 2,
    autoRetryCount: 0,
  });
  expect(attempts).toBe(committed ? 1 : 2);
  expect(proof).toHaveBeenCalledTimes(1);
  check('succession.sync_recovery', input.tenantId);
});

it('AC-DEP-jia5b B6 租约占用正常让出，不报失败', async () => {
  const { deps, input } = await syncCase('step-leased');
  vi.spyOn(deps.port, 'beginConsumption').mockRejectedValueOnce(new SyncPortError('CONSUMPTION_LEASED', sample));
  expect(await planSyncRun(deps, input)).toBeUndefined();
  expect(log).not.toHaveBeenCalled();
});

it('AC-DEP-jia5b B6 审计保留在租户失败时当场记，汇总仍只有一条错误', async () => {
  const db = testDb().db;
  const meta = { actorUserId: null, commandId: randomUUID() };
  const { id } = await createTenant(db, { code: randomUUID(), name: '合成租户' }, meta);
  const wrapper = Object.create(db) as Db;
  let n = 0;
  wrapper.transaction = async (work) => {
    if (++n === 3) throw fault; // 台账、目录之后的清理事务
    if (n === 4) check('audit.retention', id);
    return db.transaction(work);
  };
  const sweep = { fail: vi.fn(), complete: vi.fn(), incomplete: vi.fn() };
  const result = await runAuditRetention(
    wrapper,
    { ...meta, commandId: randomUUID() },
    { tenantId: id },
    { clock, sweep },
  );
  expect(result).toEqual({ ranAt: SC_NOW.toISOString(), runs: [], errors: [{ tenantId: id, code: '40001' }] });
  expect(sweep.fail.mock.calls).toEqual([[fault, id]]);
  expect(sweep.complete).not.toHaveBeenCalled();
  check('audit.retention', id);
});
