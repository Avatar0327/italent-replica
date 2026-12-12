import { ERROR_STATUS } from './errors.js';

function alertThreshold(raw = process.env.JOB_FAILURE_ALERT_THRESHOLD) {
  const value = raw && /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) ? value : 3;
}

// 调度器可能把整批业务结果放进异常。只取已登记的错误码，不读取异常消息或执行属性访问器。
function errorCode(error: unknown): string {
  const code = error && typeof error === 'object' && Object.getOwnPropertyDescriptor(error, 'code')?.value;
  return typeof code === 'string' && Object.hasOwn(ERROR_STATUS, code) ? code : 'INTERNAL_ERROR';
}

/** 每次任务运行按租户上报一次结果。job 用固定任务名，只有尚未定位到租户的平台扫描才传 null。 */
export function createJobFailureMonitor() {
  const threshold = alertThreshold();
  const counts = new Map<string, number>();
  return {
    failure(job: string, tenantId: string | null, error: unknown) {
      const key = JSON.stringify([job, tenantId]);
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      const record = { event: 'job.failure', job, tenantId, code: errorCode(error), count };
      console.error(JSON.stringify({ level: 'error', ...record }));
      if (count === threshold) console.error(JSON.stringify({ level: 'alert', ...record }));
    },
    success(job: string, tenantId: string | null) {
      counts.delete(JSON.stringify([job, tenantId]));
    },
  };
}

/** 同一进程的调度器共用，不能在每个调度周期重新创建。 */
export const jobFailures = createJobFailureMonitor();
