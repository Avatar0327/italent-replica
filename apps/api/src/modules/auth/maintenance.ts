import { type Db, sql, withPlatform } from '@italent/db';
import { errorLogCode, logErrorCode } from '../../errors.js';
import { createJobFailureMonitor } from '../../job-failure-alert.js';

/** B-01 §3.9 平台任务 auth-maintenance（S1）：到期锁与预留回收、会话、限频窗口、安全事件四步清理。 */
export const AUTH_MAINTENANCE_JOB = 'auth-maintenance';
// reclaim 必须在 throttles 之前：到期锁先写解锁事件、清空 locked_until，同一轮的 throttles 才能删掉它们。
const STEPS = ['reclaim', 'sessions', 'throttles', 'events'] as const;
export type AuthMaintenanceStep = (typeof STEPS)[number];
export type AuthMaintenanceReport = Record<AuthMaintenanceStep, number> & { failed: AuthMaintenanceStep[] };
type Monitor = Pick<ReturnType<typeof createJobFailureMonitor>, 'failure' | 'success'>;

export interface AuthMaintenanceOptions {
  readonly clock?: () => Date;
  readonly batchSize?: number;
  readonly maxBatches?: number;
  readonly monitor?: Monitor;
}

/**
 * 一批一个短事务；本批不足 batchSize 或达到 maxBatches 即停。函数只认固定步骤名（迁移 auth_purge_expired）。
 * 每批提交后立即计入报告：后续批次失败时，已提交批次的删除数不丢（审查 P2-1）。
 */
async function runStep(
  db: Db,
  step: AuthMaintenanceStep,
  now: Date,
  batchSize: number,
  maxBatches: number,
  report: AuthMaintenanceReport,
) {
  for (let batch = 0; batch < maxBatches; batch++) {
    const rows = await withPlatform(db, (tx) =>
      tx.execute(sql`SELECT auth_purge_expired(${step}, ${batchSize}::int, ${now.toISOString()}::timestamptz) AS n`),
    );
    const n = Number((Array.isArray(rows) ? rows : (rows as { rows: { n: unknown }[] }).rows)[0]?.n ?? 0);
    report[step] += n;
    if (n < batchSize) return;
  }
}

/** 可独立执行（S1-14）：各步骤互不影响；任一步失败计入共用失败计数，全部成功则复位（DEC-052）。 */
export async function runAuthMaintenance(db: Db, options: AuthMaintenanceOptions = {}): Promise<AuthMaintenanceReport> {
  const { batchSize = 500, maxBatches = 20 } = options;
  const monitor = options.monitor ?? createJobFailureMonitor(db);
  const now = (options.clock ?? (() => new Date()))();
  const report: AuthMaintenanceReport = { reclaim: 0, sessions: 0, throttles: 0, events: 0, failed: [] };
  let firstError: unknown;
  for (const step of STEPS) {
    try {
      await runStep(db, step, now, batchSize, maxBatches, report);
    } catch (error) {
      report.failed.push(step);
      firstError ??= error;
      // 只记步骤和已登记的错误码 / SQLSTATE，不记异常原文
      console.error(JSON.stringify({ event: 'auth-maintenance.step_failed', step, code: errorLogCode(error) }));
    }
  }
  if (report.failed.length > 0) await monitor.failure(AUTH_MAINTENANCE_JOB, null, firstError);
  else await monitor.success(AUTH_MAINTENANCE_JOB, null);
  return report;
}

/** 进程内调度：启动即跑一轮，之后每个间隔一轮；上一轮未结束时不叠加，stop() 等本轮跑完。 */
export function startAuthMaintenanceScheduler(
  db: Db,
  options: { readonly intervalMs?: number; readonly clock?: () => Date; readonly onError?: (e: unknown) => void } = {},
) {
  const intervalMs = options.intervalMs ?? 900_000;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000)
    throw new RangeError('认证清理间隔须为不小于 1000 的毫秒数');
  const onError = options.onError ?? logErrorCode;
  let running: Promise<void> | null = null;
  const tick = () => {
    if (running) return;
    running = runAuthMaintenance(db, options.clock ? { clock: options.clock } : {})
      .then(() => undefined)
      .catch(onError)
      .finally(() => {
        running = null;
      });
  };
  const timer = setInterval(tick, intervalMs);
  tick();
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
