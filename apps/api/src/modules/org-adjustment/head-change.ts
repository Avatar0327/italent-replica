/**
 * 换负责人生成调动行（R2-T08 §8.2，OA-R4，DEC-1024，BE-11c2-a）。
 * 组织行的负责人变化且勾选“原下属转交 / 新负责人经理调整”时，在写组织明细的同一事务里为相关员工生成调动行：
 *  - 原负责人在生效日的直属下级（现行主职 `directManagerId` = 原负责人、在职）→ 直线经理改为新负责人，原因 `old_head_subordinate`；
 *  - 新负责人 → 直线经理改为 `newHeadManagerId`，缺省取上级组织负责人，原因 `new_head_manager`。
 * 类型固定为预置“部门内调岗”（`in_department`，租户停用则 400），表单取该类型默认表单、原因为空；
 * 部门 / 职位 / 职务 / 职级取员工生效日现值，虚线经理不动。生成行与手写行走同一条授权链（TransferGate），
 * 候选员工先逐个过授权链（范围外 404，不泄露范围外信息），再判 500 上限（413，不回显总数）与同员工已有行（409）；
 * 任一行不过整次写入失败。每次变化先删旧生成行再按当前选项重生成；暂存的组织行同样生成（执行时跟随来源排除）。
 * 新负责人的默认经理取“本单叠树后”的上级组织负责人，上级换负责人 / 拖拽改上级时重算受影响的下级生成行。
 */
import type { Tx } from '@italent/db';
import { sql } from '@italent/db';
import { AppError } from '../../errors.js';
import { findCurrentRecord } from '../employment/read-model.js';
import { rowsOf } from '../employment/record-store.js';
import { invalid } from '../org/validation.js';
import { currentPersons } from '../permission/scope-persons.js';
import { readTransferCatalog } from '../transfer/configuration.js';
import { BASELINE_CHANGED, type ItemIssue } from './item-check.js';
import type { ItemWorld } from './item-tree.js';
import type { GeneratedBasis, OrgItem } from './items-store.js';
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
export const BOTH: ReadonlySet<string> = new Set([OLD_HEAD_SUBORDINATE, NEW_HEAD_MANAGER]);
const MANAGER_ONLY = new Set([NEW_HEAD_MANAGER]);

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

/** 候选员工；新负责人一行的经理（`managerId` 为 null）在候选都过了范围复核之后才判（P2-02）。 */
interface Candidate {
  readonly employeeId: string;
  readonly managerId: string | null;
  readonly reason: string;
}
type Wanted = Candidate & { readonly managerId: string };

/** 生效日现行主职直线经理 = 原负责人的在职员工（不含新负责人，SQL 内排除再截断）；取 501 条即可判超 500。 */
async function directSubordinates(
  tx: Tx,
  tenantId: string,
  headId: string,
  newHeadId: string,
  asOf: string,
): Promise<string[]> {
  const found = rowsOf<{ employee_id: string }>(
    await tx.execute(sql`SELECT p.employee_id FROM (${currentPersons(tenantId, asOf)}) p
      WHERE p.direct_manager_id = ${headId}::uuid AND p.service_type = 'primary'
        AND p.kind NOT IN ('leave', 'retirement')
        AND p.employee_id <> ${headId}::uuid AND p.employee_id <> ${newHeadId}::uuid
      ORDER BY p.employee_id LIMIT 501`),
  );
  return found.map((row) => row.employee_id);
}

const MANAGER_MISSING = '无法确定新负责人的直线经理，请填写新负责人的上级';
const MANAGER_MISSING_REASON = 'ORG_ADJUSTMENT_NEW_HEAD_MANAGER_MISSING';
const missingManager = () =>
  new AppError('VALIDATION_FAILED', MANAGER_MISSING, {
    reason: MANAGER_MISSING_REASON,
    fields: { newHeadManagerId: MANAGER_MISSING },
  });

/** 行的行政上级引用：本行写的上级优先，没写则取生效日原树（新建行没有原树）。 */
function superiorRef(world: ItemWorld, item: OrgItem): { orgId: string | null; itemId: string | null } {
  if (item.parentItemId) return { orgId: null, itemId: item.parentItemId };
  const original = item.targetOrgId ? (world.orgs.get(item.targetOrgId)?.parents.admin?.parentId ?? null) : null;
  return { orgId: item.parentOrgId ?? original, itemId: null };
}

/** 上级组织在本单叠树后的负责人：本单非暂存的改组织行优先，没有则取生效日现值（OA-R4，P2-07）。 */
function superiorHead(world: ItemWorld, item: OrgItem): string | null {
  const { orgId, itemId } = superiorRef(world, item);
  if (itemId) return world.items.find((row) => row.id === itemId)?.personInChargeId ?? null;
  if (!orgId) return null;
  const changed = world.items.find(
    (row) => row.targetOrgId === orgId && row.adjustType === 2 && !row.isStaged && row.personInChargeId,
  );
  return changed?.personInChargeId ?? world.orgs.get(orgId)?.personInChargeId ?? null;
}

/** 新负责人的直线经理：显式给的优先，否则取本单叠树后的上级组织负责人（OA-R4）。 */
function newHeadManager(world: ItemWorld, item: OrgItem): string {
  const manager = item.newHeadManagerId ?? superiorHead(world, item);
  if (!manager || manager === item.personInChargeId) throw missingManager();
  return manager;
}

async function candidates(tx: Tx, world: ItemWorld, item: OrgItem, reasons: ReadonlySet<string>): Promise<Candidate[]> {
  const headId = item.personInChargeId;
  if (item.adjustType === 3 || !headId) return [];
  const orgId = item.targetOrgId;
  const oldHead = orgId ? (world.orgs.get(orgId)?.personInChargeId ?? null) : null;
  const wanted: Candidate[] = [];
  if (reasons.has(OLD_HEAD_SUBORDINATE) && item.transferOldHeadSubordinates === true && oldHead) {
    const date = world.view.effectiveDate;
    for (const employeeId of await directSubordinates(tx, world.tenantId, oldHead, headId, date)) {
      wanted.push({ employeeId, managerId: headId, reason: OLD_HEAD_SUBORDINATE });
    }
  }
  if (reasons.has(NEW_HEAD_MANAGER) && item.adjustNewHeadManager === true) {
    wanted.push({ employeeId: headId, managerId: null, reason: NEW_HEAD_MANAGER });
  }
  return wanted;
}

const withManagers = (world: ItemWorld, item: OrgItem, found: readonly Candidate[]): Wanted[] =>
  found.map((entry) => ({ ...entry, managerId: entry.managerId ?? newHeadManager(world, item) }));

/** 生成依据：候选 + 判定后的经理。调用方须已对候选做完范围复核（`reach`），经理缺失才报 400。 */
export async function wantedRows(
  tx: Tx,
  world: ItemWorld,
  item: OrgItem,
  reasons: ReadonlySet<string> = BOTH,
): Promise<Wanted[]> {
  return withManagers(world, item, await candidates(tx, world, item, reasons));
}

/** 删一批生成行（各自按删除口径授权，写审计）。 */
async function dropRows(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  rows: readonly TransferItem[],
): Promise<TransferItem[]> {
  const scope = { adjustmentId: world.view.id, subjectOrgId: world.view.approvalSubjectOrgId };
  for (const row of rows) {
    await gate.generated().remove(tx, world.view, row);
    await deleteTransfer(tx, row);
    await auditTransfer(tx, ctx, 'org-adjustment.transfer-item.delete', scope, row, null);
  }
  return [...rows];
}

async function presetType(tx: Tx, ctx: WriteContext, view: ItemWorld['view']) {
  const catalog = await readTransferCatalog(tx, ctx.tenantId, view.effectiveDate);
  const type = catalog.types.find((entry) => entry.code === HEAD_TRANSFER_TYPE);
  if (type) return type;
  throw new AppError('VALIDATION_FAILED', '预置调动类型“部门内调岗”已停用，请先启用后再生成负责人联动明细', {
    reason: 'ORG_ADJUSTMENT_HEAD_TRANSFER_TYPE_DISABLED',
  });
}

/**
 * 生成一个来源组织行的生成行：先让每名候选过范围复核（范围外 404），再判新负责人的经理（缺失 400），
 * 再逐个过完整授权链（写权 403），然后判 500 上限与同员工已有行，最后写入。
 * 顺序不能反：经理缺失 / 上限 / 重复的错误会泄露范围外员工的存在、行数与员工 ID，必须在候选都可达之后才报（P2-02）。
 */
async function generate(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  item: OrgItem,
  reasons: ReadonlySet<string>,
  kept: readonly TransferItem[],
): Promise<TransferItem[]> {
  const found = await candidates(tx, world, item, reasons);
  if (!found.length) return [];
  const generated = gate.generated();
  const batch = await generated.headBatch?.(
    tx,
    world.view,
    found.map((entry) => entry.employeeId),
  );
  if (!batch) for (const entry of found) await generated.reach(tx, entry.employeeId);
  const wanted = withManagers(world, item, found);
  const view = world.view;
  const type = await presetType(tx, ctx, view);
  const prepared = [];
  for (const entry of wanted) {
    const fields = batch
      ? await batch.currentFields(entry.employeeId)
      : (await findCurrentRecord(tx, ctx.tenantId, entry.employeeId, view.effectiveDate))?.fields;
    if (!fields?.departmentId) throw invalid('employeeId', '员工在生效日没有现行任职或所属部门，不能生成调动明细');
    const draft: TransferContent = {
      ...EMPTY,
      departmentId: fields.departmentId,
      positionId: fields.positionId ?? null,
      postId: fields.postId ?? null,
      levelId: fields.levelId ?? null,
      directManagerId: entry.managerId,
      transferTypeCode: HEAD_TRANSFER_TYPE,
      formId: type.formId,
    };
    const input = batch
      ? await batch.save(entry.employeeId, draft)
      : await generated.save(tx, view, entry.employeeId, draft, null);
    prepared.push({ entry, draft, input });
  }
  assertTransferLimit(kept.length + wanted.length);
  const taken = new Set(kept.map((row) => row.employeeId));
  const clash = wanted.find((entry) => taken.has(entry.employeeId));
  if (clash) throw duplicate(clash.employeeId);
  const scope = { adjustmentId: view.id, subjectOrgId: view.approvalSubjectOrgId };
  const created: TransferItem[] = [];
  for (const { entry, draft, input } of prepared) {
    const base = await captureBaseline(tx, ctx.tenantId, entry.employeeId, view.effectiveDate);
    const seq = await nextTransferSeq(tx, ctx.tenantId, view.id);
    const row = newTransferRow(ctx, view.id, entry.employeeId, draft, input, seq, base, {
      itemId: item.id,
      reason: entry.reason,
    });
    assertTransferInRange(world, row, base.departmentId);
    await insertTransfer(tx, row);
    await auditTransfer(tx, ctx, 'org-adjustment.transfer-item.create', scope, null, row);
    created.push(row);
  }
  return created;
}

/** 删一批来源组织行的生成行（删组织行前先删，外键指向它）；返回被删的行。 */
export async function dropGenerated(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  sourceIds: ReadonlySet<string>,
): Promise<TransferItem[]> {
  const rows = world.transfers.filter((row) => row.generatedByItemId && sourceIds.has(row.generatedByItemId));
  return dropRows(tx, ctx, world, gate, rows);
}

/** 默认经理取上级组织负责人的行：勾了调整新负责人直线经理、且没有显式 newHeadManagerId。 */
const takesDefault = (row: OrgItem) =>
  row.adjustType !== 3 && row.personInChargeId !== null && row.adjustNewHeadManager === true && !row.newHeadManagerId;

/**
 * 默认经理会随本次改动变化的其他组织行（`changed` 为本次改动的行，自身联动另判）：用生成逻辑同一个 `superiorHead`
 * 分别在改前、改后明细上解析，结果不同才算（第 5 轮 P2-11：行内空负责人回落到现任负责人；暂存上级经 parentItemId
 * 引用时照样取它的负责人，与生成一致）。
 */
export function shiftedDependents(before: ItemWorld, after: ItemWorld, changed: ReadonlySet<string>): OrgItem[] {
  return after.items.filter(
    (row) => !changed.has(row.id) && takesDefault(row) && superiorHead(before, row) !== superiorHead(after, row),
  );
}

/** 审批编辑按整批最终组织行计算。自身联动变化重算两类，仅默认经理变化重算经理行。 */
export function headRowsToReplace(before: ItemWorld, after: ItemWorld) {
  const previous = new Map(before.items.map((row) => [row.id, row]));
  const affected = new Map<string, ReadonlySet<string>>();
  for (const row of after.items) {
    if (headLinkageChanged(previous.get(row.id) ?? null, row)) affected.set(row.id, BOTH);
  }
  for (const row of shiftedDependents(before, after, new Set(affected.keys()))) {
    affected.set(row.id, MANAGER_ONLY);
  }
  return affected;
}

/**
 * F-604：先按改前的申请单复核并删完这批旧生成行，再按改后的申请单生成。两条来源交换员工时，
 * 同员工校验只看最终保留的行与本批新行。已有来源组织行满足外键，校验失败由审批命令一并回滚。
 */
export async function replaceApprovalHeadRows(
  tx: Tx,
  ctx: WriteContext,
  before: ItemWorld,
  after: ItemWorld,
  gate: TransferGate,
  affected: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<GeneratedBasis> {
  const stale = after.transfers.filter(
    (row) =>
      row.generatedByItemId && row.generatedReason && affected.get(row.generatedByItemId)?.has(row.generatedReason),
  );
  const removed = await dropRows(tx, ctx, before, gate, stale);
  const kept = after.transfers.filter((row) => !stale.includes(row));
  const created: TransferItem[] = [];
  for (const item of after.items) {
    const reasons = affected.get(item.id);
    if (!reasons) continue;
    created.push(...(await generate(tx, ctx, after, gate, item, reasons, [...kept, ...created])));
  }
  return { removed, created };
}

/**
 * 组织行写入 / 删除后同步生成行（`after` 为 null 表示删除，`world.items` 须是改后的明细，`priorItems` 为改前的）：
 * 自己的负责人相关字段变了就先删旧的再重生成；再重算默认经理因此变化的其他行（`shiftedDependents`）。
 * 调用方须已把组织行写入库（新增 / 修改）或尚未删除（删除），生成行外键指向它。返回本次实际删除 / 生成的行。
 */
export async function syncHeadRows(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  before: OrgItem | null,
  after: OrgItem | null,
  priorItems: OrgItem[],
): Promise<GeneratedBasis> {
  const source = (after ?? before)!;
  const removed: TransferItem[] = [];
  const created: TransferItem[] = [];
  let rows = world.transfers;
  const ownChanged = after === null || headLinkageChanged(before, after);
  // 停用转移交给 syncDeactivationRows 整组授权并检查职位引用后再删（DEC-1601①）。
  if (ownChanged && source.adjustType !== 3) {
    const dropped = await dropGenerated(tx, ctx, world, gate, new Set([source.id]));
    removed.push(...dropped);
    rows = rows.filter((row) => !dropped.includes(row));
    if (after) created.push(...(await generate(tx, ctx, world, gate, after, BOTH, rows)));
    rows = [...rows, ...created];
  }
  for (const dependent of shiftedDependents({ ...world, items: priorItems }, world, new Set([source.id]))) {
    const stale = rows.filter(
      (row) => row.generatedByItemId === dependent.id && row.generatedReason === NEW_HEAD_MANAGER,
    );
    // 受影响的旧生成行先复核范围，再判新的默认经理：范围外的员工不能由经理缺失的 400 反推出来（P2-02）
    for (const row of stale) await gate.generated().reach(tx, row.employeeId);
    if (stale.length && stale[0]!.directManagerId === newHeadManager(world, dependent)) continue;
    const dropped = await dropRows(tx, ctx, world, gate, stale);
    removed.push(...dropped);
    rows = rows.filter((row) => !dropped.includes(row));
    const regenerated = await generate(tx, ctx, world, gate, dependent, MANAGER_ONLY, rows);
    created.push(...regenerated);
    rows = [...rows, ...regenerated];
  }
  return { removed, created };
}

export const BASIS_STALE = '系统生成的调动明细所依据的负责人或生效日已变化，请在来源组织行上重新生成';

const generates = (item: OrgItem) =>
  item.adjustType !== 3 &&
  item.personInChargeId !== null &&
  (item.transferOldHeadSubordinates === true || item.adjustNewHeadManager === true);

const basisKey = (employeeId: string, reason: string | null, managerId: string | null) =>
  `${employeeId}|${reason}|${managerId}`;

type StoredBasis = Pick<TransferItem, 'employeeId' | 'generatedReason' | 'directManagerId'>;

/** 按当前依据重算应有的生成结果，与已存的生成行逐条比（员工、原因、经理）；经理已无法确定也算失效。 */
async function basisHolds(
  tx: Tx,
  world: ItemWorld,
  item: OrgItem,
  stored: readonly StoredBasis[],
  reasons: ReadonlySet<string> = BOTH,
) {
  let wanted: Wanted[];
  try {
    wanted = await wantedRows(tx, world, item, reasons);
  } catch (error) {
    const reason = error instanceof AppError ? (error.details as { reason?: string } | undefined)?.reason : null;
    if (reason === MANAGER_MISSING_REASON) return false;
    throw error;
  }
  const have = new Set(stored.map((row) => basisKey(row.employeeId, row.generatedReason, row.directManagerId)));
  return (
    wanted.length === have.size &&
    wanted.every((entry) => have.has(basisKey(entry.employeeId, entry.reason, entry.managerId)))
  );
}

/**
 * 生成依据复核（P2-06，DEC-1040）：生成行依据来源组织的原负责人（谁是原下属）、上级组织负责人（默认经理）与生效日，
 * 这些在单外或经改头会变，而刷新基线只确认组织版本、不重生成。提交 / 重提、审批中编辑、同意前兜底与路由 7 都经
 * `transferBaselineIssues` 走这里：对每个非暂存的来源行按当前依据重算，与已存生成行不一致即 409，提示在来源行重新生成。
 * 不另存依据版本列（本片不加迁移），以重算比对代替；暂存来源跳过（§3 暂存明细，P2-09）。
 * 有生成行的列出这些行；该生成却一行没有的列出来源组织行。
 */
export async function generationBasisIssues(tx: Tx, world: ItemWorld): Promise<ItemIssue[]> {
  const issues: ItemIssue[] = [];
  for (const item of world.items) {
    // 停用转移（§8.4）的生成行由 deactivation-transfer.ts 复核
    if (item.isStaged || item.adjustType === 3) continue;
    const stored = world.transfers.filter((row) => row.generatedByItemId === item.id);
    if (!stored.length && !generates(item)) continue;
    if (await basisHolds(tx, world, item, stored)) continue;
    const rows = stored.length
      ? stored.map((row) => ({ section: 'transfer' as const, itemId: row.id }))
      : [{ section: 'org' as const, itemId: item.id }];
    issues.push(...rows.map((row) => ({ ...row, reason: BASELINE_CHANGED, message: BASIS_STALE })));
  }
  return issues;
}

/**
 * 执行写任职前复核新负责人一行的经理依据（第 5 轮 P2-06，设计 §2.5）：与提交关口同一个 `basisHolds`，在“生效日现值
 * + 本组来源行与本单已执行成功的组织行”上重算默认经理。原下属行由员工基线与同组来源组织行的基线把关。
 */
export async function managerBasisHolds(
  tx: Tx,
  world: ItemWorld,
  row: StoredBasis & Pick<TransferItem, 'generatedByItemId'>,
) {
  const source = world.items.find((item) => item.id === row.generatedByItemId);
  return !!source && basisHolds(tx, world, source, [row], MANAGER_ONLY);
}
