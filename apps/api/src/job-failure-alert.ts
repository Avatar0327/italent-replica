import {
  and,
  type Db,
  eq,
  jobFailureCounts,
  platformJobFailureCounts,
  sql,
  type Tx,
  withPlatform,
  withTenant,
} from '@italent/db';
import { ERROR_STATUS } from './errors.js';

function positiveInt(raw: string | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER) {
  const value = raw && /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value <= max ? value : fallback;
}
const alertThreshold = () => positiveInt(process.env.JOB_FAILURE_ALERT_THRESHOLD, 3);
// 上报总期限（毫秒），覆盖连接池排队；lock_timeout 进事务后才生效，管不到排队这一段。
// 上限 2^31-1 是 Node 定时器的上限，超过会被降为 1 毫秒，所以越界按非法值回退。
const reportDeadline = () => positiveInt(process.env.JOB_FAILURE_REPORT_TIMEOUT_MS, 5000, 2147483647);

// 调度器可能把整批业务结果放进异常。只取已登记的错误码，不读取异常消息或执行属性访问器。
function errorCode(error: unknown): string {
  const code = error && typeof error === 'object' && Object.getOwnPropertyDescriptor(error, 'code')?.value;
  return typeof code === 'string' && Object.hasOwn(ERROR_STATUS, code) ? code : 'INTERNAL_ERROR';
}

// 同一个主键上的冲突更新由数据库串行化。只用本次写入返回的次数，在独立事务提交后判断阈值。
// 带 slot 的失败在这一行上原子登记（DEC-1300）：只有 last_slot 为空或早于本槽的写入才计数并推进 last_slot，
// 同槽的其他实例、提交确认丢失后的回查、并发败者都落在 WHERE 之外，返回 0（未登记，不计数）。
// 总期限到点后写入被放弃：仍在排队的写入一进事务就退出，已开始的写入在提交前检查，抛错回滚，
// 所以排队中的写入不会递增或复位。唯一例外：写入已通过最后一次检查、只是提交确认晚于期限，此时计数已落库，
// 期限返回 null 后由 onLate 对这个迟到的成功结果补做一次阈值判断，不再写库、不重试。
async function updateCount(
  db: Db,
  job: string,
  tenantId: string | null,
  failed: boolean,
  onLate?: (count: number) => void,
  slot?: number,
) {
  let abandoned = false;
  const live = () => {
    if (abandoned) throw new Error('上报已超时放弃');
  };
  const write = async (tx: Tx) => {
    live();
    await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
    const table = tenantId === null ? platformJobFailureCounts : jobFailureCounts;
    if (!failed && slot === undefined) {
      const scope = tenantId === null ? undefined : eq(jobFailureCounts.tenantId, tenantId);
      await tx
        .update(table)
        .set({ count: 0 })
        .where(and(eq(table.job, job), scope, sql`${table.count} > 0`));
      live();
      return 0;
    }
    // 带槽号的成功也走同一条条件写入：行不存在就建一行（count 0），已有行则清零。
    // last_slot 记成功推进的槽、fail_slot 记已登记失败的槽（DEC-1306）：
    // 失败：本槽未登记过失败，且没有更新的槽成功推进过（同槽成功先到仍要登记）；
    // 成功：本槽没有成功过，也没有登记过本槽或更晚槽的失败（同槽成功不清零已登记的失败）。
    const [lastSlot, failSlot] = failed ? [null, slot ?? null] : [slot ?? null, null];
    // 同槽成功已先清零时（last_slot = 本槽），失败从清零前保存的计数接着加 1（DEC-1310，失败优先）
    const sameSlot = sql`${table.lastSlot} = ${slot}`;
    const base = sql`CASE WHEN ${sameSlot} THEN coalesce(${table.clearedCount}, 0) ELSE ${table.count} END`;
    const grown = slot === undefined ? sql`${table.count} + 1` : sql`${base} + 1`;
    const set = {
      count: failed ? grown : 0,
      ...(slot === undefined ? {} : failed ? { failSlot } : { lastSlot, clearedCount: sql`${table.count}` }),
    };
    const lastOk = failed ? sql`${table.lastSlot} <= ${slot}` : sql`${table.lastSlot} < ${slot}`;
    const setWhere =
      slot === undefined
        ? undefined
        : sql`(${table.lastSlot} IS NULL OR ${lastOk}) AND (${table.failSlot} IS NULL OR ${table.failSlot} < ${slot})`;
    const count = failed ? 1 : 0;
    const [row] =
      tenantId === null
        ? await tx
            .insert(platformJobFailureCounts)
            .values({ job, count, lastSlot, failSlot })
            .onConflictDoUpdate({ target: platformJobFailureCounts.job, set, setWhere })
            .returning()
        : await tx
            .insert(jobFailureCounts)
            .values({ job, tenantId, count, lastSlot, failSlot })
            .onConflictDoUpdate({ target: [jobFailureCounts.tenantId, jobFailureCounts.job], set, setWhere })
            .returning();
    live();
    return row?.count ?? 0; // 失败写入至少为 1，0 表示本槽已有人登记；成功写入的返回值不使用
  };
  const run = (async () => {
    try {
      return await (tenantId === null ? withPlatform(db, write) : withTenant(db, tenantId, write));
    } catch {
      // 写入结果未知，不盲重试、不记录驱动异常，不改变任务本身的结果。
      return null;
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => ((abandoned = true), resolve(null)), reportDeadline());
  });
  try {
    const result = await Promise.race([run, deadline]);
    // 迟到回调没有调用方可接住异常（日志输出自身故障时），吞掉以免产生未处理 rejection；不重试、不写库。
    if (abandoned) void run.then((late) => late !== null && onLate?.(late)).catch(() => undefined);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/** 传根数据库句柄，在任务事务结束后上报。job 用固定任务名，只有未取得租户的平台扫描才传 null。 */
export function createJobFailureMonitor(db: Db) {
  const threshold = alertThreshold();
  return {
    /** slot：时间槽编号；同一（任务、租户、槽）只登记一次，重复上报直接返回，不计数也不写日志。 */
    async failure(job: string, tenantId: string | null, error: unknown, slot?: number) {
      const code = errorCode(error);
      const logRecord = (count: number | null) => ({ event: 'job.failure', job, tenantId, code, count });
      const alert = (count: number | null) => {
        if (count === threshold) console.error(JSON.stringify({ level: 'alert', ...logRecord(count) }));
      };
      const count = await updateCount(db, job, tenantId, true, alert, slot);
      if (count === 0) return;
      console.error(JSON.stringify({ level: 'error', ...logRecord(count) }));
      alert(count);
    },
    /** slot：带上后同时推进 last_slot，较早槽迟到的失败不再计数；不带时只清零。 */
    async success(job: string, tenantId: string | null, slot?: number) {
      if ((await updateCount(db, job, tenantId, false, undefined, slot)) === null) {
        const record = { event: 'job.failure.reset_failed', job, tenantId, code: 'SERVICE_UNAVAILABLE', count: null };
        console.error(JSON.stringify({ level: 'error', ...record }));
      }
    },
  };
}
