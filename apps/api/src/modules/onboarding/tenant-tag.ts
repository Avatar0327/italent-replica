import { tagTenant } from '../employment/slot-monitor.js';

/** 候选翻页等没有自己 try/catch 的失败：标上租户后原样抛出，由定时槽的监控按租户上报（DEC-1294②）。 */
export const rethrowTagged =
  (tenantId: string) =>
  (error: unknown): never => {
    throw tagTenant(error, tenantId);
  };
