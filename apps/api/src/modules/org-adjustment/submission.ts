/**
 * 组织调整的提交 / 撤回与审批结果回写（R2-T08 §3 状态机、§4.1～4.4、§14.1，BE-10c）。
 * - 提交（路由 10）与审批中心重提：整单关口（whole-check，与审批中编辑、同意前同一入口）——非暂存行（含连带行）
 *   基线过期 → 409 `ORG_ADJUSTMENT_BASELINE_CHANGED` 并列出行；整单校验（与路由 7 同一份判断）有问题 → 400；
 *   通过后 0 / 6 → 1、revision + 1、审计，同事务交审批引擎（驳回 / 撤回后沿用原实例，DEC-103）。
 * - 撤回（路由 11）只限申请人本人，1 → 0；在途实例同事务撤回（业务侧已迁移状态，不再回调适配器）。
 * - 审批结果：通过 → 2（执行状态保持 1 未执行，BE-10c 不写执行队列）、驳回 → 6、不同意 → 3、审批侧撤回 → 0。
 * 锁序：申请单行 FOR UPDATE → 审批实例（引擎 openRun 经适配器 lock 再锁实例），不取组织锁（DEC-196）。
 */
import { isDeepStrictEqual } from 'node:util';
import { authorizeEstablishment, loadEstablishments } from './establishment-items.js';
import { judgedWrite, rejudgeBases, type JudgedBasis, type JudgedWrite } from './judged-basis.js';
import { authorizePartTimeRows, type PartTimeReceipt } from './part-time-rebase.js';
import { authorizePosition, loadPositions, type PositionChange } from './position-items.js';
import { isUuid, orgAdjustmentPositionItems, orgAdjustmentTransferItems, sql, type Tx } from '@italent/db';
import { getTableColumns } from 'drizzle-orm';
import { MODULE_OBJECTS, ORG_ADJUSTMENT_OBJECT_CODE, ORG_ADJUSTMENT_APPROVAL_STATUS as STATUS } from '@italent/domain';
import type { Authorizer } from '../../authorization.js';
import { AppError } from '../../errors.js';
import type { TenantContext } from '../../tenant-context.js';
import type { ApprovalContext, FieldAccess } from '../approval/context.js';
import {
  asAdjustmentMissing,
  authorizeItem,
  authorizeItemFieldWrites,
  authorizeOrgFields,
  authorizeOwnerAction,
  authorizeWithdraw,
  HEAD_BUTTONS,
  type ItemAuthorization,
  orgScopeAuthorizer,
} from './access.js';
import { writtenItemFieldCodes } from './item-validation.js';
import { trimmedForViewer } from './envelope.js';
import { loadWorld } from './item-tree.js';
import { loadItems, loadItemTrail, type ItemsResult, type OrgItem } from './items-store.js';
import { audit, editable, loadAdjustment, type AdjustmentView, type WriteContext } from './service.js';
import { approverReadable, type ReadableObjects } from './later-versions.js';
import { assertWhole } from './whole-check.js';
import { authorizeTransferRows, rejudgeTransfers, type TransferReceipt } from './transfer-access.js';

const NOT_FOUND = '组织调整申请不存在';
const BUSINESS = { businessType: 'org_adjustment' } as const;

/** 提交关口（提交 / 重提共用）：整单关口按库里的头与明细（whole-check）。暂存行不判基线、除被引用外不报问题。 */
async function assertSubmittable(tx: Tx, ctx: WriteContext, view: AdjustmentView, readable?: ReadableObjects) {
  await assertWhole(tx, await loadWorld(tx, ctx.tenantId, view, ctx), ctx.now, readable);
}

/**
 * 锁住的申请单置新审批状态：revision + 1、同事务审计（系统身份的回调操作人记空）。
 * 审批通过同时写 approved_at：执行队列按 (approved_at, id) 排序，相交单的先后守卫靠它（§7.3，F-463）。
 */
async function setStatus(tx: Tx, ctx: WriteContext, before: AdjustmentView, status: number, action: string) {
  const approvedAt = status === STATUS.approved ? ctx.now.toISOString() : null;
  await tx.execute(sql`UPDATE org_adjustments SET approval_status = ${status}, revision = revision + 1,
      updated_at = ${ctx.now.toISOString()}, approved_at = COALESCE(${approvedAt}::timestamptz, approved_at)
    WHERE tenant_id = ${ctx.tenantId} AND id = ${before.id}`);
  const view = (await loadAdjustment(tx, ctx.tenantId, before.id))!;
  await audit(tx, ctx, `org-adjustment.${action}`, before, view);
  return view;
}

/** 路由 10：0 / 6 → 1，交审批引擎（首节点为空等拒绝时整笔回滚，DEC-054）。 */
export async function submitAdjustment(
  tx: Tx,
  ctx: WriteContext,
  id: string,
  fields: FieldAccess,
  readable?: ReadableObjects,
) {
  const before = await editable(tx, ctx, id);
  await assertSubmittable(tx, ctx, before, readable);
  const view = await setStatus(tx, ctx, before, STATUS.reviewing, 'submit');
  const { startOrResume } = await import('../approval/engine.js');
  await startOrResume(tx, { ...ctx, expectedRevision: 0, fields }, { ...BUSINESS, businessId: id });
  return view;
}

/** 路由 11：申请人本人撤回审批中的单据 → 0；在途实例同事务撤回（仍校验发起人与节点是否允许撤回）。 */
export async function withdrawAdjustment(tx: Tx, ctx: WriteContext, id: string, fields: FieldAccess) {
  const before = await loadAdjustment(tx, ctx.tenantId, id, true);
  if (!before) throw new AppError('NOT_FOUND', NOT_FOUND);
  if (before.revision !== ctx.expectedRevision) throw new AppError('REVISION_CONFLICT', '申请单已被修改，请刷新后重试');
  if (before.createdBy !== ctx.userId) {
    throw new AppError('FORBIDDEN', '只有申请人可以撤回申请单', { reason: 'ORG_ADJUSTMENT_NOT_APPLICANT' });
  }
  if (before.approvalStatus !== STATUS.reviewing) {
    throw new AppError('CONFLICT', '申请单不在审批中，不能撤回', { reason: 'ORG_ADJUSTMENT_NOT_IN_REVIEW' });
  }
  const view = await setStatus(tx, ctx, before, STATUS.staged, 'withdraw');
  const { activeInstanceOf } = await import('../approval/store.js');
  const active = await activeInstanceOf(tx, ctx.tenantId, BUSINESS.businessType, id);
  if (active?.status === 'running') {
    const { withdraw } = await import('../approval/actions.js');
    await withdraw(tx, { ...ctx, expectedRevision: active.revision, fields }, active.id, true);
  }
  return view;
}

/** 作废已驳回单时结束退回中的实例（§3：作废后不可再改、再提交）。 */
export async function cancelReturned(tx: Tx, ctx: WriteContext, id: string) {
  const { activeInstanceOf } = await import('../approval/store.js');
  const active = await activeInstanceOf(tx, ctx.tenantId, BUSINESS.businessType, id);
  if (active?.status !== 'returned') return;
  const { cancel } = await import('../approval/actions.js');
  await cancel(tx, { ...ctx, expectedRevision: active.revision }, active.id);
}

async function lockStored(tx: Tx, ctx: WriteContext, id: string) {
  const row = await loadAdjustment(tx, ctx.tenantId, id, true);
  if (!row) throw new AppError('NOT_FOUND', NOT_FOUND);
  return row;
}

/** 审批侧重提（openOwn 已判发起人与实例 revision）：只接受已驳回单，按提交口径重判后 → 1；不带修正。 */
export async function resubmitFromApproval(tx: Tx, ctx: ApprovalContext, id: string, corrections: object) {
  // 校验类错误按重提人的字段查看权裁剪（与路由 10 同口径，F-427）
  await trimmedForViewer(tx, ctx, () => resubmit(tx, ctx, id, corrections), id, true);
}

async function resubmit(tx: Tx, ctx: ApprovalContext, id: string, corrections: object) {
  if (Object.keys(corrections).length > 0) {
    throw new AppError('VALIDATION_FAILED', '组织调整重提不带修正，请在申请单上修改后提交', {
      reason: 'ORG_ADJUSTMENT_CORRECTIONS_UNSUPPORTED',
    });
  }
  const before = await lockStored(tx, ctx, id);
  if (before.approvalStatus !== STATUS.rejected) {
    throw new AppError('CONFLICT', '申请单当前状态不能重新提交', { reason: 'ORG_ADJUSTMENT_NOT_EDITABLE' });
  }
  await assertSubmittable(tx, ctx, before, approverReadable(tx, ctx));
  await setStatus(tx, ctx, before, STATUS.reviewing, 'resubmit');
}

/** 审批结果回写：只改仍在审批中的单据（重复回调不覆盖别处的新状态）；返回本次是否回写（通过后据此入队）。 */
export async function settleApproval(tx: Tx, ctx: ApprovalContext, id: string, status: number, action: string) {
  const before = await lockStored(tx, ctx, id);
  if (before.approvalStatus !== STATUS.reviewing) return false;
  await setStatus(tx, ctx, before, status, action);
  return true;
}

export function settleFromApproval(status: number, action: string) {
  return async (tx: Tx, ctx: ApprovalContext, id: string) => {
    await settleApproval(tx, ctx, id, status, action);
  };
}

/** 明细行涉及的已有组织（目标、新上级、转移目标），去空去重。 */
export function rowOrgIds(rows: readonly OrgItem[]): string[] {
  const ids = rows.flatMap((row) => [row.targetOrgId, row.parentOrgId, row.transferToOrgId]);
  return [...new Set(ids.filter((orgId): orgId is string => Boolean(orgId)))];
}

interface OwnerDeps {
  readonly authorize: Authorizer;
  readonly clock: () => Date;
}

/**
 * 提交口径的授权（路由 10、审批中心重提）：主对象 update + `EditAdjustOrgDetailBtn@detail` + 主体组织与调整范围，
 * 明细行用户写过的 `orgItems.*` 字段写权，含写过又清空的（F-428），全部明细（含暂存行）涉及的组织按新建口径逐个在组织对象范围（§6.3，before = null）。
 */
export async function authorizeSubmission(tx: Tx, deps: OwnerDeps, ctx: TenantContext, stored: AdjustmentView) {
  const head = { subjectOrgId: stored.approvalSubjectOrgId, rangeOrgIds: stored.adjustmentRange };
  await authorizeOwnerAction(tx, deps, ctx, { ...head, button: HEAD_BUTTONS.update });
  return authorizeSubmissionRows(tx, deps, ctx, stored);
}

/**
 * §6.3 提交 / 重提列的前半：先判全部明细的组织范围（隐藏行与不存在的申请单同一 404），再判写过的字段写权，
 * 免得 403 / 404 带出隐藏行填过哪些字段。
 */
export async function authorizeSubmissionScope(tx: Tx, deps: OwnerDeps, ctx: TenantContext, stored: AdjustmentView) {
  const items = await loadItems(tx, ctx.tenantId, stored.id);
  const orgIds = rowOrgIds(items);
  await asAdjustmentMissing(async () => {
    await orgScopeAuthorizer(deps, ctx)(tx, orgIds);
  });
  return { items, anchors: [...new Set([...stored.adjustmentRange, ...orgIds])] };
}

/** 明细行用户写过的 orgItems.* 字段写权，含写过又清空的（F-428）。 */
export async function authorizeSubmissionItemFields(tx: Tx, deps: OwnerDeps, ctx: TenantContext, items: OrgItem[]) {
  const trail = await loadItemTrail(tx, ctx.tenantId, items);
  const fields = writtenItemFieldCodes(items, trail);
  await authorizeItemFieldWrites(tx, deps, ctx, fields);
  return fields;
}

/** 首提 / 重提用现值复核，首提把本次实际通过的组织授权交给回执（DEC-1206）。 */
export async function authorizeSubmissionFields(
  tx: Tx,
  deps: OwnerDeps,
  ctx: TenantContext,
  { items, anchors }: Awaited<ReturnType<typeof authorizeSubmissionScope>>,
): Promise<JudgedBasis> {
  const fields = await authorizeSubmissionItemFields(tx, deps, ctx, items);
  const writes = await authorizeStoredOrgFields(tx, deps, ctx, items);
  if (items.length) writes.unshift(judgedWrite(ORG_ADJUSTMENT_OBJECT_CODE, 'update', fields));
  return { objectCode: MODULE_OBJECTS.organization.code, anchors, writes };
}

const ORG_ROW_KEYS = ['name', 'code', 'shortName', 'displayOrder', 'personInChargeId', 'hrbpId'] as const;

/**
 * §6.3 “组织明细”行的提交 / 重提列：明细行写过的**组织对象**字段按新增 / 改组织重判 create / update 写权
 * （F-087-A 〔10〕）。键取终态非空的字段；停用由执行器写 enabled=false。连带行不是用户写的，不计。
 */
async function authorizeStoredOrgFields(tx: Tx, deps: OwnerDeps, ctx: TenantContext, items: readonly OrgItem[]) {
  const writes: JudgedWrite[] = [];
  for (const operation of ['create', 'update'] as const) {
    const rows = items.filter((row) => !row.cascadedFromItemId && (row.adjustType === 1) === (operation === 'create'));
    const keys = new Set<string>(rows.flatMap((row) => ORG_ROW_KEYS.filter((key) => row[key] !== null)));
    if (rows.some((row) => row.parentOrgId ?? row.parentItemId)) keys.add('parent');
    if (rows.some((row) => row.adjustType === 3)) keys.add('enabled');
    const write = await authorizeOrgFields(tx, deps, ctx, operation, [...keys]);
    if (write) writes.push(judgedWrite(write.objectCode, write.operation, write.payload));
  }
  return writes;
}

/**
 * 提交 / 重提全套授权（审批中心重提用）。路由 10 的首次与同键重放把这两步直接写在路由里（F-039 探测器的扫描深度有限），
 * 判的是同样的函数（调动行 authorizeTransferRows 与 authorizePositionAndEstablishmentRows，编制写权复核在后者，P1-2）。
 */
export async function authorizeSubmissionRows(tx: Tx, deps: OwnerDeps, ctx: TenantContext, stored: AdjustmentView) {
  const orgScope = await authorizeSubmissionScope(tx, deps, ctx, stored);
  const partTime = await authorizePartTimeRows(tx, deps, ctx, stored, { submission: true });
  const org = await authorizeSubmissionFields(tx, deps, ctx, orgScope);
  const transfers = await authorizeTransferRows(tx, { ...deps, submission: true }, ctx, stored);
  const details = await authorizePositionAndEstablishmentRows(tx, deps, ctx, stored);
  return wholeReceipt(transfers, partTime, [org, ...details]);
}

/**
 * 首次提交时组织、职位、编制实际判过的依据随回执存下（DEC-1150 ⑥、DEC-1204 ⓐ、DEC-1206）。
 */
export type AuthorizedBasis = readonly JudgedBasis[];

/** 职位、编制两类明细行按“新建”口径逐行重判（§6.3 提交列），返回实际判过的依据；调动行另有 authorizeTransferRows。 */
export async function authorizePositionAndEstablishmentRows(
  tx: Tx,
  deps: OwnerDeps,
  ctx: TenantContext,
  stored: AdjustmentView,
  rebases?: PositionChange[],
): Promise<JudgedBasis[]> {
  const positions = await loadPositions(tx, ctx.tenantId, stored.id);
  const establishments = await loadEstablishments(tx, ctx.tenantId, stored.id);
  const bases: JudgedBasis[] = [];
  for (const after of positions)
    bases.push(await authorizePosition(tx, deps, ctx, stored, { before: null, after }, false, rebases));
  for (const after of establishments)
    bases.push(await authorizeEstablishment(tx, deps, ctx, stored, { before: null, after }));
  return bases;
}

/** 调动、职位、编制和兼职行一并重判；路由 9 整单刷新用。 */
export async function authorizeDetailRows(
  tx: Tx,
  deps: OwnerDeps,
  ctx: TenantContext,
  stored: AdjustmentView,
): Promise<{ receipt: WholeReceipt; rebases: PositionChange[] }> {
  const transfers = await authorizeTransferRows(tx, deps, ctx, stored);
  const partTime = await authorizePartTimeRows(tx, deps, ctx, stored);
  const rebases: PositionChange[] = [];
  const details = await authorizePositionAndEstablishmentRows(tx, deps, ctx, stored, rebases);
  return { receipt: wholeReceipt(transfers, partTime, details), rebases };
}

/** 撤回口径（路由 11、审批中心撤回）：没有按钮，主对象 update + 主体组织与调整范围（同路由 1）。 */
export async function authorizeWithdrawal(tx: Tx, deps: OwnerDeps, ctx: TenantContext, stored: AdjustmentView) {
  const head = { subjectOrgId: stored.approvalSubjectOrgId, rangeOrgIds: stored.adjustmentRange };
  await authorizeWithdraw(tx, deps, ctx, head);
}

/**
 * 审批中心撤回 / 重提的事务内复核（approval/access.ts 的命令守卫调用，首次与重放都经过）：锁申请单（锁序先于实例），
 * 不存在 → 404，再按撤回 / 提交口径判当前权限。
 */
export async function authorizeOwnerOf(
  tx: Tx,
  deps: OwnerDeps,
  ctx: TenantContext,
  adjustmentId: string,
  mode: 'withdraw' | 'resubmit',
  lock = true,
) {
  const stored = await loadAdjustment(tx, ctx.tenantId, adjustmentId, lock);
  if (!stored) throw new AppError('NOT_FOUND', NOT_FOUND);
  const receipt = await (mode === 'withdraw' ? authorizeWithdrawal : authorizeSubmission)(tx, deps, ctx, stored);
  return { revision: stored.revision, receipt };
}

const basisCounts = (bases: AuthorizedBasis) =>
  bases.map((basis) => [basis.anchors.length, ...basis.writes.map((write) => write.fields.length)]);

export function wholeReceipt(transfers: TransferReceipt, partTime: PartTimeReceipt, authorized: AuthorizedBasis) {
  return { transfers, partTime, authorized, counts: basisCounts(authorized) };
}
export type WholeReceipt = ReturnType<typeof wholeReceipt>;

/** 整单刷新回的组织行同时用于复核范围，缺行或漏掉可空的上级、转移目标都要拒绝。 */
const rebaseOrgRows = (items: readonly OrgItem[]) =>
  items.map((row) => [row?.id, row?.targetOrgId, row?.parentOrgId, row?.transferToOrgId]);

export function rebaseReceipt(result: ItemsResult, receipt: WholeReceipt, orgIds: ItemAuthorization['orgIds']) {
  const orgRows = rebaseOrgRows(result.items);
  const rebaseOrgIds = [...new Set(orgIds.filter((id): id is string => Boolean(id)))];
  return { ...result, ...receipt, orgRows, rebaseOrgIds, rebaseOrgCount: rebaseOrgIds.length };
}

const transferKeys = Object.keys(getTableColumns(orgAdjustmentTransferItems));
const positionKeys = Object.keys(getTableColumns(orgAdjustmentPositionItems));

/** DEC-1539：即便分区为空也须有回执。调动行的可空列被删同样会漏掉一次写权判定。 */
export function readWhole(body: unknown, ctx: TenantContext, id: string, route: 'submit' | 'resubmit' | 'rebase') {
  const saved = body as WholeReceipt &
    Partial<AdjustmentView> & {
      adjustmentId?: string;
      items?: readonly OrgItem[];
      orgRows?: ReturnType<typeof rebaseOrgRows>;
      rebaseOrgIds?: string[];
      rebaseOrgCount?: number;
    };
  const { transfers, partTime, authorized } = saved ?? {};
  const invalid = () => new AppError('NOT_FOUND', NOT_FOUND);
  if (partTime?.id !== id || !partTime.effectiveDate || !partTime.approvalSubjectOrgId) throw invalid();
  if (
    route === 'submit' &&
    (saved.id !== id ||
      saved.approvalSubjectOrgId !== partTime.approvalSubjectOrgId ||
      saved.effectiveDate !== partTime.effectiveDate)
  )
    throw invalid();
  if (route === 'rebase') {
    if (saved.adjustmentId !== id || !Array.isArray(saved.items)) throw invalid();
    if (!isDeepStrictEqual(saved.orgRows, rebaseOrgRows(saved.items))) throw invalid();
    const ids = saved.rebaseOrgIds;
    if (!Array.isArray(ids) || ids.length !== saved.rebaseOrgCount || new Set(ids).size !== ids.length) throw invalid();
    if (!ids.every((id) => typeof id === 'string' && isUuid(id))) throw invalid();
  }
  if (!Array.isArray(authorized) || !Array.isArray(saved.counts)) throw invalid();
  if (route !== 'rebase' && authorized[0]?.objectCode !== MODULE_OBJECTS.organization.code) throw invalid();
  for (const basis of authorized) {
    if (!basis?.objectCode || !Array.isArray(basis.anchors) || !Array.isArray(basis.writes)) throw invalid();
    // 整单编制按主对象和编制对象判两次写权，没有单行按钮。职位还判申请单编辑按钮。
    if (basis.objectCode !== MODULE_OBJECTS.organization.code) {
      if (basis.objectCode === MODULE_OBJECTS.jobPosition.code) {
        if (!isDeepStrictEqual(basis.button, [ORG_ADJUSTMENT_OBJECT_CODE, ...HEAD_BUTTONS.update])) throw invalid();
      } else if (basis.objectCode !== MODULE_OBJECTS.establishment.code) throw invalid();
      if (basis.writes.length !== 2 || basis.writes[1]?.objectCode !== basis.objectCode) throw invalid();
    }
    for (const write of basis.writes) {
      if (!write?.objectCode || !write.operation || !Array.isArray(write.fields)) throw invalid();
    }
  }
  if (!isDeepStrictEqual(saved.counts, basisCounts(authorized))) throw invalid();
  const { rows, references, positions } = transfers ?? {};
  if (!Array.isArray(rows) || rows.length !== transfers.count || !Array.isArray(references)) throw invalid();
  if (!Array.isArray(positions) || positions.length !== transfers.positionCount) throw invalid();
  const belongs = (row: { id: string; tenantId: string; adjustmentId: string }, keys: string[]) =>
    row?.id && row.tenantId === ctx.tenantId && row.adjustmentId === id && keys.every((key) => Object.hasOwn(row, key));
  if (!positions.every((row) => belongs(row, positionKeys))) throw invalid();
  if (new Set(positions.map((row) => row.id)).size !== positions.length) throw invalid();
  if (new Set(rows.map((row) => row?.id)).size !== rows.length) throw invalid();
  let index = 0;
  for (const row of rows) {
    if (!belongs(row, transferKeys) || !row.employeeId) throw invalid();
    if (!row.positionItemId) continue;
    const ref = references[index++];
    if (ref?.positionItemId !== row.positionItemId || !positions.some((p) => p.id === row.positionItemId))
      throw invalid();
    if (!Array.isArray(ref.anchors) || ref.anchors.length !== ref.count || !ref.anchors.every(Boolean)) throw invalid();
  }
  if (index !== references.length) throw invalid();
  return saved;
}

/** 兼职回执即使没有兼职行也有首次单头。只取它的判权日期、主体，不能沿用当前单头。 */
export async function rejudgeDetails(
  tx: Tx,
  deps: OwnerDeps,
  ctx: TenantContext,
  current: AdjustmentView,
  saved: WholeReceipt,
) {
  const { effectiveDate, approvalSubjectOrgId } = saved.partTime;
  const view = { ...current, effectiveDate, approvalSubjectOrgId };
  await authorizeItem(tx, deps, ctx, { subjectOrgId: approvalSubjectOrgId, orgIds: [] });
  const org = saved.authorized.filter((basis) => basis.objectCode === MODULE_OBJECTS.organization.code);
  const details = saved.authorized.filter((basis) => !org.includes(basis));
  await rejudgeBases(tx, deps, ctx, view, org);
  await rejudgeTransfers(tx, deps, ctx, view, saved.transfers);
  await rejudgeBases(tx, deps, ctx, view, details);
}

export async function replayResubmit(
  tx: Tx,
  deps: OwnerDeps,
  ctx: TenantContext,
  instance: { id: string; businessId: string },
  body: unknown,
) {
  const id = instance.businessId;
  const saved = readWhole(body, ctx, id, 'resubmit');
  if ((body as { instanceId?: string }).instanceId !== instance.id) throw new AppError('NOT_FOUND', NOT_FOUND);
  const current = await loadAdjustment(tx, ctx.tenantId, id);
  if (!current) throw new AppError('NOT_FOUND', NOT_FOUND);
  await asAdjustmentMissing(() => orgScopeAuthorizer(deps, ctx)(tx, saved.authorized[0]!.anchors));
  await authorizePartTimeRows(tx, deps, ctx, { id, saved: saved.partTime }, { submission: true });
  await rejudgeDetails(tx, deps, ctx, current, saved);
}
