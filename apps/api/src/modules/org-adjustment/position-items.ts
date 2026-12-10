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
import { jobRecordInput } from '../job/write-service.js';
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

export function copyPositionInput(base: JobRecord) {
  const {
    code: _code,
    startDate: _start,
    qualificationId: _qualification,
    syncSequenceToAssignments: _sync,
    ...fields
  } = jobRecordInput('positions', base);
  return fields;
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
  readonly orgId: string | null;
  readonly directParentId: string | null;
  readonly dottedParentId: string | null;
}

/**
 * 一批职位对象在 date 的现行版本（含停用，与 loadJobObject 的 includeInactive 同口径）；ids 为空也照发一条，
 * 整批的语句数只取决于步骤数，不随行数或行是否存在而变（DEC-1152：范围外真实行与陌生 ID 同形）。
 */
async function jobOrgsAt(tx: Tx, tenantId: string, ids: readonly string[], date: string) {
  const found = rowsOf<{ id: string; org_id: string | null; direct: string | null; dotted: string | null }>(
    await tx.execute(sql`SELECT DISTINCT ON (v.object_id) v.object_id AS id, v.org_id, v.direct_parent_id AS direct,
        v.dotted_parent_id AS dotted
      FROM job_position_versions v
      WHERE v.tenant_id = ${tenantId} AND v.object_id = ANY(${`{${ids.join(',')}}`}::uuid[])
        AND v.start_date <= ${date}::date AND v.stop_date >= ${date}::date
      ORDER BY v.object_id, v.start_date DESC, v.version_no DESC`),
  );
  return new Map<string, JobOrg>(
    found.map((row) => [row.id, { orgId: row.org_id, directParentId: row.direct, dottedParentId: row.dotted }]),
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
export async function positionOrganizationsOf(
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
  return result;
}

export async function positionOrganizations(tx: Tx, row: PositionRow, date: string, items?: readonly OrgItem[]) {
  return (await positionOrganizationsOf(tx, row.tenantId, [{ row, items }], date))[0]!;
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
 * 职位整批判可达（DEC-1152 / DEC-1159）：旧侧取编辑前的组织行、新侧取本次候选（同批把锚点组织改到无职位权限的组织，不得仍按旧上级通过）；
 * 范围外与不存在折叠成同一个“不可达”，先于任何写权判断，免得 403 / 400 的先后泄露对象是否存在。
 */
export async function positionReachable(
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
    return [];
  };
  const sides = changes.flatMap(({ before, after }) => [
    ...(before ? [{ row: before, items: items?.before }] : []),
    ...(after ? [{ row: after, items: items?.after }] : []),
  ]);
  // 整批一次查询：缺失 / 范围外的行与存在的行走同一条语句序列，不按行逐个短路（DEC-1152）
  const orgIds = await positionOrganizationsOf(tx, ctx.tenantId, sides, view.effectiveDate).then(
    (lists) => lists.flat(),
    unreachable,
  );
  return (await anchorsReachable(tx, deps, ctx, view, POSITION, orgIds)) && reachable;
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

/** `reached` = 调用方已整批判过可达（审批编辑）；`items` 给出候选组织行时新侧按它走父链。 */
export async function authorizePosition(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: AdjustmentView,
  change: PositionChange,
  approval = false,
  reached = false,
  items?: CandidateItems,
) {
  const sides = [change.before, change.after].filter((row): row is PositionRow => row !== null);
  const row = change.after ?? change.before!;
  const operation = isNewPosition(row) ? 'create' : 'update';
  const authorize = authorizeInTransaction(deps.authorize, tx);
  const button = approval ? HEAD_BUTTONS.approve : HEAD_BUTTONS.update;
  await authorizeItem(tx, deps, ctx, {
    button: [OBJECT, ...button],
    subjectOrgId: view.approvalSubjectOrgId,
    orgIds: [],
  });
  if (row.adjustmentId !== view.id) throw positionMissing();
  if (!reached && !(await positionReachable(tx, deps, ctx, view, [change], items))) throw positionMissing();
  const base = row.adjustType === 4 ? await positionBase(tx, row, view.effectiveDate) : undefined;
  // 复制补齐的名称和职务也会落入申请单，须在写前按补齐后的值授权。
  const after =
    base && change.after && !change.before
      ? { ...row, name: row.name ?? base.name, postId: row.postId ?? base.postId ?? null }
      : change.after;
  await requireObjectWrite(authorize, ctx, {
    objectCode: OBJECT,
    operation: 'update',
    payload: positionFieldWrites({ before: change.before, after }),
  });
  await requireObjectWrite(authorize, ctx, {
    objectCode: POSITION,
    operation,
    payload: {
      ...(base ? Object.fromEntries(Object.entries(copyPositionInput(base)).filter(([, value]) => value != null)) : {}),
      ...Object.assign({}, ...sides.map(positionPayload)),
      ...(isNewPosition(row) ? { startDate: true } : { effectiveDate: true }),
    },
  });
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
  if (
    row.orgId !== (draft.departmentId ?? null) ||
    row.orgItemId !== (draft.departmentItemId ?? null) ||
    (row.postId && draft.postId && row.postId !== draft.postId)
  )
    throw invalid('positionItemId', '职位明细须与调动目标组织及职务一致');
  return row;
}
