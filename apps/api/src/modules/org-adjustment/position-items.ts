import { randomUUID } from 'node:crypto';
import { and, eq, jobPositionVersions, orgAdjustmentPositionItems as table, sql, type Tx } from '@italent/db';
import {
  isInAdjustmentRange,
  MODULE_OBJECTS,
  ORG_ADJUSTMENT_OBJECT_CODE,
  ORG_ADJUSTMENT_SECTION_FIELDS,
} from '@italent/domain';
import { z } from 'zod';
import { recordAudit } from '../../audit/record.js';
import { AppError } from '../../errors.js';
import { auditActor } from '../../system-actor.js';
import type { TenantContext } from '../../tenant-context.js';
import { loadJobObject, type JobRecord } from '../job/read-model.js';
import { jobCreationSchema } from '../job/fields.js';
import type { JobInput } from '../job/types.js';
import { invalid } from '../org/validation.js';
import { authorizeInTransaction, resolveModuleScopeInTransaction, scopeAllows } from '../permission/module-access.js';
import { requireObjectWrite } from '../permission/object-write.js';
import { authorizeItem, HEAD_BUTTONS } from './access.js';
import { rowsOf } from '../approval/context.js';
import { ROW_NOT_FOUND } from './hidden-rows.js';
import { BASELINE_CHANGED } from './item-check.js';
import { itemRef, orgRef, OUT_OF_RANGE, rangeNodes, type ItemWorld } from './item-tree.js';
import type { OrgItem } from './items-store.js';
import type { AdjustmentView, WriteContext } from './service.js';
import type { TransferAuthorityDeps } from './transfer-access.js';
import { judgedWrite, rejudgeBasis, type JudgedBasis, type JudgedWrite } from './judged-basis.js';

const uuid = z.uuid().transform((value) => value.toLowerCase());
const fields = {
  orgId: uuid.optional(),
  orgItemId: uuid.optional(),
  name: z.string().trim().min(1).max(200).optional(),
  postId: uuid.optional(),
  parentPositionId: uuid.nullable().optional(),
};
export const positionPatch = z.strictObject(fields).refine((input) => Object.keys(input).length > 0);
export const positionAdd = z.strictObject({
  ...fields,
  adjustType: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  targetPositionId: uuid.optional(),
  sourcePositionId: uuid.optional(),
});
export type PositionRow = typeof table.$inferSelect;
export type PositionPatch = z.infer<typeof positionPatch>;
export type PositionAdd = z.infer<typeof positionAdd>;
export type PositionChange = { before: PositionRow | null; after: PositionRow | null };

const OBJECT = ORG_ADJUSTMENT_OBJECT_CODE;
const POSITION_EDIT_BUTTON = [OBJECT, ...HEAD_BUTTONS.update] as const;
export const POSITION = MODULE_OBJECTS.jobPosition.code;
const key = (tenantId: string, id: string) => and(eq(table.tenantId, tenantId), eq(table.adjustmentId, id));

export function loadPositions(tx: Tx, tenantId: string, id: string) {
  return tx.select().from(table).where(key(tenantId, id)).orderBy(table.seq);
}

export const positionMissing = () => new AppError('NOT_FOUND', ROW_NOT_FOUND);
export const isNewPosition = (row: PositionRow) => row.adjustType === 1 || row.adjustType === 4;

export function positionBase(tx: Tx, row: PositionRow, date: string) {
  const id = row.targetPositionId ?? row.sourcePositionId;
  return id ? loadJobObject(tx, row.tenantId, 'positions', id, date, true) : undefined;
}

export async function positionOriginal(tx: Tx, row: PositionRow) {
  if (!row.baseVersionId) return undefined;
  const [base] = await tx
    .select()
    .from(jobPositionVersions)
    .where(and(eq(jobPositionVersions.tenantId, row.tenantId), eq(jobPositionVersions.id, row.baseVersionId)));
  return base;
}

export function positionPayload(row: PositionRow) {
  return {
    ...(row.orgId || row.orgItemId ? { orgId: row.orgId } : {}),
    ...(row.name !== null ? { name: row.name } : {}),
    ...(row.postId !== null ? { postId: row.postId } : {}),
    ...(row.parentSpecified ? { parents: { admin: { parentId: row.parentPositionId } } } : {}),
    ...(row.adjustType === 3 ? { enabled: false } : {}),
  };
}

const nonCopyFields = new Set(['code', 'startDate', 'qualificationId', 'syncSequenceToAssignments']);
const copyFields = Object.keys(jobCreationSchema('positions').shape).filter((field) => !nonCopyFields.has(field));

export function copyPositionInput(base: JobRecord): JobInput {
  return Object.fromEntries(copyFields.map((field) => [field, base[field]])) as JobInput;
}

/** 互斥组织引用的纯载荷校验：审批编辑在查行之前对整批先判，存在与否不影响报错（DEC-1152）。 */
export function assertSinglePositionOrg(patch: PositionPatch) {
  if (patch.orgId && patch.orgItemId) throw invalid('orgId', '只能选择一个所属组织');
}

export function positionPatchOf(row: PositionRow, patch: PositionPatch): PositionRow {
  assertSinglePositionOrg(patch);
  return {
    ...row,
    ...(patch.orgId ? { orgId: patch.orgId, orgItemId: null } : {}),
    ...(patch.orgItemId ? { orgId: null, orgItemId: patch.orgItemId } : {}),
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.postId !== undefined ? { postId: patch.postId } : {}),
    ...(patch.parentPositionId !== undefined
      ? { parentPositionId: patch.parentPositionId, parentSpecified: true }
      : {}),
  };
}

export async function anchorOrg(
  tx: Tx,
  row: Pick<PositionRow, 'tenantId' | 'adjustmentId' | 'orgItemId'>,
  items?: readonly OrgItem[],
) {
  const { loadItems } = await import('./items-store.js');
  const rows = new Map((items ?? (await loadItems(tx, row.tenantId, row.adjustmentId))).map((item) => [item.id, item]));
  const seen = new Set<string>();
  let id = row.orgItemId;
  while (id && !seen.has(id)) {
    seen.add(id);
    const row = rows.get(id);
    if (!row || row.adjustType !== 1) break;
    if (row.parentOrgId) return row.parentOrgId;
    id = row.parentItemId;
  }
  throw positionMissing();
}

interface JobOrg {
  readonly versionId: string;
  readonly orgId: string | null;
  readonly directParentId: string | null;
  readonly dottedParentId: string | null;
}

/**
 * 一批职位对象在 date 的现行版本（含停用，与 loadJobObject 的 includeInactive 同口径）；ids 为空也照发一条，
 * 整批的语句数只取决于步骤数，不随行数或行是否存在而变（DEC-1152：范围外真实行与陌生 ID 同形）。
 * 与职位详情同一口径（job/read-model.ts loadJobObject）：先取 date 时点最新版本，再判断是否失效；
 * 最新版已失效即视为不存在，不回退到更早仍覆盖 date 的旧版本（旧组织）（第 3 轮 P2-3）。
 */
export async function jobOrgsAt(
  tx: Tx,
  tenantId: string,
  ids: readonly string[],
  date: string,
): Promise<Map<string, JobOrg>> {
  const found = rowsOf<{
    id: string;
    version_id: string;
    org_id: string | null;
    direct: string | null;
    dotted: string | null;
  }>(
    await tx.execute(sql`SELECT v.id, v.org_id, v.direct, v.dotted, v.version_id FROM (
        SELECT DISTINCT ON (object_id) object_id AS id, org_id, direct_parent_id AS direct,
          dotted_parent_id AS dotted, stop_date, id AS version_id
        FROM job_position_versions
        WHERE tenant_id = ${tenantId} AND object_id = ANY(${`{${ids.join(',')}}`}::uuid[])
          AND start_date <= ${date}::date
        ORDER BY object_id, start_date DESC, version_no DESC
      ) v WHERE v.stop_date >= ${date}::date`),
  );
  return new Map<string, JobOrg>(
    found.map((row) => [
      row.id,
      { versionId: row.version_id, orgId: row.org_id, directParentId: row.direct, dottedParentId: row.dotted },
    ]),
  );
}

async function versionOrgs(tx: Tx, tenantId: string, versionIds: readonly string[]) {
  const found = rowsOf<{ id: string; org_id: string | null }>(
    await tx.execute(sql`SELECT v.id, v.org_id FROM job_position_versions v
      WHERE v.tenant_id = ${tenantId} AND v.id = ANY(${`{${versionIds.join(',')}}`}::uuid[])`),
  );
  return new Map(found.map((row) => [row.id, row.org_id]));
}

/** 源、实际新组织、上级职位及基线组织均按当前范围复核；同单新组织先以其既有祖先验权。整批固定三条查询（基线、原版本、上级）。 */
async function positionOrganizationsOf(
  tx: Tx,
  tenantId: string,
  sides: readonly { row: PositionRow; items?: readonly OrgItem[] }[],
  date: string,
) {
  const baseOf = ({ row }: { row: PositionRow }) => row.targetPositionId ?? row.sourcePositionId;
  const currents = await jobOrgsAt(tx, tenantId, [...new Set(sides.flatMap((side) => baseOf(side) ?? []))], date);
  const originals = await versionOrgs(tx, tenantId, [...new Set(sides.flatMap(({ row }) => row.baseVersionId ?? []))]);
  const parentsOf = ({ row }: { row: PositionRow }) => {
    const current = currents.get(baseOf({ row }) ?? '');
    return [
      row.parentSpecified ? row.parentPositionId : row.adjustType === 4 ? current?.directParentId : null,
      row.adjustType === 4 ? current?.dottedParentId : null,
    ].filter((parent): parent is string => typeof parent === 'string');
  };
  const parents = await jobOrgsAt(tx, tenantId, [...new Set(sides.flatMap(parentsOf))], date);
  const result: string[][] = [];
  for (const side of sides) {
    const { row } = side;
    const parentOrgs = parentsOf(side).flatMap((parent) => parents.get(parent)?.orgId ?? []);
    const target = row.orgItemId ? await anchorOrg(tx, row, side.items) : row.orgId;
    const original = row.baseVersionId ? originals.get(row.baseVersionId) : undefined;
    const current = currents.get(baseOf(side) ?? '');
    result.push([current?.orgId, original, target, ...parentOrgs].filter((id): id is string => !!id));
  }
  return { lists: result, currents };
}

export async function positionOrganizations(
  tx: Tx,
  row: PositionRow,
  date: string,
  items?: readonly OrgItem[],
): Promise<string[]> {
  return (await positionOrganizationsOf(tx, row.tenantId, [{ row, items }], date)).lists[0]!;
}

/** §6.3：新增的旧侧与删除的新侧为空，显式清空上级仍算一次字段写入。 */
function positionFieldWrites({ before, after }: PositionChange) {
  const value = (row: PositionRow | null, key: keyof PositionRow) => {
    if (key === 'orgId' && row?.orgItemId) return `item:${row.orgItemId}`;
    if (key === 'parentPositionId') return row?.parentSpecified ? (row.parentPositionId ?? '') : null;
    return row?.[key] ?? null;
  };
  const fields = ORG_ADJUSTMENT_SECTION_FIELDS.positionItems.filter((code) => {
    const key = code.slice('positionItems.'.length) as keyof PositionRow;
    return value(before, key) !== value(after, key);
  });
  return Object.fromEntries(fields.map((field) => [field, null]));
}

type CandidateItems = Record<'before' | 'after', readonly OrgItem[]>;

/**
 * DEC-1152 / DEC-1159：整批解析后统一判范围；旧侧取编辑前的组织行，新侧取候选。
 * 成功时保留每行参与同一次范围判定的锚点，按输入顺序返回。
 */
async function positionAnchors(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: AdjustmentView,
  changes: readonly PositionChange[],
  items?: CandidateItems,
) {
  let reachable = true;
  const unreachable = (error: unknown) => {
    if (!(error instanceof AppError && error.code === 'NOT_FOUND')) throw error;
    reachable = false;
    return { lists: [], currents: new Map<string, JobOrg>() };
  };
  const sides = changes.flatMap(({ before, after }, index) => [
    ...(before ? [{ row: before, items: items?.before, index }] : []),
    ...(after ? [{ row: after, items: items?.after, index }] : []),
  ]);
  const { lists, currents } = await positionOrganizationsOf(tx, ctx.tenantId, sides, view.effectiveDate).catch(
    unreachable,
  );
  const allowed = await anchorsReachable(tx, deps, ctx, view, POSITION, lists.flat());
  if (!allowed || !reachable) return undefined;
  const perRow = changes.map(() => new Set<string>());
  lists.forEach((anchors, index) => {
    const row = perRow[sides[index]!.index]!;
    for (const orgId of anchors) row.add(orgId);
  });
  return { anchors: perRow.map((anchors) => [...anchors]), currents };
}

/**
 * 按已确定的锚点组织判范围（组织对象范围 + 本对象数据范围）；范围外 404 折成 false。
 * 重放用首次执行时存下的锚点调它，不从当前行或当前组织树重新解析（DEC-1150 ⑥：行改绑、行删除、上级改动后仍复核首次那一侧）。
 */
export async function anchorsReachable(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: AdjustmentView,
  objectCode: string,
  orgIds: readonly string[],
) {
  let reachable = true;
  await authorizeItem(tx, deps, ctx, { subjectOrgId: view.approvalSubjectOrgId, orgIds: [...orgIds] }).catch(
    (error) => {
      if (!(error instanceof AppError && error.code === 'NOT_FOUND')) throw error;
      reachable = false;
    },
  );
  const scope = await resolveModuleScopeInTransaction(deps, ctx, tx, objectCode);
  return reachable && orgIds.every((orgId) => scopeAllows(scope, { orgId }));
}

async function positionButton(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: AdjustmentView,
  approval: boolean,
) {
  const button = approval ? ([OBJECT, ...HEAD_BUTTONS.approve] as const) : POSITION_EDIT_BUTTON;
  await authorizeItem(tx, deps, ctx, { button, subjectOrgId: view.approvalSubjectOrgId, orgIds: [] });
  return button;
}

/** 单行授权先判单头，再判范围和字段，返回内部回执使用的实际依据（DEC-1204 ⓐ）。 */
export async function authorizePosition(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: AdjustmentView,
  change: PositionChange,
  approval = false,
  rebases?: PositionChange[],
): Promise<JudgedBasis> {
  const button = await positionButton(tx, deps, ctx, view, approval);
  const judged = await positionAnchors(tx, deps, ctx, view, [change]);
  if (!judged) throw positionMissing();
  const basis = await authorizePositionWrites(tx, deps, ctx, view, change, button, judged.anchors[0]!);
  // DEC-1534② 仅整单刷新收集判过范围的来源版本。新增行及当日无版本的行不写。
  const row = change.after;
  const source = row?.targetPositionId ?? row?.sourcePositionId;
  if (rebases && row && source) {
    const base = judged.currents.get(source);
    if (base) rebases.push({ before: row, after: { ...row, baseVersionId: base.versionId } });
  }
  return basis;
}

/** 批量入口先统一归并缺行和越界，再判写权。写权检查及回执只消费这一批已判过的锚点。 */
export async function authorizePositionBatch(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: AdjustmentView,
  changes: readonly PositionChange[],
  options: { items: CandidateItems; approval?: boolean; missing?: boolean },
): Promise<JudgedBasis[] | undefined> {
  const judged = await positionAnchors(tx, deps, ctx, view, changes, options.items);
  if (!judged || options.missing) return undefined;
  if (changes.length === 0) return [];
  const button = await positionButton(tx, deps, ctx, view, options.approval ?? false);
  const bases: JudgedBasis[] = [];
  for (const [index, change] of changes.entries()) {
    bases.push(await authorizePositionWrites(tx, deps, ctx, view, change, button, judged.anchors[index]!));
  }
  return bases;
}

async function authorizePositionWrites(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: AdjustmentView,
  change: PositionChange,
  button: NonNullable<JudgedBasis['button']>,
  anchors: readonly string[],
): Promise<JudgedBasis> {
  const sides = [change.before, change.after].filter((row): row is PositionRow => row !== null);
  const row = change.after ?? change.before!;
  if (row.adjustmentId !== view.id) throw positionMissing();
  const operation = isNewPosition(row) ? 'create' : 'update';
  const authorize = authorizeInTransaction(deps.authorize, tx);
  const base = row.adjustType === 4 ? await positionBase(tx, row, view.effectiveDate) : undefined;
  // 复制补齐的名称和职务也会落入申请单，须在写前按补齐后的值授权。
  const after =
    base && change.after && !change.before
      ? { ...row, name: row.name ?? base.name, postId: row.postId ?? base.postId ?? null }
      : change.after;
  const fieldWrites = positionFieldWrites({ before: change.before, after });
  await requireObjectWrite(authorize, ctx, {
    objectCode: OBJECT,
    operation: 'update',
    payload: fieldWrites,
  });
  const copied = base ? Object.entries(copyPositionInput(base)).filter(([, value]) => value != null) : [];
  const positionWrites = {
    ...Object.fromEntries(copied),
    ...Object.assign({}, ...sides.map(positionPayload)),
    ...(isNewPosition(row) ? { startDate: true } : { effectiveDate: true }),
  };
  await requireObjectWrite(authorize, ctx, {
    objectCode: POSITION,
    operation,
    payload: positionWrites,
  });
  const writes = [judgedWrite(OBJECT, 'update', fieldWrites), judgedWrite(POSITION, operation, positionWrites)];
  return { objectCode: POSITION, button, anchors, writes };
}

/**
 * 新增组织可能被新增、复制或变更职位引用；停用职位只能选原职位。探针覆盖这三种级联可能写的字段，
 * 不按实际存在的引用、复制来源内容或明细查看权决定是否判写权。
 */
const CASCADE_PROBE: readonly JudgedWrite[] = [
  { objectCode: OBJECT, operation: 'update', fields: ORG_ADJUSTMENT_SECTION_FIELDS.positionItems },
  { objectCode: POSITION, operation: 'create', fields: [...copyFields, 'startDate'] },
  { objectCode: POSITION, operation: 'update', fields: ['orgId', 'name', 'postId', 'parents', 'effectiveDate'] },
];

/**
 * 删本单新增组织行时级联删除锚在它上面的职位行（P2-5，DEC-1204 ⓐ）：
 * 先按固定探针判职位写权（不论有无引用、引用看不看得见，无写权都同一个 403）；再逐行按删除口径做完整授权（范围 + 写字段），
 * 范围不可达的引用不能删，与看不见的调动引用同口径只报“被引用”、不带行 ID 与分区。返回实际判过的依据，随回执供重放复核。
 */
export async function authorizePositionCascade(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: AdjustmentView,
  probe: boolean,
  refs: readonly PositionRow[],
): Promise<JudgedBasis[]> {
  const bases: JudgedBasis[] = [];
  if (probe) {
    const basis = { objectCode: POSITION, button: POSITION_EDIT_BUTTON, anchors: [], writes: CASCADE_PROBE };
    await rejudgeBasis(tx, deps, ctx, view, basis);
    bases.push(basis);
  }
  for (const row of refs) {
    const basis = await authorizePosition(tx, deps, ctx, view, { before: row, after: null }).catch((error: unknown) => {
      if (!(error instanceof AppError && error.code === 'NOT_FOUND')) throw error;
      throw new AppError('CONFLICT', '该明细被本单其它明细引用，请先修改引用行', {
        reason: 'ORG_ADJUSTMENT_ITEM_REFERENCED',
      });
    });
    bases.push(basis);
  }
  return bases;
}

export async function positionMisses(tx: Tx, world: ItemWorld, rows = world.positions) {
  const { view } = world;
  const nodes = rangeNodes(world, world.items);
  const issues = [];
  for (const row of rows) {
    const current = await positionBase(tx, row, view.effectiveDate);
    const refs = [
      ...(current?.orgId ? [orgRef(current.orgId)] : []),
      ...(row.orgId ? [orgRef(row.orgId)] : []),
      ...(row.orgItemId ? [itemRef(row.orgItemId)] : []),
    ];
    if (refs.some((ref) => !isInAdjustmentRange(ref, view.adjustmentRange, nodes))) {
      issues.push({ section: 'position', itemId: row.id, reason: OUT_OF_RANGE, message: '职位不在本单调整范围内' });
    }
  }
  return issues;
}

export async function positionIssues(tx: Tx, world: ItemWorld) {
  const issues = await positionMisses(tx, world);
  for (const row of world.positions) {
    const date = world.view.effectiveDate;
    const base = await positionBase(tx, row, date);
    const staged = row.orgItemId && world.items.find((item) => item.id === row.orgItemId)?.isStaged;
    if (staged)
      issues.push({
        section: 'position',
        itemId: row.id,
        reason: 'ORG_ADJUSTMENT_STAGED_REFERENCE',
        message: '所属组织引用了暂存明细',
      });
    if ((row.targetPositionId || row.sourcePositionId) && base?.versionId !== row.baseVersionId) {
      issues.push({ section: 'position', itemId: row.id, reason: BASELINE_CHANGED, message: '职位基线已变化' });
      continue;
    }
    if (staged || issues.some((issue) => issue.itemId === row.id)) continue;
    try {
      await validatePosition(tx, world, row);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      issues.push({
        section: 'position',
        itemId: row.id,
        reason: 'ORG_ADJUSTMENT_ITEM_REFERENCE',
        message: '职位明细的所属组织、职位或职务在生效日不可用',
      });
    }
  }
  return issues;
}

export async function validatePosition(tx: Tx, world: ItemWorld, row: PositionRow) {
  const { view, tenantId } = world;
  const base = await positionBase(tx, row, view.effectiveDate);
  if ((row.targetPositionId || row.sourcePositionId) && !base) throw positionMissing();
  if (row.orgId && !world.orgs.get(row.orgId)?.enabled) throw positionMissing();
  if (row.orgItemId && !world.items.some((item) => item.id === row.orgItemId && item.adjustType === 1))
    throw positionMissing();
  if (
    row.parentPositionId &&
    !(await loadJobObject(tx, tenantId, 'positions', row.parentPositionId, view.effectiveDate))
  )
    throw positionMissing();
  if (row.postId && !(await loadJobObject(tx, tenantId, 'posts', row.postId, view.effectiveDate)))
    throw positionMissing();
  if (row.adjustType === 1 && (!row.name || !row.postId)) throw invalid('name', '新增职位须填写名称和职务');
  if (isNewPosition(row) && !row.orgId && !row.orgItemId) throw invalid('orgId', '请填写所属组织');
  if (row.adjustType === 3 && Object.keys(positionPayload(row)).length !== 1)
    throw invalid('adjustType', '停用行只选职位');
  if ((await positionMisses(tx, world, [row])).length)
    throw new AppError('VALIDATION_FAILED', '职位不在本单调整范围内', { reason: OUT_OF_RANGE });
  return base;
}

export function newPosition(ctx: WriteContext, world: ItemWorld, input: PositionAdd): PositionRow {
  const { adjustType, targetPositionId, sourcePositionId } = input;
  if (!!targetPositionId !== (adjustType === 2 || adjustType === 3) || !!sourcePositionId !== (adjustType === 4))
    throw invalid('adjustType', '请为本调整类型选择对应的职位');
  if (world.positions.length >= 500)
    throw new AppError('PAYLOAD_TOO_LARGE', '职位明细最多 500 条', { reason: 'ORG_ADJUSTMENT_LIMIT_EXCEEDED' });
  return positionPatchOf(
    {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      adjustmentId: world.view.id,
      adjustType,
      seq: (world.positions.at(-1)?.seq ?? 0) + 1,
      targetPositionId: targetPositionId ?? null,
      sourcePositionId: sourcePositionId ?? null,
      baseVersionId: null,
      orgId: null,
      orgItemId: null,
      name: null,
      postId: null,
      parentPositionId: null,
      parentSpecified: false,
      generatedByItemId: null,
      createdPositionId: null,
      execPhase: 0,
      executionResult: null,
      executionReason: null,
      executionMessage: null,
    },
    input,
  );
}

export async function persistPosition(
  tx: Tx,
  ctx: WriteContext,
  view: AdjustmentView,
  { before, after }: PositionChange,
) {
  const row = after ?? before!;
  const predicate = and(key(ctx.tenantId, view.id), eq(table.id, row.id));
  if (!after) await tx.delete(table).where(predicate);
  else if (!before) await tx.insert(table).values(after);
  else {
    const { id: _id, tenantId: _tenant, adjustmentId: _adjustment, seq: _seq, ...content } = after;
    await tx.update(table).set(content).where(predicate);
  }
  await recordAudit(tx, {
    tenantId: ctx.tenantId,
    actorUserId: auditActor(ctx.userId),
    action: `org-adjustment.item.${before ? (after ? 'update' : 'delete') : 'create'}`,
    objectType: 'org-adjustment-item',
    objectId: row.id,
    commandId: ctx.commandId,
    before,
    after,
    scope: { orgId: view.approvalSubjectOrgId },
    occurredAt: ctx.now,
  });
}

export function samePositionDepartment(
  position: Pick<PositionRow, 'orgId' | 'orgItemId'>,
  target: { departmentId?: string | null; departmentItemId?: string | null },
) {
  return position.orgId === (target.departmentId ?? null) && position.orgItemId === (target.departmentItemId ?? null);
}

export function positionReference(
  rows: readonly PositionRow[],
  draft: {
    positionItemId?: string | null;
    departmentItemId?: string | null;
    departmentId?: string | null;
    postId?: string | null;
  },
) {
  if (!draft.positionItemId) return undefined;
  const row = rows.find((item) => item.id === draft.positionItemId);
  if (!row || !isNewPosition(row)) throw positionMissing();
  if (!samePositionDepartment(row, draft) || (row.postId && draft.postId && row.postId !== draft.postId))
    throw invalid('positionItemId', '职位明细须与调动目标组织及职务一致');
  return row;
}
