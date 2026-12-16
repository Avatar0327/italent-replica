import type { Db } from '@italent/db';
import type { createJobFailureMonitor } from '../../job-failure-alert.js';
import { activeTenants } from './active-tenants.js';

export type JobMonitor = ReturnType<typeof createJobFailureMonitor>;
/** 槽内上报失败：tenantId 缺省时取错误上的租户标记（tagTenant），都没有就算平台级。 */
export type TenantErrorSink = (error: unknown, tenantId?: string) => void;
/** 'partial'：槽提前退出（预算用完等），没处理到的租户不做成功清零。 */
export type SlotOutcome = void | 'partial';

// 用 WeakMap 标记，不改异常类型，也不改运维入口的返回结构（DEC-1294②）。
const owners = new WeakMap<object, string>();

export function tagTenant<T>(error: T, tenantId: string): T {
  if (typeof error === 'object' && error !== null) owners.set(error, tenantId);
  return error;
}

/** 只带错误码的错误：把 run.errors 里的 code 交给监控，业务值不进错误消息。 */
export const codedError = (code: string) => Object.assign(new Error(code), { code });

/**
 * 一个定时任务的一个时间槽（5a-3b / 5a-3c 复用）：
 * - body 内用 fail(error, tenantId?) 上报；原 onError 每次照常回调，监控每租户每槽只计一次，平台级只计一次；
 * - body 正常结束后，对没出错的启用租户统一 success（失败计数清零）；有平台级失败、body 返回 'partial' 或
 *   body 抛错（后面的租户没跑）时不清零；
 * - body 抛出的错误记到它的租户标记上（没有标记按平台级）后原样抛出，由调用方原有的 catch 处理，不再回调 onError。
 * - slot：时间槽编号；带上后同一（任务、租户、槽）的失败跨实例只登记一次（定时生效的台账重放、回查、续页异常都走
 *   这一个登记点，DEC-1300）；不带时每次都计（各实例本来就各跑各的任务）。
 * monitor 缺省时只回调 onError，行为同改造前。
 */
export async function monitoredSlot(
  db: Db,
  monitor: JobMonitor | undefined,
  job: string,
  onError: (error: unknown) => void,
  body: (fail: TenantErrorSink) => Promise<SlotOutcome>,
  slot?: number,
): Promise<void> {
  if (!monitor) return void (await body((error) => onError(error)));
  const failed = new Set<string>();
  let platformFailed = false;
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = (work: () => Promise<void>) => void (queue = queue.then(work).catch(() => undefined));
  const record = (error: unknown, tenantId?: string) => {
    const id = tenantId ?? (typeof error === 'object' && error !== null ? owners.get(error) : undefined);
    if (id === undefined ? platformFailed : failed.has(id)) return;
    if (id === undefined) platformFailed = true;
    else failed.add(id);
    enqueue(() => monitor.failure(job, id ?? null, error, slot));
  };
  const sink: TenantErrorSink = (error, tenantId) => {
    onError(error);
    record(error, tenantId);
  };
  let outcome: SlotOutcome;
  try {
    outcome = await body(sink);
  } catch (error) {
    record(error);
    await queue;
    throw error;
  }
  if (!platformFailed && outcome !== 'partial') {
    try {
      for await (const tenant of activeTenants(db, null))
        if (!failed.has(tenant.id)) enqueue(() => monitor.success(job, tenant.id, slot));
      enqueue(() => monitor.success(job, null, slot)); // 平台扫描本槽正常，复位平台级计数
    } catch (error) {
      onError(error);
      record(error);
    }
  }
  await queue;
}
