/**
 * 组织明细增改删（R2-T08 §6.1 路由 4～6，BE-10b2）。每次写：锁申请单 → revision → 申请人与状态（同改头）→
 * 关口与字段 → 内容完整（暂存行跳过）→ 逐行业务规则（item-rules，与整单校验同一入口）→ 停用整支展开连带行 →
 * 100 条上限 → 叠树校验（只拦本次操作新造成的问题）→ 写行 → revision + 1 → 每行一条审计。
 * 组织层数据范围由调用方在命令守卫里先判（access.ts）；同级新增解析出的上级在命令内再判。
 */
import { randomUUID } from 'node:crypto';
import type { Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import type { CascadeAuthorizer } from '../org/deactivation.js';
import type { OrgRecord } from '../org/read-model.js';
import { invalid } from '../org/validation.js';
import { assertRefsReachable, assertRowReachable, ROW_NOT_FOUND } from './hidden-rows.js';
import {
  activeOrg,
  assertItemRules,
  createdRow,
  existingOrg,
  planStop,
  type Submitted,
  validateSavedContent,
} from './item-rules.js';
import { deactivationChanged, syncDeactivationRows } from './deactivation-transfer.js';
import { persistEstablishment } from './establishment-items.js';
import { syncHeadRows } from './head-change.js';
import { assertPlan, loadWorld, type ItemWorld } from './item-tree.js';
import { type AddItemInput, assertItemFields, type ItemPatch, toContent } from './item-validation.js';
import {
  auditItem,
  bumpRevision,
  deleteItems,
  EMPTY_CONTENT,
  insertItem,
  type ItemsResult,
  type OrgItem,
  type OrgItemContent,
  updateItem,
} from './items-store.js';
import type { JudgedBasis } from './judged-basis.js';
import { persistPosition, type PositionRow } from './position-items.js';
import { editable, type AdjustmentView, type WriteContext } from './service.js';
import type { TransferGate } from './transfer-items.js';

export const ORG_ITEM_LIMIT = 100;

export interface ItemWrite {
  readonly status: 200 | 201;
  readonly result: ItemsResult;
}

/** 路由 4：新增一条明细（停用非暂存行连带整支下级）；拖拽命中本组织已有的改组织行时改该行上级（200）。 */
export async function addOrgItem(
  tx: Tx,
  ctx: WriteContext,
  id: string,
  input: AddItemInput,
  authorize: CascadeAuthorizer,
  hidden: ReadonlySet<string>,
  gate: TransferGate,
): Promise<ItemWrite> {
  const view = await editable(tx, ctx, id);
  assertRefsReachable(input, hidden);
  const drag = input.entry === 'editor.drag';
  assertItemFields(drag ? 'drag' : input.adjustType, input);
  if (drag && !input.parent) throw invalid('parent', '拖拽必须选择上级组织');
  const world = await loadWorld(tx, ctx.tenantId, view);
  const target = input.targetOrgId ? activeOrg(world, input.targetOrgId) : undefined;
  const content = { ...EMPTY_CONTENT, ...toContent(input), ...(await siblingParent(tx, world, input, authorize)) };
  const existing = target && world.items.find((item) => item.targetOrgId === target.id);
  if (existing) {
    if (drag && existing.adjustType === 2 && !existing.cascadedFromItemId) {
      return { status: 200, result: await dragOnto(tx, ctx, world, existing, content, gate) };
    }
    throw duplicate(target.id);
  }
  const item: OrgItem = {
    ...content,
    id: randomUUID(),
    seq: 0,
    adjustType: input.adjustType,
    targetOrgId: target?.id ?? null,
    baseVersionId: target?.versionId ?? null,
    baseOrgRevision: target?.revision ?? null,
    cascadedFromItemId: null,
    isStaged: input.isStaged ?? false,
  };
  validateSavedContent(item, target);
  await assertItemRules(tx, ctx.now, world, [...world.items, item], item, 'all');
  const cascaded = item.adjustType === 3 && !item.isStaged ? await cascade(tx, world, item, target!, authorize) : [];
  const written = numbered(world.items, [item, ...cascaded]);
  const count = world.items.length + written.length;
  if (count > ORG_ITEM_LIMIT) {
    throw new AppError('PAYLOAD_TOO_LARGE', `组织明细最多 ${ORG_ITEM_LIMIT} 条`, {
      reason: 'ORG_ADJUSTMENT_LIMIT_EXCEEDED',
      section: 'org',
      limit: ORG_ITEM_LIMIT,
      count,
    });
  }
  assertPlan(world, world.items, [...world.items, ...written]);
  if (!ctx.judgeOnly) for (const row of written) await insertItem(tx, ctx.tenantId, id, row);
  const generated = await syncHeadRows(
    tx,
    ctx,
    { ...world, items: [...world.items, ...written] },
    gate,
    null,
    written[0]!,
    world.items,
  );
  // §8.4：停用行在头部联动生成之后再补停用转移的调动行与职位停用行
  const withStop = await syncDeactivationRows(
    tx,
    ctx,
    { ...world, items: [...world.items, ...written] },
    gate,
    null,
    written[0]!,
    generated,
  );
  const revision = await finish(
    tx,
    ctx,
    view,
    'org-adjustment.item.create',
    written.map((row) => [null, row]),
  );
  return { status: 201, result: { adjustmentId: id, revision, items: written, generated: withStop } };
}

/** 路由 5：改一行内容（行身份与基线不变）；连带行随发起行，不能单独改。 */
export async function patchOrgItem(
  tx: Tx,
  ctx: WriteContext,
  id: string,
  itemId: string,
  patch: ItemPatch,
  hidden: ReadonlySet<string>,
  gate: TransferGate,
): Promise<ItemsResult> {
  const view = await editable(tx, ctx, id);
  const world = await loadWorld(tx, ctx.tenantId, view);
  const before = ownRow(world.items, itemId, hidden);
  assertRefsReachable(patch, hidden);
  assertItemFields(before.adjustType, patch);
  const after: OrgItem = { ...before, ...toContent(patch) };
  return { adjustmentId: id, ...(await rewrite(tx, ctx, world, before, after, Object.keys(patch), gate)) };
}

/** 路由 6：删一行及其连带行；被本单其它行引用（上级 / 转移组织指向它）时拒绝。返回被删的行（供重放复核范围）。 */
export async function deleteOrgItem(
  tx: Tx,
  ctx: WriteContext,
  id: string,
  itemId: string,
  hidden: ReadonlySet<string>,
  hiddenRows: ReadonlySet<string>,
  gate: TransferGate,
  authorizePositions: (view: AdjustmentView, probe: boolean, rows: readonly PositionRow[]) => Promise<JudgedBasis[]>,
): Promise<ItemsResult> {
  const view = await editable(tx, ctx, id);
  const world = await loadWorld(tx, ctx.tenantId, view);
  const items = world.items;
  const lead = ownRow(items, itemId, hidden);
  const removed = items.filter((item) => item.id === itemId || item.cascadedFromItemId === itemId);
  const ids = new Set(removed.map((item) => item.id));
  const referencing = items.find(
    (item) =>
      !ids.has(item.id) && [item.parentItemId, item.transferToItemId].some((ref) => ref !== null && ids.has(ref)),
  );
  if (referencing) {
    throw new AppError('CONFLICT', '该明细被本单其它明细引用为上级或转移组织，请先修改引用行', {
      reason: 'ORG_ADJUSTMENT_ITEM_REFERENCED',
      itemId: referencing.id,
    });
  }
  // 引用的编制 / 职位行本人看得见才拦（回执给行 ID 与分区）；看不见的随组织行一并删除，隐藏引用的有无不改变出口，也不抢在
  // 可见的调动引用之前（DEC-1016，DEC-1144 ④、DEC-1149 ④）。
  const establishmentRefs = world.establishments.filter((row) => row.orgItemId && ids.has(row.orgItemId));
  const positionRefs = world.positions.filter((row) => row.orgItemId && ids.has(row.orgItemId));
  for (const [section, refs] of [
    ['establishment', establishmentRefs],
    ['position', positionRefs],
  ] as const) {
    const shown = refs.find((row) => !hiddenRows.has(row.id));
    if (shown)
      throw new AppError('CONFLICT', '该明细被本单其它明细引用，请先修改引用行', {
        reason: 'ORG_ADJUSTMENT_ITEM_REFERENCED',
        itemId: shown.id,
        section,
      });
  }
  // 职位级联：删的是新增组织行（职位行只能锚在它上面）就按固定探针判职位写权，有无隐藏引用同一出口；再逐条引用复核范围与写字段
  // （P2-5）。免写权级联只给申请详情里看不见的编制引用（DEC-1149③）。
  const probe = removed.some((item) => item.adjustType === 1);
  const cascade = await authorizePositions(view, probe, positionRefs);
  // 调动行把目标部门指向同单新增组织（departmentItemId）或指向将被级联删除的职位行：先改调动行，免得执行时引用悬空（§2.3）
  const positionRefIds = new Set(positionRefs.map((row) => row.id));
  const transferRefs = world.transfers.filter(
    (row) =>
      (row.departmentItemId !== null && ids.has(row.departmentItemId)) ||
      (row.positionItemId !== null && positionRefIds.has(row.positionItemId)),
  );
  if (transferRefs.length) {
    // 引用行是本人看不到的调动行（员工在任职范围外）时只给原因，不带行 ID 与分区（P2-1）
    const shown = transferRefs.find((row) => !hiddenRows.has(row.id));
    throw new AppError('CONFLICT', '该明细被本单调动明细引用为目标部门，请先修改调动明细', {
      reason: 'ORG_ADJUSTMENT_ITEM_REFERENCED',
      ...(shown ? { itemId: shown.id, section: 'transfer' } : {}),
    });
  }
  // 删行会让别的行回到原树位置（如改上级行被删后，本单新增行随子树回到更深处），与增改行同样只拦本次新造成的问题。
  assertPlan(
    world,
    items,
    items.filter((item) => !ids.has(item.id)),
  );
  // 生成行外键指向来源组织行，先删生成行（按删除口径授权）再删组织行
  const rest = items.filter((item) => !ids.has(item.id));
  const generated = await syncHeadRows(tx, ctx, { ...world, items: rest }, gate, lead, null, items);
  const withStop = await syncDeactivationRows(tx, ctx, { ...world, items: rest }, gate, lead, null, generated);
  if (ctx.judgeOnly) return { adjustmentId: id, revision: view.revision, items: removed };
  for (const row of establishmentRefs) await persistEstablishment(tx, ctx, view, { before: row, after: null });
  for (const row of positionRefs) await persistPosition(tx, ctx, view, { before: row, after: null });
  await deleteItems(tx, ctx.tenantId, id, removed);
  const revision = await finish(
    tx,
    ctx,
    view,
    'org-adjustment.item.delete',
    removed.map((row) => [row, null]),
  );
  return { adjustmentId: id, revision, items: removed, generated: withStop, ...(cascade.length ? { cascade } : {}) };
}

async function dragOnto(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  before: OrgItem,
  content: OrgItemContent,
  gate: TransferGate,
): Promise<ItemsResult> {
  const after: OrgItem = {
    ...before,
    parentOrgId: content.parentOrgId,
    parentItemId: content.parentItemId,
    addEmployment: content.addEmployment,
  };
  return { adjustmentId: world.view.id, ...(await rewrite(tx, ctx, world, before, after, [], gate)) };
}

export type ItemChange = readonly [before: OrgItem, after: OrgItem];

/**
 * 审批人编辑明细的规划（OA-R7，BE-10c）：一次改多行，规则与申请人改行相同（内容完整 → 逐行规则 → 叠树），只在内存里
 * 算出候选明细，不写库；`world` 是改后的头 + 库里的明细。行不存在 / 是连带行一律 400 且不回显行 ID（别的单、别的
 * 租户的行同口径）。状态（只限审批中）与授权由调用方先判；整单校验与写入见 approval-edit.ts。
 */
export async function planRevisions(
  tx: Tx,
  now: Date,
  world: ItemWorld,
  patches: ReadonlyMap<string, ItemPatch>,
): Promise<{ items: OrgItem[]; changes: readonly ItemChange[] }> {
  let items = world.items;
  const changes: ItemChange[] = [];
  for (const [itemId, patch] of patches) {
    const before = world.items.find((item) => item.id === itemId && !item.cascadedFromItemId);
    if (!before) throw invalid('orgItems', '组织调整明细不存在或不能单独修改');
    assertItemFields(before.adjustType, patch);
    const after: OrgItem = { ...before, ...toContent(patch) };
    // 停用转移的生成行随申请人写入时的人员 / 职位依据，审批人不能改目标（改了也不会重新生成）
    if (deactivationChanged(before, after))
      throw invalid('transferTo', '审批中不能修改停用行的转移目标，请退回申请人修改');
    const current = before.targetOrgId ? existingOrg(world, before.targetOrgId) : undefined;
    validateSavedContent(after, current);
    items = items.map((item) => (item.id === after.id ? after : item));
    changes.push([before, after]);
  }
  for (const [, after] of changes) {
    await assertItemRules(tx, now, world, items, after, Object.keys(patches.get(after.id)!));
  }
  assertPlan(world, world.items, items);
  return { items, changes };
}

/** 写入规划好的明细，每行一条审计；revision 由调用方统一 + 1（整次编辑只 + 1）。 */
export async function persistRevisions(
  tx: Tx,
  ctx: WriteContext,
  view: AdjustmentView,
  changes: readonly ItemChange[],
): Promise<void> {
  const scope = { adjustmentId: view.id, subjectOrgId: view.approvalSubjectOrgId };
  for (const [before, after] of changes) {
    await updateItem(tx, ctx.tenantId, view.id, after);
    await auditItem(tx, ctx, 'org-adjustment.item.update', scope, before, after);
  }
}

/** 改一行（修改 / 拖拽共用）：内容完整 → 逐行规则 → 叠树（比较改前改后）→ 写行与审计。 */
async function rewrite(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  before: OrgItem,
  after: OrgItem,
  submitted: Submitted,
  gate: TransferGate,
): Promise<Omit<ItemsResult, 'adjustmentId'>> {
  validateSavedContent(after, before.targetOrgId ? existingOrg(world, before.targetOrgId) : undefined);
  const items = world.items.map((item) => (item.id === after.id ? after : item));
  await assertItemRules(tx, ctx.now, world, items, after, submitted);
  assertPlan(world, world.items, items);
  if (!ctx.judgeOnly) await updateItem(tx, ctx.tenantId, world.view.id, after);
  const generated = await syncHeadRows(tx, ctx, { ...world, items }, gate, before, after, world.items);
  const withStop = await syncDeactivationRows(tx, ctx, { ...world, items }, gate, before, after, generated);
  const revision = await finish(tx, ctx, world.view, 'org-adjustment.item.update', [[before, after]]);
  return { revision, items: [after], generated: withStop };
}

/**
 * 同级新增（`editor.peer`，§6.2）：上级取同级来源在本单叠树后的上级（与 §5.2 预览同一棵树）——既有组织取
 * overlaidParent，本单新增行取其上级引用；解析出的既有上级须在数据范围内。来源没有上级（根组织）时不能建同级。
 */
async function siblingParent(
  tx: Tx,
  world: ItemWorld,
  input: AddItemInput,
  authorize: CascadeAuthorizer,
): Promise<Pick<OrgItemContent, 'parentOrgId' | 'parentItemId'> | undefined> {
  const sibling = input.siblingOf;
  if (!sibling) return undefined;
  const source = 'orgId' in sibling ? overlaidParent(world, sibling.orgId) : createdRow(world.items, sibling.itemId);
  if (!source.parentOrgId && !source.parentItemId) throw invalid('siblingOf', '根组织不能新建同级组织');
  if (source.parentOrgId) await authorize(tx, [source.parentOrgId]);
  return { parentOrgId: source.parentOrgId, parentItemId: source.parentItemId };
}

/**
 * 既有组织在本单叠树后的行政上级：本单非暂存的改上级行优先，未改上级时取生效日原树（与 planOrgTree 同口径：
 * 暂存的改组织行不改树；第 3 轮 P2-R2-1）。
 */
function overlaidParent(world: ItemWorld, orgId: string): Pick<OrgItemContent, 'parentOrgId' | 'parentItemId'> {
  const org = existingOrg(world, orgId);
  const moved = world.items.find(
    (item) =>
      item.adjustType === 2 && !item.isStaged && item.targetOrgId === orgId && (item.parentOrgId ?? item.parentItemId),
  );
  if (moved) return { parentOrgId: moved.parentOrgId, parentItemId: moved.parentItemId };
  return { parentOrgId: org.parents.admin?.parentId ?? null, parentItemId: null };
}

/** 停用整支：按生效日展开各级下级（含数据范围校验、设立日校验），生效日仍启用的下级各生成一条连带行。 */
async function cascade(
  tx: Tx,
  world: ItemWorld,
  root: OrgItem,
  target: OrgRecord,
  authorize: CascadeAuthorizer,
): Promise<OrgItem[]> {
  const plan = await planStop(tx, world, target, authorize);
  const descendants = new Set(plan.descendants);
  const rows = plan.atFrom
    .filter((org) => descendants.has(org.id) && org.enabled)
    .map((org): OrgItem => ({
      ...EMPTY_CONTENT,
      id: randomUUID(),
      seq: 0,
      adjustType: 3,
      targetOrgId: org.id,
      baseVersionId: org.versionId,
      baseOrgRevision: org.revision,
      cascadedFromItemId: root.id,
      isStaged: false,
    }));
  const taken = rows.find((row) => world.items.some((item) => item.targetOrgId === row.targetOrgId));
  if (taken) throw duplicate(taken.targetOrgId!);
  return rows;
}

/** 本单的行；隐藏行与不存在的行同一 404（F-343 ①）；连带行不能单独改删。 */
function ownRow(items: readonly OrgItem[], itemId: string, hidden: ReadonlySet<string>): OrgItem {
  const row = items.find((item) => item.id === itemId);
  if (!row) throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
  assertRowReachable(items, itemId, hidden);
  if (row.cascadedFromItemId) {
    throw new AppError('CONFLICT', '连带停用的明细随发起行，不能单独修改或删除', {
      reason: 'ORG_ADJUSTMENT_ITEM_CASCADED',
    });
  }
  return row;
}

function duplicate(orgId: string) {
  return new AppError('CONFLICT', '本单已有该组织的明细', { reason: 'ORG_ADJUSTMENT_ITEM_DUPLICATE', orgId });
}

function numbered(existing: readonly OrgItem[], rows: readonly OrgItem[]): OrgItem[] {
  const last = existing.reduce((max, item) => Math.max(max, item.seq), 0);
  return rows.map((row, index) => ({ ...row, seq: last + index + 1 }));
}

async function finish(
  tx: Tx,
  ctx: WriteContext,
  view: AdjustmentView,
  action: string,
  changes: readonly (readonly [OrgItem | null, OrgItem | null])[],
): Promise<number> {
  if (ctx.judgeOnly) return view.revision;
  const revision = await bumpRevision(tx, ctx, view.id);
  const scope = { adjustmentId: view.id, subjectOrgId: view.approvalSubjectOrgId };
  for (const [before, after] of changes) await auditItem(tx, ctx, action, scope, before, after);
  return revision;
}
