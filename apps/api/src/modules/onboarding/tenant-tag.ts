import { codedError, tagTenant } from '../employment/slot-monitor.js';

/** 候选翻页等没有自己 try/catch 的失败：标上租户后原样抛出，由定时槽的监控按租户上报（DEC-1294②）。 */
export const rethrowTagged =
  (tenantId: string) =>
  (error: unknown): never => {
    throw tagTenant(error, tenantId);
  };

const results = new WeakSet<object>();
/**
 * 业务事务已提交、但作业有明确失败结果（采集保存点失败、发起回执 failed）：只向监控登记（DEC-1294②），
 * 不走调度器原来的 onError，所以原回调契约和运维入口的返回结构都不变。
 */
export const resultFailure = (code: string, tenantId: string) => {
  const error = tagTenant(codedError(code), tenantId);
  results.add(error);
  return error;
};
export const isResultFailure = (error: unknown) => typeof error === 'object' && error !== null && results.has(error);
