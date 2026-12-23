import type { Db } from '@italent/db';
import { monitoredSlot, tagTenant, type JobMonitor } from './slot-monitor.js';

export interface SweepMonitor {
  fail(error: unknown, tenantId: string): void;
  incomplete(tenantId: string): void;
  complete(tenantId: string): Promise<void>;
}

// DEC-1294④：只有遍历方知道哪些租户已完整跑完。禁用槽尾的全量清零，失败优先于同轮完成。
export function monitoredSweep(
  db: Db,
  monitor: JobMonitor,
  job: string,
  run: (sweep: SweepMonitor) => Promise<unknown>,
  slot?: number,
) {
  const incomplete = new Set<string>();
  async function reset(id: string | null) {
    try {
      await monitor.success(job, id, slot);
    } catch {
      // 上报故障不改变任务结果，也不重试。
    }
  }
  return monitoredSlot(
    db,
    monitor,
    job,
    () => {},
    async (record) => {
      await run({
        fail(error, id) {
          incomplete.add(id);
          record(error, id);
        },
        incomplete(id) {
          incomplete.add(id);
        },
        async complete(id) {
          if (!incomplete.has(id)) await reset(id);
        },
      });
      await reset(null);
      return 'partial';
    },
    slot,
  );
}

interface BatchResult {
  picked: number;
  done: number;
  skipped: number;
  failed: number;
}

// 退避队列按整个租户的所有批次结算，空轮、被别的实例抢走和仍 pending 都不算成功。
export async function drainQueue(
  sweep: SweepMonitor,
  id: string,
  batch: number,
  run: (fail: (error: unknown) => void) => Promise<BatchResult>,
) {
  let processed = 0;
  let result: BatchResult;
  try {
    do {
      result = await run((error) => sweep.fail(error, id));
      processed += result.done + result.skipped;
    } while (result.picked >= batch && result.done + result.skipped + result.failed > 0);
  } catch (error) {
    throw tagTenant(error, id);
  }
  if (processed) await sweep.complete(id);
}
