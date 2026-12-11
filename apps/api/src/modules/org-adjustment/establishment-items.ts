/**
 * R2-T08 §2.3 / §5.4 / §5.6 编制明细（路由 25～27）：新建 1 / 调整 2；转移 3、sync_parent 随 11f 返回 400。
 * “变更前”不建列：调整行的基线版本 `baseVersionId` 指向编制版本链上生效日的现行版本，原值从版本链读。
 */
import { randomUUID } from 'node:crypto';
import { and, eq, orgAdjustmentEstablishmentItems as table, sql, type Tx } from '@italent/db';
import { isInAdjustmentRange, MODULE_OBJECTS, ORG_ADJUSTMENT_OBJECT_CODE } from '@italent/domain';
import { z } from 'zod';
import { recordAudit } from '../../audit/record.js';
import { AppError } from '../../errors.js';
import { auditActor } from '../../system-actor.js';
import type { TenantContext } from '../../tenant-context.js';
import { rowsOf } from '../approval/context.js';
import { readCapacity } from '../establishment/capacity-read.js';
import { loadScheme } from '../establishment/schemes.js';
import { invalid } from '../org/validation.js';
import { authorizeInTransaction } from '../permission/module-access.js';
import { requireObjectWrite } from '../permission/object-write.js';
import { authorizeItem, type ItemAuthorization } from './access.js';
import { ROW_NOT_FOUND } from './hidden-rows.js';
import { BASELINE_CHANGED } from './item-check.js';
import { itemRef, orgRef, OUT_OF_RANGE, rangeNodes, type ItemWorld } from './item-tree.js';
import { anchorOrg, anchorsReachable } from './position-items.js';
import type { AdjustmentView, WriteContext } from './service.js';
import type { TransferAuthorityDeps } from './transfer-access.js';
import { judgedWrite, type JudgedBasis } from './judged-basis.js';

const uuid = z.uuid().transform((value) => value.toLowerCase());
const fields = {
  orgId: uuid.optional(),
  orgItemId: uuid.optional(),
  delta: z.number().int().min(-2147483647).max(2147483647),
  syncParent: z.boolean().optional(),
  targetOrgId: uuid.nullable().optional(),
};
export const establishmentAdd = z.strictObject({
  ...fields,
  operation: z.union([z.literal(1), z.literal(2), z.literal(3)]),
});
export const establishmentPatch = z
  .strictObject({ ...fields, delta: fields.delta.optional() })
  .refine((input) => Object.keys(input).length > 0);
export type EstablishmentRow = typeof table.$inferSelect;
export type EstablishmentAdd = z.infer<typeof establishmentAdd>;
export type EstablishmentPatch = z.infer<typeof establishmentPatch>;
export type EstablishmentChange = { before: EstablishmentRow | null; after: EstablishmentRow | null };

const OBJECT = ORG_ADJUSTMENT_OBJECT_CODE;
export const ESTABLISHMENT = MODULE_OBJECTS.establishment.code;
const LIMIT = 500;
type ItemButton = NonNullable<ItemAuthorization['button']>;
const key = (tenantId: string, id: string) => and(eq(table.tenantId, tenantId), eq(table.adjustmentId, id));

export function loadEstablishments(tx: Tx, tenantId: string, id: string) {
  return tx.select().from(table).where(key(tenantId, id)).orderBy(table.seq);
}

export const establishmentMissing = () => new AppError('NOT_FOUND', ROW_NOT_FOUND);

/** 11f 才开放的写法（同步上级 / 转移）：400 且不留明细行。 */
export function assertEstablishmentAvailable(input: Partial<EstablishmentAdd>) {
  if (input.operation === 3 || input.syncParent || input.targetOrgId)
    throw new AppError('VALIDATION_FAILED', '编制转移与同步上级暂未开放', {
      reason: 'ORG_ADJUSTMENT_ESTABLISHMENT_SYNC_NOT_AVAILABLE',
    });
}

/** 生效日现行的编制：期间覆盖生效日且当时未结束；同一组织的期间不重叠（DEC-295①），至多一个。 */
export async function currentCapacity(tx: Tx, tenantId: string, orgId: string, date: string) {
  const [object] = rowsOf<{ id: string }>(
    await tx.execute(sql`SELECT o.id FROM establishment_objects o
      WHERE o.tenant_id=${tenantId} AND o.org_id=${orgId}::uuid
        AND o.period_start<=${date}::date AND o.period_end>=${date}::date
      ORDER BY o.period_start LIMIT 1`),
  );
  if (!object) return null;
  try {
    return await readCapacity(tx, tenantId, object.id, date);
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_FOUND') return null;
    throw error;
  }
}

/**
 * DEC-1142①：增量只落本级。`local` 方案只动本级（含下级是派生值，不写）；`both` 同一增量加到两级；
 * 含职位细分的方案保存时 400（后续 F-642）。校验与执行共用，返回增量落点上的新值（不动的字段为 undefined）。
 */
export async function movedCapacity(
  tx: Tx,
  tenantId: string,
  base: { schemeId: string; localCapacity: number | null; inclusiveCapacity: number | null },
  date: string,
  delta: number,
) {
  const scheme = await loadScheme(tx, tenantId, base.schemeId, date);
  if (scheme.subdivision === 'position')
    throw new AppError('VALIDATION_FAILED', '含职位细分的编制方案暂不支持在组织调整中增减编制', {
      reason: 'ORG_ADJUSTMENT_ESTABLISHMENT_SUBDIVISION_UNSUPPORTED',
    });
  const move = (on: boolean, value: number | null) => (on && value != null ? value + delta : undefined);
  return {
    localCapacity: move(scheme.maintenanceMode !== 'inclusive', base.localCapacity),
    inclusiveCapacity: move(scheme.maintenanceMode !== 'local', base.inclusiveCapacity),
  };
}

/** DEC-1142③：同一调整里一个组织（已有组织或本单新增组织）只有一行编制明细；路由 25 / 26 与审批编辑共用。 */
export function assertOneRowPerOrg(rows: readonly EstablishmentRow[], row: EstablishmentRow) {
  if (rows.some((other) => other.id !== row.id && other.orgId === row.orgId && other.orgItemId === row.orgItemId))
    throw new AppError('CONFLICT', '本单已有该组织的编制明细', { reason: 'ORG_ADJUSTMENT_ITEM_DUPLICATE' });
}

const newOrgOnly = () =>
  new AppError('VALIDATION_FAILED', '只能给本单新增的组织新建编制；已有组织请调整它现有的编制', {
    reason: 'ORG_ADJUSTMENT_ESTABLISHMENT_NEW_ORG_ONLY',
  });

/** 纯载荷校验（与行是否存在、可见无关）：审批批量编辑须在按行查找之前先过这一关（DEC-1016）。 */
export function assertSingleOrg(patch: EstablishmentPatch) {
  if (patch.orgId && patch.orgItemId) throw invalid('orgId', '只能选择一个组织');
}

export function establishmentPatchOf(row: EstablishmentRow, patch: EstablishmentPatch): EstablishmentRow {
  assertSingleOrg(patch);
  return {
    ...row,
    ...(patch.orgId ? { orgId: patch.orgId, orgItemId: null } : {}),
    ...(patch.orgItemId ? { orgId: null, orgItemId: patch.orgItemId } : {}),
    ...(patch.delta !== undefined ? { delta: patch.delta } : {}),
  };
}

export function newEstablishment(ctx: WriteContext, world: ItemWorld, input: EstablishmentAdd): EstablishmentRow {
  if (world.establishments.length >= LIMIT)
    throw new AppError('PAYLOAD_TOO_LARGE', '编制明细最多 500 条', { reason: 'ORG_ADJUSTMENT_LIMIT_EXCEEDED' });
  return establishmentPatchOf(
    {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      adjustmentId: world.view.id,
      seq: (world.establishments.at(-1)?.seq ?? 0) + 1,
      operation: input.operation,
      orgId: null,
      orgItemId: null,
      delta: input.delta,
      targetOrgId: null,
      baseVersionId: null,
      generatedByItemId: null,
      execPhase: 0,
      executionResult: null,
      executionReason: null,
      executionMessage: null,
    },
    input,
  );
}

const refOf = (row: EstablishmentRow) => (row.orgItemId ? itemRef(row.orgItemId) : orgRef(row.orgId!));

/** §5.6：行的组织须在调整范围内；保存、提交 / 重提、审批中编辑与改头共用（执行时不再判）。 */
export function establishmentMisses(world: ItemWorld, rows: readonly EstablishmentRow[] = world.establishments) {
  const nodes = rangeNodes(world, world.items);
  return rows
    .filter((row) => !isInAdjustmentRange(refOf(row), world.view.adjustmentRange, nodes))
    .map((row) => ({
      section: 'establishment',
      itemId: row.id,
      orgId: row.orgId ?? row.orgItemId,
      reason: OUT_OF_RANGE,
      message: '编制所属组织不在本单调整范围内',
    }));
}

/** 单行校验：范围 → 组织 / 引用 → 新建只给新增组织、调整须有现行编制且结果非负；返回调整行的现行编制。 */
export async function validateEstablishment(tx: Tx, world: ItemWorld, row: EstablishmentRow) {
  const [miss] = establishmentMisses(world, [row]);
  if (miss) throw new AppError('VALIDATION_FAILED', miss.message, { ...miss });
  if (!row.orgId === !row.orgItemId) throw invalid('orgId', '请在已有组织与本单新增组织中选择一个');
  if (row.operation === 1) {
    if (row.orgId) throw newOrgOnly();
    if (!world.items.some((item) => item.id === row.orgItemId && item.adjustType === 1)) throw establishmentMissing();
    if (row.delta < 0) throw invalid('delta', '新建的初始编制不能为负');
    return null;
  }
  if (row.orgItemId) throw invalid('orgItemId', '本单新增的组织请使用新建编制');
  if (!world.orgs.get(row.orgId!)?.enabled) throw establishmentMissing();
  const base = await currentCapacity(tx, world.tenantId, row.orgId!, world.view.effectiveDate);
  if (!base) throw newOrgOnly();
  const moved = await movedCapacity(tx, world.tenantId, base, world.view.effectiveDate, row.delta);
  if (Object.values(moved).some((value) => value !== undefined && value < 0))
    throw invalid('delta', '调整后的编制不能为负');
  return base;
}

/** 整单校验的问题清单（路由 7、提交、编辑、同意共用）：范围、暂存引用、基线、单行校验。 */
export async function establishmentIssues(tx: Tx, world: ItemWorld) {
  const issues: { section: string; itemId: string; reason: string; message: string }[] = [
    ...establishmentMisses(world),
  ];
  for (const row of world.establishments) {
    const issue = (reason: string, message: string) =>
      issues.push({ section: 'establishment', itemId: row.id, reason, message });
    if (issues.some((found) => found.itemId === row.id)) continue;
    if (row.orgItemId && world.items.find((item) => item.id === row.orgItemId)?.isStaged) {
      issue('ORG_ADJUSTMENT_STAGED_REFERENCE', '所属组织引用了暂存明细');
      continue;
    }
    try {
      const base = await validateEstablishment(tx, world, row);
      if (base && base.versionId !== row.baseVersionId) issue(BASELINE_CHANGED, '编制基线已变化');
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      const reason = (error.details as { reason?: string } | undefined)?.reason;
      issue(reason ?? 'ORG_ADJUSTMENT_ITEM_REFERENCE', '编制明细的组织或编制在生效日不可用');
    }
  }
  return issues;
}

/** 行涉及的组织（授权与执行范围用）：已有组织本身，或本单新增组织落点的既有祖先。 */
export async function establishmentOrganizations(tx: Tx, row: EstablishmentRow, items?: ItemWorld['items']) {
  if (row.orgId) return [row.orgId];
  return [await anchorOrg(tx, row, items)];
}

/** `orgId` 字段按“组织引用”比（已有组织或本单新增组织），改绑到本单另一个新增组织也算改了该字段（P1-3）。 */
const compared = (row: EstablishmentRow | null, name: string) =>
  name === 'orgId' ? (row?.orgItemId ?? row?.orgId) : row?.[name as 'delta'];

/**
 * 编制行涉及的组织整批判可达：旧侧取编辑前，新侧取本次候选（同批改了上级时不得仍按旧上级），改绑目标另须编辑前可达；
 * 给了 `items`（编辑前 / 候选）就在内存里走父链，查询条数与命中行数、行是否存在无关（DEC-1143②）。
 */
export async function establishmentReachable(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: AdjustmentView,
  changes: readonly EstablishmentChange[],
  items?: Record<'before' | 'after', ItemWorld['items']>,
) {
  return (await establishmentAnchors(tx, deps, ctx, view, changes, items)) !== undefined;
}

/** 同 establishmentReachable，可达时返回实际判过的锚点组织（随依据保存），不可达为空。 */
export async function establishmentAnchors(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: AdjustmentView,
  changes: readonly EstablishmentChange[],
  items?: Record<'before' | 'after', ItemWorld['items']>,
): Promise<readonly string[] | undefined> {
  let reachable = true;
  const unreachable = (error: unknown) => {
    if (!(error instanceof AppError && error.code === 'NOT_FOUND')) throw error;
    reachable = false;
    return [];
  };
  const sides = changes.flatMap(({ before, after }) => [
    before && establishmentOrganizations(tx, before, items?.before),
    after && establishmentOrganizations(tx, after, items?.after),
    after && items && establishmentOrganizations(tx, after, items.before),
  ]);
  const orgIds = (await Promise.all(sides.map(async (side) => (side ? await side.catch(unreachable) : [])))).flat();
  const allowed = await anchorsReachable(tx, deps, ctx, view, ESTABLISHMENT, orgIds);
  return allowed && reachable ? [...new Set(orgIds)] : undefined;
}

/**
 * §6.3：保存时按“新建 / 调整”判编制对象写权与组织范围，叠加主对象字段写权与按钮；范围外 404 `ROW_NOT_FOUND`。
 * `anchors` = 调用方已整批判过可达时本行实际判过的锚点。返回实际判过的依据，随回执保存供重放复核（DEC-1204 ⓐ）。
 */
export async function authorizeEstablishment(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: AdjustmentView,
  change: EstablishmentChange,
  button?: ItemButton,
  anchors?: readonly string[],
): Promise<JudgedBasis> {
  const row = change.after ?? change.before!;
  const authorize = authorizeInTransaction(deps.authorize, tx);
  await authorizeItem(tx, deps, ctx, {
    button,
    subjectOrgId: view.approvalSubjectOrgId,
    orgIds: [],
  });
  if (row.adjustmentId !== view.id) throw establishmentMissing();
  const judged = anchors ?? (await establishmentAnchors(tx, deps, ctx, view, [change]));
  if (!judged) throw establishmentMissing();
  const fieldWrites = Object.fromEntries(
    ['operation', 'orgId', 'delta', 'targetOrgId']
      .filter((name) => compared(change.before, name) !== compared(change.after, name) || !change.before)
      .map((name) => [`establishmentItems.${name}`, true]),
  );
  await requireObjectWrite(authorize, ctx, {
    objectCode: OBJECT,
    operation: 'update',
    payload: fieldWrites,
  });
  // 新建按“新增”、调整按“编辑”判编制对象字段写权（维护的容量字段与生效日）
  const operation = row.operation === 1 ? 'create' : 'update';
  const capacityWrites =
    row.operation === 1
      ? { orgId: true, schemeId: true, periodStart: true, effectiveDate: true, localCapacity: true }
      : { effectiveDate: true, localCapacity: true, inclusiveCapacity: true };
  await requireObjectWrite(authorize, ctx, {
    objectCode: ESTABLISHMENT,
    operation,
    payload: capacityWrites,
  });
  const writes = [judgedWrite(OBJECT, 'update', fieldWrites), judgedWrite(ESTABLISHMENT, operation, capacityWrites)];
  return { objectCode: ESTABLISHMENT, button, anchors: judged, writes };
}

export async function persistEstablishment(
  tx: Tx,
  ctx: WriteContext,
  view: AdjustmentView,
  { before, after }: EstablishmentChange,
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
