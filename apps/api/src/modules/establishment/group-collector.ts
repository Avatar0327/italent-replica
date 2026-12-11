/**
 * R2-T08 §5.8 组织调整执行组的编制收集器（E2 / E3）。组内编制写入（调整 / 结束 / 携带）都带 `deferConstraints`，
 * 逐条不校验层级约束，把写过的对象登记在这里；组内全部写完、提交之前由 `validateGroupCapacities` 一次性按末级状态
 * 校验。任何一条不满足整组回滚，信息沿用既有口径（兄弟部门含下级编制之和超过上级可分配编制）。
 */
import type { Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import { readCapacity } from './capacity-read.js';
import { validateCapacity, validateParentShare } from './constraints.js';
import type { EstablishmentContext } from './store.js';

export interface GroupWrite {
  readonly objectId: string;
  readonly orgId: string;
  readonly schemeId: string;
  readonly periodStart: string;
  /** 组内对该对象写过的最晚版本日期，末级校验按它读。 */
  readonly date: string;
}

export interface EstablishmentGroupCollector {
  register(write: GroupWrite): void;
  /** 本组是否写过这个对象（结束口据此判断“更晚的版本是组自己写的”）。 */
  has(objectId: string): boolean;
  /** 本组对该对象写过的最晚版本日期。 */
  latest(objectId: string): string | undefined;
  entries(): readonly GroupWrite[];
}

export function createGroupCollector(): EstablishmentGroupCollector {
  const writes = new Map<string, GroupWrite>();
  return {
    register(write) {
      const known = writes.get(write.objectId);
      writes.set(write.objectId, known && known.date > write.date ? { ...write, date: known.date } : write);
    },
    has: (objectId) => writes.has(objectId),
    latest: (objectId) => writes.get(objectId)?.date,
    entries: () => [...writes.values()],
  };
}

/**
 * 末级校验：每个登记对象仍有效的按四条约束完整校验；已结束的只校验它的上级（兄弟之和少了一项只会放宽，
 * 但上级本身可能因同组其他写入变化而不满足，仍须过一遍）。组内多个对象共享同一上级时重复校验是幂等的只读查询。
 */
export async function validateGroupCapacities(
  tx: Tx,
  ctx: EstablishmentContext,
  collector: EstablishmentGroupCollector,
): Promise<void> {
  for (const write of collector.entries()) {
    const record = await readCapacity(tx, ctx.tenantId, write.objectId, write.date, { includeEnded: true });
    try {
      if (!record.ended) await validateCapacity(tx, ctx, record);
      else await validateParentShare(tx, ctx, record);
    } catch (error) {
      // 组末校验失败带固定原因码，执行回执据此公布约束文案（文案是固定常量，不含行内数据）
      if (error instanceof AppError && error.code === 'VALIDATION_FAILED')
        throw new AppError(error.code, error.message, {
          ...(error.details as object),
          reason: GROUP_CONSTRAINT_FAILED,
        });
      throw error;
    }
  }
}

/** 组内编制末级校验失败的原因码（R2-T08 §5.8）。 */
export const GROUP_CONSTRAINT_FAILED = 'ESTABLISHMENT_GROUP_CONSTRAINT_FAILED';
