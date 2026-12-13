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

function positiveInt(raw: string | undefined, fallback: number) {
  const value = raw && /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) ? value : fallback;
}
const alertThreshold = () => positiveInt(process.env.JOB_FAILURE_ALERT_THRESHOLD, 3);
// 上报总期限（毫秒），覆盖连接池排队；lock_timeout 进事务后才生效，管不到排队这一段。
const reportDeadline = () => positiveInt(process.env.JOB_FAILURE_REPORT_TIMEOUT_MS, 5000);

// 调度器可能把整批业务结果放进异常。只取已登记的错误码，不读取异常消息或执行属性访问器。
function errorCode(error: unknown): string {
  const code = error && typeof error === 'object' && Object.getOwnPropertyDescriptor(error, 'code')?.value;
  return typeof code === 'string' && Object.hasOwn(ERROR_STATUS, code) ? code : 'INTERNAL_ERROR';
}

// 同一个主键上的冲突更新由数据库串行化。只用本次写入返回的次数，在独立事务提交后判断阈值。
// 总期限到点后写入被放弃：仍在排队的写入一进事务就退出，已开始的写入在提交前检查，抛错回滚，
// 所以返回 null 表示本次没有改动计数，迟到执行不会产生递增或复位。
async function updateCount(db: Db, job: string, tenantId: string | null, failed: boolean) {
  let abandoned = false;
  const live = () => {
    if (abandoned) throw new Error('上报已超时放弃');
  };
  const write = async (tx: Tx) => {
    live();
    await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
    const table = tenantId === null ? platformJobFailureCounts : jobFailureCounts;
    if (!failed) {
      const scope = tenantId === null ? undefined : eq(jobFailureCounts.tenantId, tenantId);
      await tx
        .update(table)
        .set({ count: 0 })
        .where(and(eq(table.job, job), scope, sql`${table.count} > 0`));
      live();
      return 0;
    }
    const set = { count: sql`${table.count} + 1` };
    const [row] =
      tenantId === null
        ? await tx
            .insert(platformJobFailureCounts)
            .values({ job, count: 1 })
            .onConflictDoUpdate({ target: platformJobFailureCounts.job, set })
            .returning()
        : await tx
            .insert(jobFailureCounts)
            .values({ job, tenantId, count: 1 })
            .onConflictDoUpdate({ target: [jobFailureCounts.tenantId, jobFailureCounts.job], set })
            .returning();
    live();
    return row!.count;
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
    return await Promise.race([run, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** 传根数据库句柄，在任务事务结束后上报。job 用固定任务名，只有未取得租户的平台扫描才传 null。 */
export function createJobFailureMonitor(db: Db) {
  const threshold = alertThreshold();
  return {
    async failure(job: string, tenantId: string | null, error: unknown) {
      const count = await updateCount(db, job, tenantId, true);
      const record = { event: 'job.failure', job, tenantId, code: errorCode(error), count };
      console.error(JSON.stringify({ level: 'error', ...record }));
      if (count === threshold) console.error(JSON.stringify({ level: 'alert', ...record }));
    },
    async success(job: string, tenantId: string | null) {
      if ((await updateCount(db, job, tenantId, false)) === null) {
        const record = { event: 'job.failure.reset_failed', job, tenantId, code: 'SERVICE_UNAVAILABLE', count: null };
        console.error(JSON.stringify({ level: 'error', ...record }));
      }
    },
  };
}
