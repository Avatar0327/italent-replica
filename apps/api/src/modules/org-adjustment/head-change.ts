/**
 * 换负责人生成调动行（R2-T08 §8.2，OA-R4，DEC-1024，BE-11c2-a）。
 * 组织行的负责人变化且勾选“原下属转交 / 新负责人经理调整”时，在写组织明细的同一事务里为相关员工生成调动行：
 *  - 原负责人在生效日的直属下级（现行主职 `directManagerId` = 原负责人、在职）→ 直线经理改为新负责人，原因 `old_head_subordinate`；
 *  - 新负责人 → 直线经理改为 `newHeadManagerId`，缺省取上级组织负责人，原因 `new_head_manager`。
 * 类型固定为预置“部门内调岗”（`in_department`，租户停用则 400），表单取该类型默认表单、原因为空；
 * 部门 / 职位 / 职务 / 职级取员工生效日现值，虚线经理不动。生成行与手写行走同一条授权链（TransferGate），
 * 同员工已有行（手写或别的组织行生成）整次写入 409，任一行不过整次写入失败。每次变化先删旧生成行再按当前选项重生成。
 */
import type { Tx } from '@italent/db';
import { sql } from '@italent/db';
import { AppError } from '../../errors.js';
import { findCurrentRecord } from '../employment/read-model.js';
import { rowsOf } from '../employment/record-store.js';
import { invalid } from '../org/validation.js';
import { currentPersons } from '../permission/scope-persons.js';
import { readTransferCatalog } from '../transfer/configuration.js';
import type { ItemWorld } from './item-tree.js';
import type { OrgItem } from './items-store.js';
import type { WriteContext } from './service.js';
import {
  assertTransferInRange,
  assertTransferLimit,
  captureBaseline,
  duplicate,
  EMPTY,
  newTransferRow,
  type TransferContent,
  type TransferGate,
} from './transfer-items.js';
import {
  auditTransfer,
  deleteTransfer,
  insertTransfer,
  nextTransferSeq,
  type TransferItem,
} from './transfer-items-store.js';

export const HEAD_TRANSFER_TYPE = 'in_department';
export const OLD_HEAD_SUBORDINATE = 'old_head_subordinate';
export const NEW_HEAD_MANAGER = 'new_head_manager';

/** 影响生成结果的组织行字段：负责人、两个选项、新负责人经理，以及决定“上级组织负责人”的上级。 */
const HEAD_KEYS = [
  'personInChargeId',
  'transferOldHeadSubordinates',
  'adjustNewHeadManager',
  'newHeadManagerId',
  'parentOrgId',
  'parentItemId',
] as const;

export const headLinkageChanged = (before: OrgItem | null, after: OrgItem) =>
  HEAD_KEYS.some((key) => (before?.[key] ?? null) !== (after[key] ?? null));

interface Wanted {
  readonly employeeId: string;
  readonly managerId: string;
  readonly reason: string;
}

/** 生效日现行主职直线经理 = 原负责人的在职员工；取 501 条即可判超 500（超限在写入前拒绝）。 */
async function directSubordinates(tx: Tx, tenantId: string, headId: string, asOf: string): Promise<string[]> {
  const found = rowsOf<{ employee_id: string }>(
    await tx.execute(sql`SELECT p.employee_id FROM (${currentPersons(tenantId, asOf)}) p
      WHERE p.direct_manager_id = ${headId}::uuid AND p.service_type = 'primary'
        AND p.kind NOT IN ('leave', 'retirement') AND p.employee_id <> ${headId}::uuid
      ORDER BY p.employee_id LIMIT 501`),
  );
  return found.map((row) => row.employee_id);
}

const missingManager = () =>
  new AppError('VALIDATION_FAILED', '无法确定新负责人的直线经理，请填写新负责人的上级', {
    reason: 'ORG_ADJUSTMENT_NEW_HEAD_MANAGER_MISSING',
    field: 'newHeadManagerId',
  });

/** 新负责人的直线经理：显式给的优先，否则取上级组织（本单叠树后的行政上级）负责人（OA-R4）。 */
function newHeadManager(world: ItemWorld, item: OrgItem, orgId: string | null): string {
  const parentOrgId =
    item.parentOrgId ?? (item.parentItemId ? null : (world.orgs.get(orgId ?? '')?.parents.admin?.parentId ?? null));
  const superior = parentOrgId
    ? world.orgs.get(parentOrgId)?.personInChargeId
    : world.items.find((row) => row.id === item.parentItemId)?.personInChargeId;
  const manager = item.newHeadManagerId ?? superior ?? null;
  if (!manager || manager === item.personInChargeId) throw missingManager();
  return manager;
}

async function wantedRows(tx: Tx, world: ItemWorld, item: OrgItem): Promise<Wanted[]> {
  if (item.isStaged || item.adjustType === 3 || !item.personInChargeId) return [];
  const orgId = item.targetOrgId;
  const oldHead = orgId ? (world.orgs.get(orgId)?.personInChargeId ?? null) : null;
  const wanted: Wanted[] = [];
  if (item.transferOldHeadSubordinates === true && oldHead) {
    const date = world.view.effectiveDate;
    for (const employeeId of await directSubordinates(tx, world.tenantId, oldHead, date)) {
      if (employeeId !== item.personInChargeId) {
        wanted.push({ employeeId, managerId: item.personInChargeId, reason: OLD_HEAD_SUBORDINATE });
      }
    }
  }
  if (item.adjustNewHeadManager === true) {
    wanted.push({
      employeeId: item.personInChargeId,
      managerId: newHeadManager(world, item, orgId),
      reason: NEW_HEAD_MANAGER,
    });
  }
  return wanted;
}

/** 删一批来源组织行的生成行（各自按删除口径授权，写审计）；返回被删的行。 */
export async function dropGenerated(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  sourceIds: ReadonlySet<string>,
): Promise<TransferItem[]> {
  const rows = world.transfers.filter((row) => row.generatedByItemId && sourceIds.has(row.generatedByItemId));
  const scope = { adjustmentId: world.view.id, subjectOrgId: world.view.approvalSubjectOrgId };
  for (const row of rows) {
    await gate.remove(tx, world.view, row);
    await deleteTransfer(tx, row);
    await auditTransfer(tx, ctx, 'org-adjustment.transfer-item.delete', scope, row, null);
  }
  return rows;
}

/**
 * 组织行写入后同步生成行：负责人相关字段没变就什么都不做；变了先删旧的再按当前选项生成。
 * 调用方须已把组织行写入库（生成行外键指向它）。
 */
export async function syncHeadRows(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  before: OrgItem | null,
  after: OrgItem,
): Promise<void> {
  if (!headLinkageChanged(before, after)) return;
  const dropped = await dropGenerated(tx, ctx, world, gate, new Set([after.id]));
  const wanted = await wantedRows(tx, world, after);
  if (!wanted.length) return;
  const kept = world.transfers.filter((row) => !dropped.includes(row));
  assertTransferLimit(kept.length + wanted.length);
  const taken = new Set(kept.map((row) => row.employeeId));
  const clash = wanted.find((item) => taken.has(item.employeeId));
  if (clash) throw duplicate(clash.employeeId);
  const view = world.view;
  const catalog = await readTransferCatalog(tx, ctx.tenantId, view.effectiveDate);
  const type = catalog.types.find((entry) => entry.code === HEAD_TRANSFER_TYPE);
  if (!type) {
    throw new AppError('VALIDATION_FAILED', '预置调动类型“部门内调岗”已停用，请先启用后再生成负责人联动明细', {
      reason: 'ORG_ADJUSTMENT_HEAD_TRANSFER_TYPE_DISABLED',
    });
  }
  const scope = { adjustmentId: view.id, subjectOrgId: view.approvalSubjectOrgId };
  for (const item of wanted) {
    const record = await findCurrentRecord(tx, ctx.tenantId, item.employeeId, view.effectiveDate);
    const fields = record?.fields;
    if (!fields?.departmentId) throw invalid('employeeId', '员工在生效日没有现行任职或所属部门，不能生成调动明细');
    const draft: TransferContent = {
      ...EMPTY,
      departmentId: fields.departmentId,
      positionId: fields.positionId ?? null,
      postId: fields.postId ?? null,
      levelId: fields.levelId ?? null,
      directManagerId: item.managerId,
      transferTypeCode: HEAD_TRANSFER_TYPE,
      formId: type.formId,
    };
    const prepared = await gate.save(tx, view, item.employeeId, draft, null);
    const base = await captureBaseline(tx, ctx.tenantId, item.employeeId, view.effectiveDate);
    const seq = await nextTransferSeq(tx, ctx.tenantId, view.id);
    const row = newTransferRow(ctx, view.id, item.employeeId, draft, prepared, seq, base, {
      itemId: after.id,
      reason: item.reason,
    });
    assertTransferInRange(world, row, base.departmentId);
    await insertTransfer(tx, row);
    await auditTransfer(tx, ctx, 'org-adjustment.transfer-item.create', scope, null, row);
  }
}
