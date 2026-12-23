import type { Db } from '@italent/db';
import { createJobFailureMonitor } from './job-failure-alert.js';
import { tagTenant, type JobMonitor } from './modules/employment/slot-monitor.js';

export interface MonitorOptions {
  readonly monitor?: JobMonitor;
}

// 轮转、限额和退避任务不能用 monitoredSlot 的全目录清零。只收集实际完成的租户，
// 整轮结束后再上报，避免在业务事务内写计数，也避免同轮成功覆盖失败。
export class JobRound {
  readonly completed = new Set<string>();
  private readonly failures = new Map<string | null, unknown>();
  current: string | null = null;
  slot?: number;
  skipped = false;

  fail(id: string, error: unknown) {
    if (!this.failures.has(id)) this.failures.set(id, tagTenant(error, id));
  }

  async run<T>(monitor: JobMonitor, job: string, work: () => Promise<T>) {
    let finished = false;
    try {
      const result = await work();
      finished = !this.skipped;
      return result;
    } catch (error) {
      if (this.current === null) this.failures.set(null, error);
      else this.fail(this.current, error);
      throw error;
    } finally {
      for (const [id, error] of this.failures) await report(() => monitor.failure(job, id, error, this.slot));
      if (finished) {
        for (const id of this.completed)
          if (!this.failures.has(id)) await report(() => monitor.success(job, id, this.slot));
        await report(() => monitor.success(job, null, this.slot));
      }
    }
  }
}

async function report(write: () => Promise<void>) {
  try {
    await write();
  } catch {
    // 上报故障不改变业务结果，不重试。
  }
}

export function jobRunner(db: Db, options: MonitorOptions, job: string) {
  const monitor = options.monitor ?? createJobFailureMonitor(db);
  return <T>(work: (round: JobRound) => Promise<T>) => {
    const round = new JobRound();
    return round.run(monitor, job, () => work(round));
  };
}
