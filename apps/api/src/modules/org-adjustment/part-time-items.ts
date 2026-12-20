/** BE-11e2-1b 骨架（先红提交用）：只有导出签名，规则在实现提交里补齐。 */
import { randomUUID } from 'node:crypto';
import { sql, type orgAdjustmentPartTimeItems, type Tx } from '@italent/db';
import { z } from 'zod';
import { rowsOf } from '../employment/record-store.js';

const uuid = z.uuid().transform((value) => value.toLowerCase());
const refs = {
  departmentId: uuid.optional(),
  departmentItemId: uuid.optional(),
  positionId: uuid.nullable().optional(),
  positionItemId: uuid.nullable().optional(),
  endDate: z.iso.date().nullable().optional(),
};
export const partTimeAdd = z.strictObject({
  ...refs,
  operation: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  employeeId: uuid,
  partTimeRecordId: uuid.optional(),
});
export const partTimePatch = z.strictObject(refs).refine((input) => Object.keys(input).length > 0);
export type PartTimeItem = typeof orgAdjustmentPartTimeItems.$inferSelect;
export type PartTimeAdd = z.infer<typeof partTimeAdd>;
export type PartTimePatch = z.infer<typeof partTimePatch>;
export interface PartTimeBaseline {
  readonly revision: number;
  readonly startDate: string;
}

export function partTimePatchOf(
  row: PartTimeItem,
  patch: PartTimePatch,
  _effectiveDate: string,
  _base: PartTimeBaseline | null,
): PartTimeItem {
  return { ...row, ...patch } as PartTimeItem;
}

export function newPartTimeItem(
  tenantId: string,
  adjustment: { readonly id: string; readonly effectiveDate: string },
  rows: readonly Pick<PartTimeItem, 'seq'>[],
  input: PartTimeAdd,
  base: PartTimeBaseline | null,
): PartTimeItem {
  const row = {
    id: randomUUID(),
    tenantId,
    adjustmentId: adjustment.id,
    seq: (rows.at(-1)?.seq ?? 0) + 1,
    employeeId: input.employeeId,
    operation: input.operation,
    partTimeRecordId: input.partTimeRecordId ?? null,
    baseRecordRevision: base?.revision ?? null,
    endDate: null,
  } as PartTimeItem;
  return partTimePatchOf(row, input, adjustment.effectiveDate, base);
}

export async function partTimeBaseline(
  tx: Tx,
  tenantId: string,
  _employeeId: string,
  recordId: string,
  _effectiveDate: string,
): Promise<PartTimeBaseline> {
  const [row] = rowsOf<PartTimeBaseline>(
    await tx.execute(sql`SELECT b.revision, r.start_date::text AS "startDate" FROM employment_records r
      JOIN employment_business_objects b ON b.tenant_id=r.tenant_id AND b.id=r.id
      WHERE r.tenant_id=${tenantId} AND r.id=${recordId}::uuid`),
  );
  return row ?? { revision: 0, startDate: '' };
}

export async function partTimeBaselineIssues(
  _tx: Tx,
  _tenantId: string,
  _effectiveDate: string,
  _rows: readonly PartTimeItem[],
): Promise<{ section: 'partTime'; itemId: string; reason: string; message: string }[]> {
  return [];
}
