import type { Db } from '@italent/db';
import { monitoredSlot, tagTenant, type JobMonitor } from './slot-monitor.js';

export interface SweepMonitor {
  fail(error: unknown, tenantId: string): void;
  incomplete(tenantId: string): void;
  complete(tenantId: string): void;
}

// DEC-1294④：只有遍历方知道哪些租户已完整跑完。禁用槽尾的全量清零，失败优先于同轮完成。
export function monitoredSweep(
  db: Db,
  monitor: JobMonitor,
  job: string,
  run: (sweep: SweepMonitor) => Promise<unknown>,
  // DEC-1462：用轮次开始毫秒挡住迟到的清零。新轮已登记失败时，旧轮迟到的失败也不再计数或写 job.failure。
  slot = Date.now(),
) {
  const incomplete = new Set<string>();
  // 清零不阻塞下一租户的业务。正常结束和中途抛错都要等已登记的写入收尾。
  let queue = Promise.resolve();
  function enqueueReset(id: string | null) {
    queue = queue.then(() => monitor.success(job, id, slot)).catch(() => undefined);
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
        complete(id) {
          if (!incomplete.has(id)) enqueueReset(id);
        },
      });
      enqueueReset(null);
      return 'partial';
    },
    slot,
  ).finally(() => queue);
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
  // 满批时只有整批无进展才会退出，不能用前一批的成功把计数清零。
  if (result.picked >= batch) sweep.incomplete(id);
  else if (processed) sweep.complete(id);
}
