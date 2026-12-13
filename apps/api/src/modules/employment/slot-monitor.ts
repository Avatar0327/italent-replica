import type { Db } from '@italent/db';
import type { createJobFailureMonitor } from '../../job-failure-alert.js';

export type JobMonitor = ReturnType<typeof createJobFailureMonitor>;
/** 槽内上报失败：tenantId 缺省时取错误上的租户标记（tagTenant），都没有就算平台级。 */
export type TenantErrorSink = (error: unknown, tenantId?: string) => void;
/** 'partial'：槽提前退出（预算用完等），没处理到的租户不做成功清零。 */
export type SlotOutcome = void | 'partial';

export function tagTenant<T>(error: T, _tenantId: string): T {
  return error;
}

export const codedError = (code: string) => Object.assign(new Error(code), { code });

export async function monitoredSlot(
  _db: Db,
  _monitor: JobMonitor | undefined,
  _job: string,
  onError: (error: unknown) => void,
  body: (fail: TenantErrorSink) => Promise<SlotOutcome>,
): Promise<void> {
  await body((error) => onError(error));
}
