import { randomUUID } from 'node:crypto';
import { type Db, recordPlatformEntryFailure } from '@italent/db';
import { afterEach, expect, it, vi } from 'vitest';
import { recordCommandFailure } from '../../apps/api/src/audit/failures.js';
import { withFailedImportLog } from '../../apps/api/src/audit/record.js';
import { startAuditRetentionScheduler } from '../../apps/api/src/audit/retention.js';
import { startAttachmentCleanupScheduler } from '../../apps/api/src/modules/attachments/cleanup-scheduler.js';
import { startContractScheduler } from '../../apps/api/src/modules/contracts/scheduler.js';
import { startEmploymentActivationScheduler } from '../../apps/api/src/modules/employment/activation-scheduler.js';
import { startESignScheduler } from '../../apps/api/src/modules/esign/scheduler.js';
import { startReviewGroupExitScheduler } from '../../apps/api/src/modules/evaluation/review-group-exit-worker.js';
import { startSequenceSyncScheduler } from '../../apps/api/src/modules/job/sequence-worker.js';
import { startOfferSyncScheduler } from '../../apps/api/src/modules/offer/sync-scheduler.js';
import { startOrderCodeScheduler } from '../../apps/api/src/modules/personnel/order-code-scheduler.js';
import { startQualificationSyncScheduler } from '../../apps/api/src/modules/qualification/sync-worker.js';
import { startSuccessionScheduler } from '../../apps/api/src/modules/succession/scheduler.js';
import { startCredentialMaintenanceScheduler } from '../../apps/api/src/modules/survey360/credential-maintenance.js';

afterEach(() => vi.restoreAllMocks());

// 模拟 Drizzle 外层携带 SQL、绑定值，内层驱动异常携带截断样本和 SQLSTATE。
const sample = randomUUID();
const failure = Object.assign(new Error(`Failed query: select $1, params: ${sample}`), {
  query: 'select $1',
  params: [sample],
  cause: Object.assign(new Error(sample.slice(0, 8)), { code: '42501' }),
});
const broken = (error: unknown) => ({ transaction: vi.fn().mockRejectedValue(error) }) as unknown as Db;

// 定时生效调度器在 broken 库下的失败告警行：任务、租户为空（平台扫描未取得租户）、固定错误码、计数未知
const expectedFailureLine = {
  level: 'error',
  event: 'job.failure',
  job: 'employment.activation',
  tenantId: null,
  code: 'INTERNAL_ERROR',
  count: null,
};
function isExpectedFailureLine(args: unknown[]): boolean {
  if (args.length !== 1 || typeof args[0] !== 'string') return false;
  try {
    return JSON.stringify(JSON.parse(args[0])) === JSON.stringify(expectedFailureLine);
  } catch {
    return false;
  }
}

it('AC-AUD-F653：失败告警行放行只认单参数且字段与取值完全匹配', () => {
  const line = JSON.stringify(expectedFailureLine);
  expect(isExpectedFailureLine([line])).toBe(true);
  expect(isExpectedFailureLine([JSON.stringify({ ...expectedFailureLine, sql: sample })])).toBe(false);
  expect(isExpectedFailureLine([JSON.stringify({ ...expectedFailureLine, job: 'employment.exit-account' })])).toBe(
    false,
  );
  expect(isExpectedFailureLine([line, new Error(sample)])).toBe(false);
  expect(isExpectedFailureLine([line, sample])).toBe(false);
  expect(isExpectedFailureLine([sample])).toBe(false);
  // 原始字符串必须与 JSON.stringify(预期行) 逐字相同：重复字段、多行格式化 JSON 都不能靠解析后相等混过去
  const duplicated = line.replace('{"level":"error",', `{"level":"${sample}","level":"error",`);
  expect(isExpectedFailureLine([duplicated])).toBe(false);
  expect(isExpectedFailureLine([JSON.stringify(expectedFailureLine, null, 2)])).toBe(false);
});

it('AC-AUD-F653：定时生效调度器只放行一条结构化行，连续两条合法行的第二条按普通日志校验而被拒', () => {
  const line = JSON.stringify(expectedFailureLine);
  expect(onlyControlledLogs([[line]], true)).toBe(true);
  expect(onlyControlledLogs([[line], ['42501']], true)).toBe(true);
  expect(onlyControlledLogs([[line], [line]], true)).toBe(false);
  expect(onlyControlledLogs([[line]], false)).toBe(false);
  expect(onlyControlledLogs([['42501']], true)).toBe(false); // 定时生效调度器必须恰好有一条
});

// 放行（定时生效调度器恰好一条结构化行）之后，其余调用必须逐条等于 ['42501']
function onlyControlledLogs(calls: unknown[][], activation: boolean): boolean {
  const index = activation ? calls.findIndex(isExpectedFailureLine) : -1;
  if (activation && index < 0) return false;
  return calls.filter((_, i) => i !== index).every((args) => args.length === 1 && args[0] === '42501');
}

const schedulers = [
  startAuditRetentionScheduler,
  startAttachmentCleanupScheduler,
  startContractScheduler,
  startEmploymentActivationScheduler,
  startESignScheduler,
  startReviewGroupExitScheduler,
  startSequenceSyncScheduler,
  startOfferSyncScheduler,
  startOrderCodeScheduler,
  startQualificationSyncScheduler,
  startSuccessionScheduler,
  startCredentialMaintenanceScheduler,
];

it.each(schedulers.map((start) => ({ start, name: start.name })))(
  'AC-AUD-F653：$name 默认日志只打印 SQLSTATE',
  async ({ start }) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await start(broken(failure)).stop();
    expect(log.mock.calls.length).toBeGreaterThan(0);
    // 只有定时生效调度器（DEC-1259 失败告警）允许恰好一条结构化 job.failure：单参数、原始字符串逐字匹配；
    // 其余调度器和其余日志一律只许 ['42501']
    expect(onlyControlledLogs(log.mock.calls, start === startEmploymentActivationScheduler)).toBe(true);
  },
);

it('AC-AUD-F653：失败导入的审计不可写时仅记错误码，保留原业务异常', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const task = {
    tenantId: randomUUID(),
    userId: randomUUID(),
    commandId: sample,
    objectType: 'employee',
    total: 1,
    anchors: [{ employeeId: sample }],
  };
  const original = new Error('合成导入失败');
  await expect(withFailedImportLog(broken(failure), task, () => Promise.reject(original))).rejects.toBe(original);
  expect(log.mock.calls).toEqual([['42501']]);
});

it('AC-AUD-F653：未识别的 code 和 message 不得回显，保留受控连接错误码', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  for (const code of [sample, 'X1234', 'ECONNRESET'])
    await startContractScheduler(broken(Object.assign(new Error(sample), { code }))).stop();
  expect(log.mock.calls).toEqual([['INTERNAL_ERROR'], ['INTERNAL_ERROR'], ['ECONNRESET']]);
});

it('AC-AUD-F704：租户与平台失败审计也不可写时，默认通道保留分类和错误码，不展开命令和原因', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const db = broken(failure);
  const ctx = { tenantId: randomUUID(), userId: randomUUID() };
  const cause = { outcome: 'business_failed', errorCode: '23505', reason: sample.slice(0, 8) } as const;
  await recordCommandFailure(db, ctx, sample, cause);
  const meta = { actorUserId: ctx.userId, commandId: sample };
  await recordPlatformEntryFailure(db, meta, 'synthetic', ctx.tenantId, { failure: cause });
  const codes = { outcome: cause.outcome, errorCode: cause.errorCode, storageError: '42501' };
  const unknown = broken({ cause: { code: 'X1234' } });
  const unregistered = { ...cause, errorCode: 'Y5678' };
  await recordCommandFailure(unknown, ctx, sample, unregistered);
  await recordPlatformEntryFailure(unknown, meta, 'synthetic', ctx.tenantId, { failure: unregistered });
  const fallback = { outcome: cause.outcome, errorCode: 'INTERNAL_ERROR', storageError: 'UNKNOWN' };
  expect(log.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
    { type: 'audit.command_failure.fallback', ...codes },
    { type: 'audit.platform_command_failure.fallback', ...codes },
    { type: 'audit.command_failure.fallback', ...fallback },
    { type: 'audit.platform_command_failure.fallback', ...fallback },
  ]);
});
