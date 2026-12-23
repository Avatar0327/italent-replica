import type { Db } from '@italent/db';
import { runCommand, type Command, type CommandResult } from './commands.js';
import type { TenantContext } from './tenant-context.js';
import { createJobFailureMonitor } from './job-failure-alert.js';
import { tagTenant, type JobMonitor } from './modules/employment/slot-monitor.js';

export interface MonitorOptions {
  readonly monitor?: JobMonitor;
}

// 轮转、限额和退避任务不能用 monitoredSlot 的全目录清零。只收集实际完成的租户，
// 整轮结束后再上报，避免在业务事务内写计数，也避免同轮成功覆盖失败。
export class JobRound {
  private readonly completed = new Set<string>();
  private readonly failures = new Map<string | null, unknown>();
  current: string | null = null;
  slot = Date.now();
  skipped = false;

  constructor(private readonly reports?: Array<() => Promise<void>>) {}

  complete(id: string, handled: number) {
    if (handled > 0) this.completed.add(id);
  }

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
      const flush = async () => {
        for (const [id, error] of this.failures) await report(() => monitor.failure(job, id, error, this.slot));
        if (finished) {
          for (const id of this.completed)
            if (!this.failures.has(id)) await report(() => monitor.success(job, id, this.slot));
          await report(() => monitor.success(job, null, this.slot));
        }
      };
      if (this.reports) this.reports.push(flush);
      else await flush();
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

// 首次执行会返回 execute 的原对象，台账命中和失败后回查都会返回另一个对象。
export async function runJobCommand(round: JobRound | undefined, db: Db, ctx: TenantContext, command: Command) {
  let executed: CommandResult | undefined;
  const result = await runCommand(db, ctx, {
    ...command,
    execute: async (...args) => {
      executed = await command.execute(...args);
      return executed;
    },
  });
  if (result === executed) round?.complete(ctx.tenantId, 1);
  return result;
}

export function jobRunner(db: Db, options: MonitorOptions, job: string) {
  const monitor = options.monitor ?? createJobFailureMonitor(db);
  return <T>(work: (round: JobRound) => Promise<T>, reports?: Array<() => Promise<void>>) => {
    const round = new JobRound(reports);
    return round.run(monitor, job, () => work(round));
  };
}
