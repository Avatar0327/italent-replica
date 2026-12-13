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
    // 失败告警（DEC-1259）另写一行结构化 job.failure，只含任务、租户、错误码、计数；这里核对它不带样本值
    const alerts = log.mock.calls.filter(([line]) => String(line).includes('"event":"job.failure"'));
    for (const args of alerts) expect(JSON.stringify(args)).not.toContain(sample.slice(0, 8));
    for (const args of log.mock.calls.filter((call) => !alerts.includes(call))) expect(args).toEqual(['42501']);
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
