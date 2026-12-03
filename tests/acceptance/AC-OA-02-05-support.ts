/** BE-11c2-a 换负责人生成调动行的共用夹具：上级组织 top（负责人 boss）下的 unit（负责人 oldHead）与两名直属下级。 */
import { type Db, sql } from '@italent/db';
import { TRANSFER_TYPES } from '@italent/domain';
import { expect } from 'vitest';
import { transferWorld, type TransferWorld } from './AC-OA-11cb-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { uniqueSuffix } from './support/unique.js';

export const PRESET_FORM = TRANSFER_TYPES.find((type) => type.code === 'in_department')!.formId;
export const GATE_REASON = 'ORG_ADJUSTMENT_HEAD_LINKAGE_NOT_AVAILABLE';

export interface GeneratedRow {
  employee_id: string;
  seq: number;
  generated_by_item_id: string | null;
  generated_reason: string | null;
  direct_manager_id: string | null;
  dotted_manager_id: string | null;
  dotted_manager_specified: boolean;
  transfer_type_code: string;
  form_id: string;
  reason_code: string | null;
  department_id: string | null;
}

/** 读后端真实落库的行（含生成行专属列）；transferRows 夹具不含这些列。 */
export async function storedRows(w: TransferWorld, id: string): Promise<GeneratedRow[]> {
  return w.inTenant(async (tx) =>
    resultRows<GeneratedRow>(
      await tx.execute(sql`SELECT employee_id, seq, generated_by_item_id, generated_reason, direct_manager_id,
          dotted_manager_id, dotted_manager_specified, transfer_type_code, form_id, reason_code, department_id
        FROM org_adjustment_transfer_items WHERE adjustment_id = ${id} ORDER BY seq`),
    ),
  );
}

/** 上级组织 top（负责人 boss）下的 unit（负责人 oldHead），两名直属下级与候选新负责人都在 unit。 */
export async function setup(
  db: Db,
  label: string,
  options: Parameters<typeof transferWorld>[2] & { outsideSubordinates?: 0 | 1 | 2 } = {},
) {
  const w = await transferWorld(db, label, options);
  const boss = await w.staff(w.a);
  const oldHead = await w.staff(w.a);
  const orgUnder = async (parentId: string, personInChargeId: string) => {
    const res = await w.call('POST', '/api/tenant/org/organizations', {
      ifMatch: 0,
      body: {
        name: `ZZ_负责人组织${uniqueSuffix()}`,
        establishedOn: '2020-01-01',
        parents: { admin: { parentId } },
        personInChargeId,
      },
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const top = await orgUnder(w.a, boss);
  const unit = await orgUnder(top, oldHead);
  const subordinate = async (outside: boolean) => {
    const created = await w.employee(`ZZ_下属${uniqueSuffix()}`);
    await w.hire(created.id, { departmentId: outside ? w.b : unit, directManagerId: oldHead });
    return created.id;
  };
  const outside = options.outsideSubordinates ?? 0;
  const [sub1, sub2] = [await subordinate(outside > 0), await subordinate(outside > 1)];
  const newHead = await w.staff(unit); // 新负责人本来就在本组织（HEAD_NOT_IN_ORG 不在本片范围）
  const view = await w.created(w.headBody({ adjustmentRange: [w.a, w.b] }));
  const headChange = (over: Record<string, unknown> = {}) => ({
    entry: 'detail.change',
    adjustType: 2,
    targetOrgId: unit,
    personInChargeId: newHead,
    transferOldHeadSubordinates: true,
    adjustNewHeadManager: true,
    ...over,
  });
  return { w, boss, oldHead, newHead, top, unit, sub1, sub2, view, headChange, orgUnder };
}
