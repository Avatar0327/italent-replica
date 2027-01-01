/**
 * 调动明细的职责转交、变更合同内容（F-804，DEC-1630、DEC-1631）：本人保存这一行时、整单校验时各判一次，
 * 判断函数与直接调动、生效执行同一份。按当前操作人的身份判，但不带数据范围：操作人的范围由保存、提交的授权链先判；
 * 整单的读者看不见某个下属不算内容不合规。整单里职责转交只给固定提示（DEC-1634），读者看不到的字段和合同由 envelope.ts 换成通用提示。
 */
import { isDeepStrictEqual } from 'node:util';
import type { Tx } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { AppError } from '../../errors.js';
import type { EmploymentContext } from '../employment/types.js';
import { validateContractChange } from '../transfer/linkage/contract.js';
import { CONTRACT_REASON, DUTY_INVALID, DUTY_REASON } from '../transfer/linkage/reasons.js';
import { validateDutyTransfer } from '../transfer/linkage/validation.js';
import { hiddenIssue, linkageFields } from './envelope.js';
import type { ItemIssue } from './item-check.js';
import type { ItemWorld } from './item-tree.js';
import type { WriteContext } from './service.js';
import { sameDayEntryIds, type TransferItem } from './transfer-items-store.js';

type Part = keyof typeof linkageFields;
/** 与 validateLinkage 同一先后。 */
const PARTS: readonly Part[] = ['contract', 'dutyTransfer'];
const CONTENT_REASONS = new Set<unknown>([
  CONTRACT_REASON.notValid,
  CONTRACT_REASON.inFlight,
  ...Object.values(DUTY_REASON),
]);

type At = Pick<WriteContext, 'tenantId' | 'userId' | 'timezone' | 'now'>;

/** 判定日（DEC-1630）：普通行按租户当日，同日就地改的行按生效日；合同按当时数据判，不分日期。 */
async function contentCheck(tx: Tx, at: At, effectiveDate: string, rows: readonly TransferItem[]) {
  const { tenantId, userId, timezone, now } = at;
  const ctx: EmploymentContext = { tenantId, userId, timezone, now, commandId: '', expectedRevision: 0 };
  const duties = rows.filter((row) => row.linkage?.dutyTransfer).map((row) => row.id);
  const sameDay = await sameDayEntryIds(tx, tenantId, duties, effectiveDate);
  const today = tenantLocalDate(now, timezone);
  return async (row: TransferItem, part: Part) => {
    const { contract, dutyTransfer } = row.linkage!;
    if (part === 'contract') return validateContractChange(tx, ctx, row.employeeId, contract!);
    return validateDutyTransfer(tx, ctx, row.employeeId, { dutyTransfer }, sameDay.has(row.id) ? effectiveDate : today);
  };
}

const reasonOf = (error: AppError) => (error.details as { reason?: string } | undefined)?.reason;

/** 落库形态比较：jsonb 回读会重排键、丢掉 undefined。 */
const stored = (value: unknown) => JSON.parse(JSON.stringify(value ?? null)) as unknown;

/**
 * 只在本人首次保存或改这一行、授权全部通过并写入后调用（同日判断按库里的行；抛错整笔回滚）。
 * 只判有变化且非空的项；逐行重判、生成行、重放不经过这里。
 */
export async function assertTransferContent(
  tx: Tx,
  at: At,
  effectiveDate: string,
  before: TransferItem | null,
  after: TransferItem,
) {
  const changed = PARTS.filter(
    (part) => after.linkage?.[part] && !isDeepStrictEqual(stored(before?.linkage?.[part]), stored(after.linkage[part])),
  );
  if (!changed.length) return;
  const check = await contentCheck(tx, at, effectiveDate, [after]);
  for (const part of changed) {
    try {
      await check(after, part);
    } catch (error) {
      if (!(error instanceof AppError) || !CONTENT_REASONS.has(reasonOf(error))) throw error;
      const shown = new AppError(error.code, error.message, { reason: reasonOf(error), field: linkageFields[part] });
      // 所在行只给出口判读者看不看得到目标合同，不进 details
      throw part === 'contract' ? Object.assign(shown, { contractRow: after }) : shown;
    }
  }
}

/** 整单校验：逐行判，两项各报各的；只收内容不合规的那几种，其余错误照抛。 */
export async function transferContentIssues(
  tx: Tx,
  { tenantId, operator, view }: ItemWorld,
  now: Date,
  rows: readonly TransferItem[],
): Promise<ItemIssue[]> {
  const linked = rows.filter((row) => PARTS.some((part) => row.linkage?.[part]));
  if (!linked.length) return [];
  if (!operator) throw new Error('整单校验缺少操作人和租户时区');
  const check = await contentCheck(tx, { ...operator, tenantId, now }, view.effectiveDate, linked);
  const issues: ItemIssue[] = [];
  for (const row of linked) {
    const base = { section: 'transfer', itemId: row.id, seq: row.seq } as const;
    for (const part of PARTS.filter((key) => row.linkage?.[key])) {
      try {
        await check(row, part);
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        const reason = reasonOf(error);
        if (reason && CONTENT_REASONS.has(reason))
          issues.push({
            ...base,
            ...(part === 'dutyTransfer' ? DUTY_INVALID : { reason, message: error.message }),
            field: linkageFields[part],
          });
        // 合同已删除：归到该行、谁看都是通用提示（DEC-1631②）
        else if (part === 'contract' && error.code === 'NOT_FOUND') issues.push(hiddenIssue(base));
        else throw error;
      }
    }
  }
  return issues;
}
