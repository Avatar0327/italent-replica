/**
 * 组织调整单一写服务的头部分（R2-T08 §6.1，BE-10b1）：建单、改头、作废、整单校验。组织明细见 org-items.ts、
 * 刷新基线见 baseline.ts（10b2）；提交 / 撤回与审批回写见 submission.ts（10c）。
 * 每次写：锁申请单行 → 校验 revision → 申请人与状态（§3：只有 0 已暂存 / 6 已驳回可改、可作废）→ 生效日组织可用 →
 * 写头与调整范围（整体替换、去重保序）→ revision + 1 → 同事务审计。授权由调用方在命令守卫里先判（access.ts）。
 */
import { sql, type Tx } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { advisoryLock, asUuid } from '../../advisory-lock.js';
import { recordAudit } from '../../audit/record.js';
import { AppError } from '../../errors.js';
import { auditActor } from '../../system-actor.js';
import { rowsOf } from '../org/read-model.js';
import { establishmentIssues, establishmentMisses } from './establishment-items.js';
import { partTimeMisses } from './part-time-access.js';
import { partTimeBaselineIssues, partTimeSources, sourceIds } from './part-time-items.js';
import { positionDepartmentIssues } from './position-department.js';
import { positionIssues, positionMisses } from './position-items.js';
import { checkOrgItems } from './item-check.js';
import { followsStaged, type ItemWorld, loadWorld, OUT_OF_RANGE, outOfRange } from './item-tree.js';
import { checkTransferItems } from './transfer-check.js';
import { transferMisses } from './transfer-items.js';
import { assertOrgsActive, inactiveOrgs, ORG_INACTIVE } from './range.js';
import type { HeadInput, HeadPatch } from './validation.js';

export interface WriteContext {
  readonly tenantId: string;
  readonly userId: string;
  readonly timezone: string;
  readonly expectedRevision: number;
  readonly now: Date;
  readonly commandId: string;
  /** 审计操作人；审批回调的系统身份记空（approval/context `actorOf` 同口径）。缺省为 userId。 */
  readonly actorUserId?: string | null;
  /** F-800：在只读快照里整体判权，与命令同一个函数，走到写库处不写、不加行锁。 */
  readonly judgeOnly?: boolean;
}

export interface AdjustmentView {
  readonly id: string;
  readonly code: string;
  readonly subject: string;
  readonly effectiveDate: string;
  readonly content: string | null;
  readonly approvalSubjectOrgId: string;
  readonly adjustmentRange: string[];
  readonly approvalStatus: number;
  readonly executionStatus: number;
  readonly createdBy: string;
  readonly revision: number;
}

const DRAFT = 0;
const IN_REVIEW = 1;
const VOIDED = 5;
const REJECTED = 6;

/** 申请单头 + 调整范围；`lock` 时对申请单行 FOR UPDATE（锁序 ③）。不存在 → undefined。 */
export async function loadAdjustment(tx: Tx, tenantId: string, id: string, lock = false) {
  const [row] = rowsOf<Omit<AdjustmentView, 'adjustmentRange'>>(
    await tx.execute(sql`
      SELECT id, code, subject, effective_date::text AS "effectiveDate", content,
        approval_subject_org_id AS "approvalSubjectOrgId", approval_status AS "approvalStatus",
        execution_status AS "executionStatus", created_by AS "createdBy", revision
      FROM org_adjustments WHERE tenant_id = ${tenantId} AND id = ${id}
      ${lock ? sql`FOR UPDATE` : sql``}`),
  );
  if (!row) return undefined;
  const range = rowsOf<{ org_id: string }>(
    await tx.execute(sql`SELECT org_id FROM org_adjustment_range_orgs
      WHERE tenant_id = ${tenantId} AND adjustment_id = ${id} ORDER BY seq`),
  );
  return { ...row, adjustmentRange: range.map((r) => r.org_id) } satisfies AdjustmentView;
}

export async function createAdjustment(tx: Tx, ctx: WriteContext, input: HeadInput): Promise<AdjustmentView> {
  await assertOrgsActive(tx, ctx.tenantId, [input.approvalSubjectOrgId, ...input.adjustmentRange], input.effectiveDate);
  const code = await nextCode(tx, ctx);
  const now = ctx.now.toISOString();
  const [row] = rowsOf<{ id: string }>(
    await tx.execute(sql`
      INSERT INTO org_adjustments (tenant_id, code, subject, effective_date, content, approval_subject_org_id,
        approval_status, execution_status, created_by, revision, created_at, updated_at)
      VALUES (${ctx.tenantId}, ${code}, ${input.subject}, ${input.effectiveDate}::date, ${input.content ?? null},
        ${input.approvalSubjectOrgId}, ${DRAFT}, 1, ${ctx.userId}, 1, ${now}, ${now})
      RETURNING id`),
  );
  await writeRange(tx, ctx.tenantId, row!.id, input.adjustmentRange);
  const view = (await loadAdjustment(tx, ctx.tenantId, row!.id))!;
  await audit(tx, ctx, 'org-adjustment.create', null, view);
  return view;
}

export async function updateAdjustmentHead(
  tx: Tx,
  ctx: WriteContext,
  id: string,
  patch: HeadPatch,
): Promise<AdjustmentView> {
  return writeHead(tx, ctx, await editable(tx, ctx, id), patch);
}

/** 申请人改头：头校验（按库里的明细）→ 写头。调用方已锁行并判过 revision、身份与状态。 */
export async function writeHead(
  tx: Tx,
  ctx: WriteContext,
  before: AdjustmentView,
  patch: HeadPatch,
): Promise<AdjustmentView> {
  const next = { ...before, ...patch };
  await assertHeadPatch(tx, await loadWorld(tx, ctx.tenantId, next), patch);
  return persistHead(tx, ctx, before, patch);
}

/**
 * 头校验（申请人改头与审批人编辑共用，BE-10c）：`world` 是改后的头 + 明细（审批中编辑传内存里的候选明细）。
 * 生效日组织可用；改了范围或生效日时全部明细（含暂存行、新上级）须仍在范围（§5.6），否则 400 并列出明细。
 */
export async function assertHeadPatch(tx: Tx, world: ItemWorld, patch: HeadPatch) {
  const next = world.view;
  await assertOrgsActive(tx, world.tenantId, [next.approvalSubjectOrgId, ...next.adjustmentRange], next.effectiveDate);
  if (!patch.adjustmentRange && !patch.effectiveDate) return;
  const misses = [
    ...outOfRange(world, world.items, next.adjustmentRange).map((miss) => ({ section: 'org', ...miss })),
    ...transferMisses(world),
    ...(await positionMisses(tx, world)),
    ...establishmentMisses(world),
    ...(await checkPartTimes(tx, world, true)),
  ];
  if (misses.length) {
    throw new AppError('VALIDATION_FAILED', '已有明细不在新的调整范围内', { reason: OUT_OF_RANGE, items: misses });
  }
}

/** 写头与调整范围（不做业务校验，调用方先校验）：revision + 1、同事务审计。 */
export async function persistHead(
  tx: Tx,
  ctx: WriteContext,
  before: AdjustmentView,
  patch: HeadPatch,
): Promise<AdjustmentView> {
  const id = before.id;
  const next = { ...before, ...patch };
  await tx.execute(sql`
    UPDATE org_adjustments SET subject = ${next.subject}, effective_date = ${next.effectiveDate}::date,
      content = ${next.content ?? null}, approval_subject_org_id = ${next.approvalSubjectOrgId},
      revision = revision + 1, updated_at = ${ctx.now.toISOString()}
    WHERE tenant_id = ${ctx.tenantId} AND id = ${id}`);
  if (patch.adjustmentRange) {
    await tx.execute(
      sql`DELETE FROM org_adjustment_range_orgs WHERE tenant_id = ${ctx.tenantId} AND adjustment_id = ${id}`,
    );
    await writeRange(tx, ctx.tenantId, id, patch.adjustmentRange);
  }
  const view = (await loadAdjustment(tx, ctx.tenantId, id))!;
  await audit(tx, ctx, 'org-adjustment.update', before, view);
  return view;
}

/** 作废：0 / 6 → 5，不物理删除（§3）。 */
export async function voidAdjustment(tx: Tx, ctx: WriteContext, id: string): Promise<AdjustmentView> {
  const before = await editable(tx, ctx, id);
  await tx.execute(sql`
    UPDATE org_adjustments SET approval_status = ${VOIDED}, revision = revision + 1,
      updated_at = ${ctx.now.toISOString()}
    WHERE tenant_id = ${ctx.tenantId} AND id = ${id}`);
  const view = (await loadAdjustment(tx, ctx.tenantId, id))!;
  await audit(tx, ctx, 'org-adjustment.void', before, view);
  // 已驳回单作废：退回中的实例同事务结束（§3）；动态导入避开 审批引擎 ↔ 适配器 的循环依赖
  const { cancelReturned } = await import('./submission.js');
  await cancelReturned(tx, ctx, id);
  return view;
}

/** 整单只读校验（路由 7）：按库里的头与明细。 */
export async function checkAdjustment(tx: Tx, tenantId: string, view: AdjustmentView, now: Date, timezone: string) {
  return checkWorld(tx, await loadWorld(tx, tenantId, view, timezone), now);
}

/**
 * 整单校验的唯一实现（路由 7、提交 / 重提、审批中编辑的候选状态、同意前兜底共用，§4.4）：主体组织与调整范围在
 * 生效日可用 + 组织明细（item-check）。返回全部问题：信封最多 200 条、超出标 truncated 由调用方在折叠隐藏行
 * 之后再做（envelope.ts `capIssues`），不让隐藏问题的条数经截断标志外露（DEC-1016）。
 */
export async function checkWorld(tx: Tx, world: ItemWorld, now: Date) {
  const view = world.view;
  const orgIds = await inactiveOrgs(
    tx,
    world.tenantId,
    [view.approvalSubjectOrgId, ...view.adjustmentRange],
    view.effectiveDate,
  );
  const items = [
    ...(await checkOrgItems(tx, world, now)),
    ...(await checkTransferItems(tx, world, now)),
    ...(await positionIssues(tx, world)),
    ...(await establishmentIssues(tx, world)),
    ...(await checkPartTimes(tx, world, false)),
  ];
  const errors = [...(orgIds.length > 0 ? [{ reason: ORG_INACTIVE, orgIds }] : []), ...items];
  return { valid: errors.length === 0, errors, warnings: [] };
}

async function checkPartTimes(tx: Tx, world: ItemWorld, rangeOnly: boolean) {
  const { tenantId, view } = world;
  const staged = new Set(world.items.filter((item) => item.isStaged).map((item) => item.id));
  const partTimes = rangeOnly ? world.partTimes : world.partTimes.filter((row) => !followsStaged(row, staged));
  const sources = await partTimeSources(tx, tenantId, sourceIds(partTimes), view.effectiveDate);
  const misses = partTimeMisses(world, partTimes, (row) =>
    row.partTimeRecordId ? (sources.get(row.partTimeRecordId)?.departmentId ?? null) : null,
  );
  if (rangeOnly) return misses;
  const issues = await partTimeBaselineIssues(tx, tenantId, view.effectiveDate, partTimes, sources);
  const stagedPositions = new Set(
    world.positions
      .filter((row) => followsStaged(row, staged) || (row.orgItemId && staged.has(row.orgItemId)))
      .map((row) => row.id),
  );
  for (const row of partTimes) {
    if (
      (row.departmentItemId && staged.has(row.departmentItemId)) ||
      (row.positionItemId && stagedPositions.has(row.positionItemId))
    )
      issues.push({
        section: 'partTime',
        itemId: row.id,
        reason: 'ORG_ADJUSTMENT_STAGED_REFERENCE',
        message: '兼职引用了暂存的组织或职位明细',
      });
  }
  const mismatches = await positionDepartmentIssues(
    tx,
    tenantId,
    view.effectiveDate,
    'partTime',
    partTimes,
    world.positions,
  );
  return [...misses, ...issues, ...mismatches];
}

/** 锁行 → revision → 申请人 → 状态；返回改前视图。 */
export async function editable(tx: Tx, ctx: WriteContext, id: string): Promise<AdjustmentView> {
  const row = await loadAdjustment(tx, ctx.tenantId, id, !ctx.judgeOnly);
  if (!row) throw new AppError('NOT_FOUND', '组织调整申请不存在');
  if (row.revision !== ctx.expectedRevision) throw new AppError('REVISION_CONFLICT', '申请单已被修改，请刷新后重试');
  if (row.createdBy !== ctx.userId) {
    throw new AppError('FORBIDDEN', '只有申请人可以修改或作废申请单', { reason: 'ORG_ADJUSTMENT_NOT_APPLICANT' });
  }
  if (row.approvalStatus === IN_REVIEW) {
    throw new AppError('CONFLICT', '申请单审批中，不能修改', { reason: 'ORG_ADJUSTMENT_IN_REVIEW' });
  }
  if (row.approvalStatus !== DRAFT && row.approvalStatus !== REJECTED) {
    throw new AppError('CONFLICT', '申请单当前状态不能修改', { reason: 'ORG_ADJUSTMENT_NOT_EDITABLE' });
  }
  return row;
}

async function writeRange(tx: Tx, tenantId: string, id: string, orgIds: readonly string[]) {
  for (const [index, orgId] of orgIds.entries()) {
    await tx.execute(sql`INSERT INTO org_adjustment_range_orgs (tenant_id, adjustment_id, org_id, seq)
      VALUES (${tenantId}, ${id}, ${orgId}, ${index + 1})`);
  }
}

/** 单据编码 OA + 租户当地日期 yyyymmdd + 当日 4 位流水；按租户加锁取号（未证原站规则，见结果文件“未决 / 假设”）。 */
async function nextCode(tx: Tx, ctx: WriteContext): Promise<string> {
  await advisoryLock(tx, 'org-adjustment-code:', asUuid(ctx.tenantId));
  const prefix = `OA${tenantLocalDate(ctx.now, ctx.timezone).replaceAll('-', '')}`;
  const [row] = rowsOf<{ last: string | null }>(
    await tx.execute(sql`SELECT max(code) AS last FROM org_adjustments
      WHERE tenant_id = ${ctx.tenantId} AND code ~ ${`^${prefix}[0-9]{4}$`}`),
  );
  const seq = row?.last ? Number(row.last.slice(prefix.length)) + 1 : 1;
  if (seq > 9999) throw new AppError('CONFLICT', '当日申请单编码已用完');
  return `${prefix}${String(seq).padStart(4, '0')}`;
}

export function audit(tx: Tx, ctx: WriteContext, action: string, before: AdjustmentView | null, after: AdjustmentView) {
  return recordAudit(tx, {
    tenantId: ctx.tenantId,
    actorUserId: ctx.actorUserId === undefined ? auditActor(ctx.userId) : ctx.actorUserId,
    action,
    objectType: 'org-adjustment',
    objectId: after.id,
    before,
    after,
    commandId: ctx.commandId || null,
    scope: { orgId: after.approvalSubjectOrgId },
  });
}
