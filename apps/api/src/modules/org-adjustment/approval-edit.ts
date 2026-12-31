/**
 * 审批中编辑组织调整申请（R2-T08 §6.3 OA-R7，BE-10c；审批中心独立编辑与“编辑并同意”都经适配器 edit）。
 * 引擎已按“节点开放 ∩ 审批人可查看”过滤字段编码（editableInput），这里在同一事务内按审批人当前授权复核：
 * `EditApprovalIngApply@detail`（按名称推断，待取证）+ 字段编辑权 + 主体组织在申请单范围（审批人不豁免，AC-OA-39）+
 * 调整范围与所改行涉及的组织在组织对象范围；改头 / 改行的业务规则与申请人改单相同。整次编辑 revision 只 + 1。
 * 载荷：头字段按编码给值；明细字段 `orgItems.<列>` 给 `[{ itemId, value }]`，上级 / 转移组织的值是组织 ID 或
 * `{ itemRef }`（与快照同形）。行不存在、跨单、连带行一律 400 且不回显行 ID（范围外与不存在同口径，F-339 ③）。
 * 对“改后的头 + 改后的明细”执行头校验与整单关口（whole-check，与提交 / 重提、同意前同一入口）。
 * 负责人联动生成行在同一事务内重建并纳入候选，校验通过后写头、组织行、手写调动行，统一推进 revision；失败全部回滚。
 * 错误信封按审批人字段查看权裁剪（F-339 ②）。
 */
import type { Tx } from '@italent/db';
import { ORG_ADJUSTMENT_APPROVAL_STATUS as STATUS, ORG_ADJUSTMENT_OBJECT_CODE as OBJECT } from '@italent/domain';
import { AppError } from '../../errors.js';
import type { ApprovalContext } from '../approval/context.js';
import { invalid } from '../org/validation.js';
import { partTimeNotFound } from '../employment/part-time/read.js';
import { authorizeHead, authorizeOrgFields, HEAD_BUTTONS, orgScopeAuthorizer } from './access.js';
import {
  assertOneRowPerOrg,
  assertSingleOrg,
  authorizeEstablishment,
  establishmentMissing,
  establishmentOrganizations,
  establishmentReachable,
  establishmentPatch,
  establishmentPatchOf,
  persistEstablishment,
  validateEstablishment,
  type EstablishmentRow,
} from './establishment-items.js';
import {
  judgePartTimeEdits,
  parsePartTimeEdits,
  PART_TIME_PREFIX,
  type EditRefs,
  type PartTimeEdit,
} from './approval-part-time.js';
import { persistPartTime } from './part-time-items.js';
import { trimmedForViewer } from './envelope.js';
import { headRowsToReplace, replaceApprovalHeadRows } from './head-change.js';
import { hiddenAmong, hiddenTransferIds } from './hidden-rows.js';
import { patchItemSchema, toContent, type ItemPatch } from './item-validation.js';
import { loadWorld, type ItemWorld } from './item-tree.js';
import { bumpRevision, loadItems, type OrgItem } from './items-store.js';
import { persistRevisions, planRevisions } from './org-items.js';
import {
  authorizePositionBatch,
  positionMissing,
  loadPositions,
  persistPosition,
  positionPatch,
  assertSinglePositionOrg,
  positionPatchOf,
  validatePosition,
  type PositionRow,
} from './position-items.js';
import { assertHeadPatch, loadAdjustment, persistHead, type AdjustmentView } from './service.js';
import { rowOrgIds } from './submission.js';
import { rejudgeApproverEdits, transferGate, type ApproverEditRecord } from './transfer-access.js';
import {
  assertOrgItemTarget,
  draftOf,
  patchTransferSchema,
  persistTransferEdits,
  resolved,
  type TransferGate,
  type TransferPatch,
} from './transfer-items.js';
import { sourceDepartments, type TransferItem } from './transfer-items-store.js';
import { normalizeHead, patchSchema, type HeadPatch } from './validation.js';
import { approverReadable } from './later-versions.js';
import { rejudgeBasis, type JudgedBasis } from './judged-basis.js';
import { assertWhole } from './whole-check.js';

type Row = Readonly<Record<string, unknown>>;

const ITEM_PREFIX = 'orgItems.';
const POSITION_PREFIX = 'positionItems.';
const ESTABLISHMENT_PREFIX = 'establishmentItems.';
/** `basis` = 首次编辑实际判过的依据（锚点 + 写字段）；重放按它用现权复核，不从当前组织树或来源版本重算（DEC-1204 ⓐ）。 */
type PositionEdit = { section: 'position'; before: PositionRow; after: PositionRow; basis?: JudgedBasis };
type EstablishmentEdit = {
  section: 'establishment';
  before: EstablishmentRow;
  after: EstablishmentRow;
  basis?: JudgedBasis;
};
type EditRecord = ApproverEditRecord | PositionEdit | EstablishmentEdit | PartTimeEdit;
const TRANSFER_PREFIX = 'transferItems.';
/** 审批中可改的调动明细列；员工 / 联动区块（合同、职责转交、调薪、试岗）不在审批中改，要改请驳回后由申请人改。 */
const TRANSFER_COLUMNS = new Set([
  'departmentId',
  'positionId',
  'postId',
  'levelId',
  'directManagerId',
  'withEstablishment',
]);
/** 明细编码 → 申请人改行载荷的键；行身份、调整类型、暂存标记不在审批中改。 */
const ITEM_KEYS: Readonly<Record<string, string>> = { parentOrgId: 'parent', transferToOrgId: 'transferTo' };
const FIXED_ITEM_COLUMNS = new Set(['adjustType', 'targetOrgId', 'isStaged']);
const ROW_MISSING = '组织调整明细不存在或不能单独修改';

const reference = (value: unknown) => {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return { orgId: value };
  const ref = (value as { itemRef?: unknown }).itemRef;
  return ref === undefined ? value : { itemId: ref };
};

function parseHead(fields: Row): HeadPatch | undefined {
  const head = Object.fromEntries(
    Object.entries(fields).filter(
      ([code]) =>
        !code.startsWith(ITEM_PREFIX) &&
        !code.startsWith(TRANSFER_PREFIX) &&
        !code.startsWith(POSITION_PREFIX) &&
        !code.startsWith(PART_TIME_PREFIX) &&
        !code.startsWith(ESTABLISHMENT_PREFIX),
    ),
  );
  if (!Object.keys(head).length) return undefined;
  const parsed = patchSchema.safeParse(head);
  if (!parsed.success) throw invalid(Object.keys(head)[0]!, parsed.error.issues[0]?.message ?? '字段格式不正确');
  return normalizeHead(parsed.data);
}

/** 明细编码按行分组成改行载荷；每行再按申请人改行同一 schema 校验。 */
function parseItems(fields: Row): Map<string, ItemPatch> {
  const raw = new Map<string, Record<string, unknown>>();
  for (const [code, rows] of Object.entries(fields)) {
    if (!code.startsWith(ITEM_PREFIX)) continue;
    const column = code.slice(ITEM_PREFIX.length);
    if (FIXED_ITEM_COLUMNS.has(column)) throw invalid(code, '该明细字段不能在审批中修改');
    if (!Array.isArray(rows) || !rows.length) throw invalid(code, '明细字段须按行给值');
    for (const entry of rows as { itemId?: unknown; value?: unknown }[]) {
      if (typeof entry?.itemId !== 'string' || !('value' in entry)) throw invalid(code, '明细字段须按行给值');
      const key = ITEM_KEYS[column] ?? column;
      const value = key === column ? entry.value : reference(entry.value);
      raw.set(entry.itemId.toLowerCase(), { ...raw.get(entry.itemId.toLowerCase()), [key]: value });
    }
  }
  const patches = new Map<string, ItemPatch>();
  for (const [itemId, patch] of raw) {
    const parsed = patchItemSchema.safeParse(patch);
    if (!parsed.success) throw invalid('orgItems', parsed.error.issues[0]?.message ?? '明细字段格式不正确');
    patches.set(itemId, parsed.data);
  }
  return patches;
}

/** 调动明细一列的值 → 改行载荷（与申请人 PATCH 同形）：目标部门是组织 ID 或 `{ itemRef }`，直线经理可带虚线经理。 */
function transferPatchOf(column: string, value: unknown, code: string): Record<string, unknown> {
  if (column === 'positionId') {
    const ref = (value as { itemRef?: unknown } | null)?.itemRef;
    return ref === undefined ? { positionId: value } : { positionItemId: ref };
  }
  if (column === 'departmentId') {
    if (typeof value === 'string') return { department: { orgId: value } };
    const ref = (value as { itemRef?: unknown } | null)?.itemRef;
    if (ref === undefined) throw invalid(code, '调动目标部门须是组织 ID 或本单新增组织的引用');
    return { department: { itemId: ref } };
  }
  if (column === 'directManagerId' && value !== null && typeof value === 'object') {
    const pair = value as { directManagerId?: unknown; dottedManagerId?: unknown };
    return { directManagerId: pair.directManagerId, dottedManagerId: pair.dottedManagerId };
  }
  return { [column]: value };
}

/** 调动明细编码按行分组成改行载荷；每行再按申请人改行同一 schema 校验。 */
function parseTransfers(fields: Row): Map<string, TransferPatch> {
  const raw = new Map<string, Record<string, unknown>>();
  for (const [code, rows] of Object.entries(fields)) {
    if (!code.startsWith(TRANSFER_PREFIX)) continue;
    const column = code.slice(TRANSFER_PREFIX.length);
    if (!TRANSFER_COLUMNS.has(column)) throw invalid(code, '该明细字段不能在审批中修改');
    if (!Array.isArray(rows) || !rows.length) throw invalid(code, '明细字段须按行给值');
    for (const entry of rows as { itemId?: unknown; value?: unknown }[]) {
      if (typeof entry?.itemId !== 'string' || !('value' in entry)) throw invalid(code, '明细字段须按行给值');
      const key = entry.itemId.toLowerCase();
      raw.set(key, { ...raw.get(key), ...transferPatchOf(column, entry.value, code) });
    }
  }
  const patches = new Map<string, TransferPatch>();
  for (const [itemId, patch] of raw) {
    const parsed = patchTransferSchema.safeParse(patch);
    if (!parsed.success) throw invalid('transferItems', parsed.error.issues[0]?.message ?? '明细字段格式不正确');
    patches.set(itemId, parsed.data);
  }
  return patches;
}

/** 审批人对某一版头（主体组织 / 调整范围）的授权：按钮 + 字段编辑权 + 范围（authorizeHead 同一入口）。 */
async function authorizeApprover(tx: Tx, ctx: ApprovalContext, head: AdjustmentView, fields: Row) {
  if (!ctx.exitEditAuthorize) throw new AppError('FORBIDDEN', '没有编辑组织调整申请的权限');
  await authorizeHead(tx, approverDeps(ctx), ctx, {
    actor: 'current_approver',
    operation: 'update',
    button: null,
    fields: Object.keys(fields),
    subjectOrgId: head.approvalSubjectOrgId,
    rangeOrgIds: head.adjustmentRange,
  });
}

const approverDeps = (ctx: ApprovalContext) => ({ authorize: ctx.exitEditAuthorize!, clock: () => ctx.now });

/** §6.3：组织字段按来源行的新增或变更口径复核，首次执行和同键重放共用。 */
async function authorizeOrgEdits(
  tx: Tx,
  ctx: ApprovalContext,
  patches: ReadonlyMap<string, ItemPatch>,
  items: readonly OrgItem[],
) {
  const writes = { create: new Set<string>(), update: new Set<string>() };
  for (const [id, patch] of patches) {
    const item = items.find((row) => row.id === id && !row.cascadedFromItemId);
    if (!item) throw invalid('orgItems', ROW_MISSING);
    const keys = item.adjustType === 1 ? writes.create : writes.update;
    for (const key of Object.keys(patch)) keys.add(key);
  }
  const deps = approverDeps(ctx);
  await authorizeOrgFields(tx, deps, ctx, 'create', [...writes.create]);
  await authorizeOrgFields(tx, deps, ctx, 'update', [...writes.update]);
}

/** 职位批量编辑：整批先判可达（旧侧取编辑前、新侧取候选组织行），不存在 / 范围外同一 400，先于任何写权（DEC-1152、DEC-1159）。 */
async function checkPositionBatch(
  tx: Tx,
  ctx: ApprovalContext,
  view: AdjustmentView,
  candidate: ItemWorld,
  edits: ReturnType<typeof planPositionEdits>['edits'],
  missing: boolean,
  items: { before: ItemWorld['items']; after: ItemWorld['items'] },
) {
  if (!missing && edits.length === 0) return;
  const bases = await authorizePositionBatch(tx, approverDeps(ctx), ctx, view, edits, {
    approval: true,
    items,
    missing,
  });
  if (!bases) throw invalid('positionItems', ROW_MISSING);
  for (const [index, edit] of edits.entries()) {
    await asRowMissing(() => validatePosition(tx, candidate, edit.after), 'positionItems');
    ctx.editRecords?.push({ ...edit, basis: bases[index]! } satisfies PositionEdit);
  }
}

/** 编制行首次编辑实际判过的锚点：旧侧取编辑前，新侧取候选，改绑目标另须编辑前可达（与 establishmentReachable 同口径）。 */
async function judgedAnchors(tx: Tx, edit: EstablishmentEdit, items: Record<'before' | 'after', ItemWorld['items']>) {
  const sides = [
    establishmentOrganizations(tx, edit.before, items.before),
    establishmentOrganizations(tx, edit.after, items.after),
    establishmentOrganizations(tx, edit.after, items.before),
  ];
  return (await Promise.all(sides)).flat();
}

/**
 * 编制行的审批编辑：先整批授权全部编制行及其新旧目标，再按最终候选集判重（DEC-1016）；不存在 / 范围外同一 400 先于
 * 任何 403，且走同一查询序列。每行实际判过的依据随编辑记录保存，供重放复核（DEC-1204 ⓐ）。候选集就地换上改后行。
 */
async function judgeEstablishmentEdits(
  tx: Tx,
  ctx: ApprovalContext,
  next: AdjustmentView,
  world: ItemWorld,
  candidate: Omit<ItemWorld, 'establishments'> & { establishments: EstablishmentRow[] },
  fields: Row,
) {
  const { edits, missing } = planEstablishmentEdits(world, fields);
  candidate.establishments = revisedRows(world.establishments, edits);
  const items = { before: world.items, after: candidate.items };
  const asked = missing || edits.length > 0; // 只改组织字段不碰编制范围（审查第 7 轮 P2-2）
  const reachable = !asked || (await establishmentReachable(tx, approverDeps(ctx), ctx, next, edits, items));
  if (missing || !reachable) throw invalid('establishmentItems', ROW_MISSING);
  const judged: EstablishmentEdit[] = [];
  for (const row of edits) {
    const button = [OBJECT, ...HEAD_BUTTONS.approve] as const;
    const anchors = await judgedAnchors(tx, row, items);
    judged.push({
      ...row,
      basis: await authorizeEstablishment(tx, approverDeps(ctx), ctx, next, row, button, anchors),
    });
  }
  for (const edit of edits)
    await asRowMissing(async () => {
      assertOneRowPerOrg(candidate.establishments, edit.after);
      await validateEstablishment(tx, candidate, edit.after);
    }, 'establishmentItems');
  for (const edit of judged) ctx.editRecords?.push(edit);
  return edits;
}

function partTimeJudge(
  tx: Tx,
  ctx: ApprovalContext,
  before: ItemWorld,
  patches: ReturnType<typeof parsePartTimeEdits>,
) {
  const captured = new Map<string, EditRefs>();
  return (candidate: ItemWorld, preview = false) =>
    asRowMissing(() => judgePartTimeEdits(tx, ctx, before, candidate, patches, { preview, captured }), 'partTimeItems');
}

/**
 * 先按现值授权，再解析载荷、找行：范围外的审批人拿不到“行是否存在”的差别（F-339 ③）。
 * 改头时对改后值再判一次；所改行改前改后涉及的组织逐个在组织对象范围。之后按候选状态一次校验、一次写入。
 */
async function edit(tx: Tx, ctx: ApprovalContext, id: string, fields: Row) {
  const view = await loadAdjustment(tx, ctx.tenantId, id, true);
  if (!view) throw new AppError('NOT_FOUND', '组织调整申请不存在');
  const partTimes = parsePartTimeEdits(fields);
  // 含兼职时先查完新旧两侧可达性，审批编辑按钮与写字段留到批量预检后。
  if (!partTimes.size || !ctx.exitEditAuthorize) await authorizeApprover(tx, ctx, view, fields);
  if (view.approvalStatus !== STATUS.reviewing) {
    throw new AppError('CONFLICT', '申请单不在审批中，不能编辑', { reason: 'ORG_ADJUSTMENT_NOT_IN_REVIEW' });
  }
  const head = parseHead(fields);
  const patches = parseItems(fields);
  const transferPatches = parseTransfers(fields);
  const next: AdjustmentView = head ? { ...view, ...head } : view;
  const world = await loadWorld(tx, ctx.tenantId, next, ctx.timezone);
  const judge = partTimeJudge(tx, ctx, { ...world, view }, partTimes);
  if (partTimes.size) {
    const plan = planPositionEdits(world, fields);
    // DEC-1520、DEC-1524：按原组织树查引用，不能让同批改挂把隐藏行变为可见。
    const orgRefs = [...patches.values()].map(toContent).flatMap((row) => [row.parentItemId, row.transferToItemId]);
    const refs = orgRefs.concat(plan.patches.map(({ patch }) => patch.orgItemId));
    const hidden = refs.some(Boolean) ? await hiddenAmong(tx, approverDeps(ctx), ctx, world.items) : new Set<string>();
    if (refs.some((id) => id && (hidden.has(id) || !world.items.some((row) => row.id === id))))
      throw invalid('partTimeItems', ROW_MISSING);
    const items = world.items.map((row) => ({ ...row, ...toContent(patches.get(row.id) ?? {}) }));
    await judge({ ...world, items, positions: revisedRows(world.positions, plan.edits) }, true);
    await authorizeApprover(tx, ctx, view, fields);
  }
  const touched = [...patches.keys()].map((itemId) =>
    world.items.find((item) => item.id === itemId && !item.cascadedFromItemId),
  );
  // 审批人组织范围外的隐藏行与不存在的行同一 400，不经“组织不存在”暴露行存在（F-343 BE-10c 补充）
  const touchesRows = patches.size > 0 || transferPatches.size > 0;
  const hidden = touchesRows ? await hiddenAmong(tx, approverDeps(ctx), ctx, world.items) : new Set<string>();
  if (touched.some((item) => !item || hidden.has(item.id))) throw invalid('orgItems', ROW_MISSING);
  const before = touched.map((item) => item!);
  const after = before.map((item) => ({ ...item, ...toRefs(patches.get(item.id)!) }));
  if (head) await authorizeApprover(tx, ctx, next, fields);
  await assertRowsInScope(tx, ctx, [...before, ...after]);
  await authorizeOrgEdits(tx, ctx, patches, before);
  const planned = patches.size ? await planRevisions(tx, ctx.now, world, patches) : { items: world.items, changes: [] };
  const { edits: positionEdits, missing: positionRowsMissing } = planPositionEdits(world, fields);
  const candidate = { ...world, items: planned.items, positions: revisedRows(world.positions, positionEdits, 'after') };
  await checkPositionBatch(tx, ctx, next, candidate, positionEdits, positionRowsMissing, {
    before: world.items,
    after: planned.items,
  });
  const establishmentEdits = await judgeEstablishmentEdits(tx, ctx, next, world, candidate, fields);
  const beforeWorld = { ...world, view };
  const base = { tenantId: ctx.tenantId, userId: ctx.userId, timezone: ctx.timezone };
  const gate = transferGate(approverDeps(ctx), base, 'current_approver', { before: beforeWorld, after: candidate });
  const transferEdits = await authorizeTransferEdits(tx, ctx, world, candidate, transferPatches, hidden, gate);
  const edited = new Map(transferEdits.map(([row, changed]) => [row.id, changed]));
  const afterEdits = { ...candidate, transfers: world.transfers.map((row) => edited.get(row.id) ?? row) };
  const affected = headRowsToReplace(world, afterEdits);
  if ([...affected.keys()].some((itemId) => hidden.has(itemId))) throw invalid('orgItems', ROW_MISSING);
  const generated = await replaceApprovalHeadRows(tx, ctx, beforeWorld, afterEdits, gate, affected);
  const removed = new Set(generated.removed.map((row) => row.id));
  const revised = {
    ...afterEdits,
    transfers: [...afterEdits.transfers.filter((row) => !removed.has(row.id)), ...generated.created],
    transferSources: new Map([
      ...afterEdits.transferSources,
      ...(await sourceDepartments(tx, ctx.tenantId, generated.created)),
    ]),
  };
  const partTimeEdits = await judge(revised);
  if (partTimes.size) revised.partTimes = revisedRows(world.partTimes, partTimeEdits);
  if (head) await assertHeadPatch(tx, revised, head);
  await assertWhole(tx, revised, ctx.now, approverReadable(tx, ctx), { e3: false });
  if (head) await persistHead(tx, ctx, view, head);
  else await bumpRevision(tx, ctx, id);
  await persistRevisions(tx, ctx, next, planned.changes);
  await persistTransferEdits(tx, ctx, next, transferEdits);
  for (const edit of positionEdits) await persistPosition(tx, ctx, next, edit);
  for (const edit of establishmentEdits) await persistEstablishment(tx, ctx, next, edit);
  for (const edit of partTimeEdits) {
    await persistPartTime(tx, ctx, next, edit);
    ctx.editRecords?.push(edit);
  }
  for (const before of generated.removed) ctx.editRecords?.push({ before, after: null } satisfies ApproverEditRecord);
  for (const after of generated.created) ctx.editRecords?.push({ before: null, after } satisfies ApproverEditRecord);
}

/** 职位 / 编制明细的按行载荷：`<前缀>.<列>` 的每个 `{ itemId, value }` 归并到该行；`orgId` 给 `{ itemRef }` 时改写成 `orgItemId`。 */
function rawRowEdits(fields: Row, prefix: string) {
  const raw = new Map<string, Record<string, unknown>>();
  for (const [code, entries] of Object.entries(fields)) {
    if (!code.startsWith(prefix)) continue;
    if (!Array.isArray(entries) || !entries.length) throw invalid(code, '明细字段须按行给值');
    const key = code.slice(prefix.length);
    for (const entry of entries as { itemId?: unknown; value?: unknown }[]) {
      if (typeof entry?.itemId !== 'string' || !('value' in entry)) throw invalid(code, '明细字段须按行给值');
      const id = entry.itemId.toLowerCase();
      const ref = key === 'orgId' && (entry.value as { itemRef?: unknown } | null)?.itemRef;
      raw.set(id, { ...raw.get(id), ...(ref ? { orgItemId: ref } : { [key]: entry.value }) });
    }
  }
  return raw;
}

function planPositionEdits(world: ItemWorld, fields: Row) {
  // 整批先做纯载荷校验，再按 ID 查行：首行的查找不得早于次行的校验（DEC-1152）
  const patches = [...rawRowEdits(fields, POSITION_PREFIX)].map(([id, input]) => {
    const patch = positionPatch.safeParse(input);
    if (!patch.success) throw invalid('positionItems', '职位明细字段格式不正确');
    assertSinglePositionOrg(patch.data);
    return { id, patch: patch.data };
  });
  const parsed = patches.map(({ id, patch }) => ({ before: world.positions.find((row) => row.id === id), patch }));
  const edits = parsed.flatMap(({ before, patch }): PositionEdit[] =>
    before && !before.generatedByItemId ? [{ section: 'position', before, after: positionPatchOf(before, patch) }] : [],
  );
  return { edits, patches, missing: parsed.some(({ before }) => !before || before.generatedByItemId) };
}

function planEstablishmentEdits(world: ItemWorld, fields: Row) {
  const raw = rawRowEdits(fields, ESTABLISHMENT_PREFIX);
  // 整批先做纯载荷校验，再按 ID 查行：首行的查找不得早于次行的校验（DEC-1016）
  const patches = [...raw].map(([id, input]) => {
    const patch = establishmentPatch.safeParse(input);
    if (!patch.success) throw invalid('establishmentItems', '编制明细字段格式不正确');
    assertSingleOrg(patch.data);
    return { id, patch: patch.data };
  });
  const parsed = patches.map(({ id, patch }) => ({ before: world.establishments.find((row) => row.id === id), patch }));
  const edits = parsed.flatMap(({ before, patch }): EstablishmentEdit[] =>
    before && !before.generatedByItemId
      ? [{ section: 'establishment', before, after: establishmentPatchOf(before, patch) }]
      : [],
  );
  return { edits, missing: parsed.some(({ before }) => !before || before.generatedByItemId) };
}

/** 把编辑里的改前 / 改后整行换进现有行（职位与编制明细共用）。 */
function revisedRows<T extends { id: string }>(
  rows: readonly T[],
  edits: readonly Record<'before' | 'after', T>[],
  side: 'before' | 'after' = 'after',
) {
  const revised = new Map(edits.map((edit) => [edit[side].id, edit[side]]));
  return rows.map((row) => revised.get(row.id) ?? row);
}

/**
 * 审批人改调动行（第 2 轮 P2-1）：行须存在、不是生成行、审批人看得到（任职范围、目标部门范围），否则与不存在同一 400；
 * 再按审批人当前权限走与申请人保存同一条授权链（transferGate：`EditApprovalIngApply` + 字段写权 + 范围 + 调动表单 +
 * 联动 / 带编，新旧两侧都判），范围类 404 与行不存在同一 400（存在性不外泄，F-339 ③）。返回改前改后的整行。
 */
async function authorizeTransferEdits(
  tx: Tx,
  ctx: ApprovalContext,
  world: ItemWorld,
  candidate: ItemWorld,
  patches: ReadonlyMap<string, TransferPatch>,
  hiddenOrg: ReadonlySet<string>,
  gate: TransferGate,
): Promise<[TransferItem, TransferItem][]> {
  if (!patches.size) return [];
  const rows = [...patches.keys()].map((rowId) => world.transfers.find((row) => row.id === rowId));
  const hiddenRows = await hiddenTransferIds(tx, approverDeps(ctx), ctx, world.view.id, hiddenOrg);
  if (rows.some((row) => !row || row.generatedByItemId || hiddenRows.has(row.id))) {
    throw invalid('transferItems', ROW_MISSING);
  }
  const edits: [TransferItem, TransferItem][] = [];
  for (const row of rows as TransferItem[]) {
    const draft = draftOf(row, patches.get(row.id)!);
    const prepared = await asRowMissing(async () => {
      assertOrgItemTarget(candidate, draft, hiddenOrg);
      return gate.save(tx, candidate.view, row.employeeId, draft, row);
    });
    const after = { ...row, ...draft, ...resolved(prepared) };
    edits.push([row, after]);
    ctx.editRecords?.push({ before: row, after } satisfies ApproverEditRecord);
  }
  return edits;
}

/** 范围类 404 与行不存在同一 400（ROW_MISSING）；其余错误（403、表单 400）原样抛。 */
/** 行不可达（不存在或范围外）一律同一 400，字段名随分区：编制行与不存在的编制行同信封（P2-3）。 */
async function asRowMissing<T>(run: () => Promise<T>, field = 'transferItems'): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_FOUND') throw invalid(field, ROW_MISSING);
    throw error;
  }
}

/**
 * 行涉及的组织出了审批人的组织范围时，与“行不存在”同一 400（ROW_MISSING）：按 itemId 探测不出哪些行存在
 * 但越界（存在性侧信道，F-339 ③、F-443）。范围校验本身仍用 `orgScopeAuthorizer`，只改它的 404 出口。
 */
async function assertRowsInScope(tx: Tx, ctx: ApprovalContext, rows: readonly OrgItem[]) {
  try {
    await orgScopeAuthorizer(approverDeps(ctx), ctx)(tx, rowOrgIds(rows));
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_FOUND') throw invalid('orgItems', ROW_MISSING);
    throw error;
  }
}

/** 改行后涉及的已有组织（只为授权取组织 ID，不落库）。 */
function toRefs(patch: ItemPatch) {
  const out: { parentOrgId?: string | null; transferToOrgId?: string | null } = {};
  if (patch.parent !== undefined) out.parentOrgId = patch.parent && 'orgId' in patch.parent ? patch.parent.orgId : null;
  if (patch.transferTo !== undefined) {
    out.transferToOrgId = patch.transferTo && 'orgId' in patch.transferTo ? patch.transferTo.orgId : null;
  }
  return out;
}

export async function editFromApproval(tx: Tx, ctx: ApprovalContext, id: string, fields: Row): Promise<void> {
  await trimmedForViewer(tx, ctx, () => edit(tx, ctx, id, fields), id);
}

/**
 * 同意前兜底（beforeApprove）：按库里的头与明细跑整单关口，与审批中编辑同一入口、同一裁剪。编辑并同意时引擎先落编辑
 * 再调本函数（approval/actions.ts approveTask），库里即编辑后的最终候选态。
 */
export async function assertApprovable(tx: Tx, ctx: ApprovalContext, id: string): Promise<void> {
  await trimmedForViewer(
    tx,
    ctx,
    async () => {
      const view = await loadAdjustment(tx, ctx.tenantId, id);
      if (!view) throw new AppError('NOT_FOUND', '组织调整申请不存在');
      const world = await loadWorld(tx, ctx.tenantId, view, ctx.timezone);
      await assertWhole(tx, world, ctx.now, approverReadable(tx, ctx));
    },
    id,
  );
}

/**
 * 审批中编辑 / 编辑并同意的同键重放（第 3 轮 P2-1、第 4 轮 P2-2）：首次成功后撤了编辑按钮、字段权或范围，原键重放也要拒绝。
 * 头与明细按审批人当前授权（authorizeApprover）判；手写调动和生成行按台账记录的首次新旧两侧，重走对应授权链。
 */
export async function replayApproverEdit(
  tx: Tx,
  ctx: ApprovalContext,
  id: string,
  fields: Row,
  records: readonly EditRecord[],
): Promise<void> {
  await trimmedForViewer(
    tx,
    ctx,
    async () => {
      const view = await loadAdjustment(tx, ctx.tenantId, id);
      if (!view) throw new AppError('NOT_FOUND', '组织调整申请不存在');
      const partTimes = parsePartTimeEdits(fields);
      if (partTimes.size && ctx.exitEditAuthorize) {
        if (!Array.isArray(records) || records.some((r) => !r || typeof r !== 'object')) throw partTimeNotFound();
        const saved = records.filter((r): r is PartTimeEdit => 'section' in r && r.section === 'partTime');
        const world = await loadWorld(tx, ctx.tenantId, view);
        await judgePartTimeEdits(tx, ctx, world, world, partTimes, { saved });
      }
      await authorizeApprover(tx, ctx, view, fields);
      const patches = parseItems(fields);
      if (patches.size) await authorizeOrgEdits(tx, ctx, patches, await loadItems(tx, ctx.tenantId, id));
      const base = { tenantId: ctx.tenantId, userId: ctx.userId, timezone: ctx.timezone };
      const transfers = records.filter((record): record is ApproverEditRecord => !('section' in record));
      const positions = records.filter(
        (record): record is PositionEdit => 'section' in record && record.section === 'position',
      );
      const establishments = records.filter(
        (record): record is EstablishmentEdit => 'section' in record && record.section === 'establishment',
      );
      const current = transfers.length && positions.length ? await loadPositions(tx, ctx.tenantId, id) : undefined;
      // 重放使用首次编辑记录的新旧职位，且仍以当前权限判断两侧范围。
      const sides = current && {
        before: { positions: revisedRows(current, positions, 'before') },
        after: { positions: revisedRows(current, positions, 'after') },
      };
      await rejudgeApproverEdits(tx, approverDeps(ctx), base, view, transfers, sides);
      // 职位 / 编制行按首次实际判过的依据（锚点 + 写字段）用现权复核（DEC-1204 ⓐ）
      for (const record of [...positions, ...establishments]) {
        // 首次编辑一定存了依据；缺了按不可达处理（失败即关），不跳过
        if (!record.basis) throw record.section === 'position' ? positionMissing() : establishmentMissing();
        try {
          await rejudgeBasis(tx, approverDeps(ctx), base, view, record.basis);
        } catch (error) {
          // 原键已确认编辑过的职位行，旧锚点撤权与字段撤权同为 403。
          if (record.section === 'position' && error instanceof AppError && error.code === 'NOT_FOUND')
            throw new AppError('FORBIDDEN', '无权执行该操作');
          throw error;
        }
      }
    },
    id,
  );
}
