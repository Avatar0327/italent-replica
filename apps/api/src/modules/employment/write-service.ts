import {
  employeePositionApplicability,
  employeePositionForChecks,
  isEmployeeTransfer,
  POSITION_FIELD,
} from '../transfer/employee-position.js';
import { validateProvinceCode } from '../insurance/province-code.js';
import { createPendingEntryCase } from './entry-case.js';
import { applyInternSeniority } from './intern-seniority.js';
import { applyRehireSeniority } from './rehire-seniority.js';
import { assertRegularizationApplication } from './regularization-eligibility.js';
import { exitDateChange, lockExitForEdit, rescheduleExit, type RescheduleOptions } from './exit-reschedule.js';
import { carryEstablishment } from '../establishment/carried-transfer.js';
import { reconcileCompletion, openCompletion } from '../transfer/completion.js';
import { queueTransferLinkage, validateTransferSubordinates } from './transfer-linkage.js';
import { lockTransferParticipants } from './transfer-locks.js';
import { assertEstablishmentCapacity, type EstablishmentWarning } from './activation-checks.js';
import { saveAddedPendingEntryData } from './entry-pending-contract.js';
import { saveCreatedProbation } from './entry-probation.js';
import { assertProbationProcessesIdle } from './probation-guard.js';
import { assertNotBlacklisted } from './blacklist.js';
import { assertNotPausedByOrgAdjustment } from '../org-adjustment/pause.js';
import { personnelHooks } from './personnel-hooks.js';
import { employeeStatusHooks } from './status-hooks.js';
import {
  entryStatusFor,
  inheritedStatus,
  propagateEmployeeStatus,
  type EntryOptions,
  type VersionStatus,
} from './employee-status.js';
import { randomUUID } from 'node:crypto';
import { sql, type Tx } from '@italent/db';
import type { SQL } from 'drizzle-orm';
import { changedInputFields, clearedTransferFields, resolveCycleEmployType, tenantLocalDate } from '@italent/domain';
import { SYSTEM_USER_ID } from '../../system-actor.js';
import { AppError } from '../../errors.js';
import { readEmploymentSettings } from './configuration.js';
import { auditEmployment, requireScopedEmploymentObject } from './context.js';
import { assertNotBeforeCurrentCycle } from './cycles.js';
import {
  hasPendingRetirement,
  RETIRE_REHIRE_REQUIRES_RETIREMENT,
  sequencePredecessorKind,
} from './retire-rehire-eligibility.js';
import { alignApprovedRehire, bindRehireRetirement, retirementChanged } from './retire-rehire-waiting.js';
import { EXIT_GATE_PASS, isExitKind, requireExitGate } from './exit-gate.js';
import { assertInternRegularizationEligible, resolveInFlightRegularization } from './intern-eligibility.js';
import { forwardUpdateEmployment } from './forward-update.js';
import type { ForwardValues } from './forward-rules.js';
import { emptyPresetFields } from './types.js';
import {
  INHERITED_FIELDS,
  normalizeBusinessPatch,
  normalizeEmploymentInput,
  rejectPlaceRegionInput,
} from './fields.js';
import {
  prepareInheritance,
  prepareEmploymentPatch,
  resolveEffectiveInheritance,
  resolveReopenedFields,
  type PreparedFormInheritance,
  type EffectiveInheritancePoint,
  type PreparedInheritance,
} from './inheritance.js';
import { findPredecessor, loadEmploymentBusiness } from './read-model.js';
import {
  bumpEmploymentBusiness,
  bumpEmploymentEmployee,
  insertEmploymentRow,
  lockEmploymentEmployee,
  rowsOf,
  type EmploymentPayloadRow,
  type LockedEmploymentBusiness,
} from './record-store.js';
import { newRecordReporting, validateNewEmploymentReferences, type ReportingCheck } from './references.js';
import { windowBefore } from './reporting-cycle.js';
import { assertRequiredTransferFields } from '../transfer/required-fields.js';
import { requireEmployeeTransferBusiness } from '../transfer/employee-policy.js';
import {
  employmentTimelineNeighbors,
  insertEmploymentTimeline,
  timelinePosition,
  type TimelinePosition,
} from './timeline.js';
import {
  type BusinessKind,
  type ChangeType,
  type EmployType,
  type EmploymentBusiness,
  type EmploymentBusinessInput,
  type EmploymentBusinessPatch,
  type EmploymentContext,
  type EmploymentRecord,
  type NormalizedEmploymentInput,
  type PresetFields,
} from './types.js';
import { queueExitAccount } from './exit-account-store.js';
import {
  applySettledFields,
  appendPayloadFieldOrigins,
  discardedFormFields,
  endDiscardedFormOverrides,
  fieldOriginEditor,
  formFieldOrigins,
  originActorKind,
} from './field-origin-write.js';
import {
  FIELD_NOT_APPLICABLE,
  applicabilityOf,
  settleFieldValues,
  type PositionApplicability,
  type FieldOriginDraft,
} from './field-origin-store.js';

export const NEW_CYCLE_KINDS: readonly BusinessKind[] = ['hire', 'rehire', 'retire_rehire'];

interface EmploymentCycleRow {
  id: string;
  entryDate: string;
  entryType: BusinessKind;
  employType: EmployType;
}

interface SelectedEmploymentCycle {
  cycle: EmploymentCycleRow;
  predecessor: EmploymentRecord | null;
}

export interface CreateEmploymentOptions {
  /** §4.4.3：只有服务端联动端口可把构造的字段标成系统输入。 */
  readonly systemInput?: true;
  /** F-140 替代复制已校验快照；恢复段与整体 ΔO / ΔP 在改期编排中重验。 */
  readonly rescheduledExit?: true;
  readonly withEstablishment?: boolean;
  readonly forwardUpdate?: boolean;
  readonly forwardTrigger?: 'import';
  /** 变动类型只由可信的系统联动传入（如职位变更同步直线经理，F-006），不开放给请求体。 */
  readonly changeType?: ChangeType;
  /** R2-T08 §8.3：已审批的组织调整产物只豁免人工直接调动开关。 */
  readonly fromOrgAdjustment?: true;
  /** F-006 系统派生，不能由请求体指定。 */
  readonly positionManagerDerivation?: boolean;
  readonly establishmentWarnings?: EstablishmentWarning[];
  /** F-022 入职写入端口（R2-T01 接线）：添加待入职、是否有试用期；不开放给请求体。 */
  readonly entry?: EntryOptions;
  readonly replacingPendingEntry?: true;
  /** F-363：待入职改期 / 编辑重建时的锁内旧用工形式，仅服务端传入。 */
  readonly retainedEmploymentForm?: string | null;
  /** 离职创建须经 exit-application.ts 的门禁（R2-T03 §4A）；只有它持有这个凭证。 */
  readonly exitPass?: typeof EXIT_GATE_PASS;
  /**
   * 试用期考核审批完成时按转正意见生成转正记录（BE-15b1，PB-R4 / R5）：这是审批结果的落地、不是新发起，
   * 不再判 PB-R9 互斥（考核自己正是在审批中的那一个）。只由考核审批回调传入，不开放给请求体。
   */
  readonly generatedByAssessment?: true;
  /**
   * 历史离职导入的入职段（F-139a 设计 §4.3）：部门可用性按 [入职日, until) 有终点校验；
   * 只有导入服务传，配 ctx.trustedExit = 'import'。
   * 编制不在这里判（普通 hire 的 kind 过滤保持不变），由导入服务在第 1 步统一评估。
   */
  readonly importedTenure?: { readonly until: string };
}

export async function createEmploymentBusiness(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  input: EmploymentBusinessInput,
  options: CreateEmploymentOptions = {},
): Promise<EmploymentBusiness> {
  const normalized = normalizeEmploymentInput(ctx, input);
  // 离职与退休同门禁（R2-T04 §1.2）：不再有不带下游（预减 / 作废 / 合同 / 转交）的当场落地退休
  if (isExitKind(normalized.kind) && !ctx.trustedExit && options.exitPass !== EXIT_GATE_PASS)
    throw new AppError('FORBIDDEN', '离职 / 退休业务须经离职门禁创建', { reason: 'EXIT_GATE_REQUIRED' });
  // 经门禁的直接离职先存 approved；生效由 createExitApplication 写完扩展行后调用 activateIfDue（§5.3）；
  // 导入的离职段同样先存 approved，导入服务随后写 effective 并落地（F-139a 设计 §6 第 4～5 步）
  const importedLeave = ctx.trustedExit === 'import' && isExitKind(normalized.kind);
  const gatedDirect = (options.exitPass === EXIT_GATE_PASS || importedLeave) && normalized.mode === 'direct';
  if (normalized.kind === 'transfer')
    await lockTransferParticipants(tx, ctx, employeeId, normalized.fields.addedSubordinateIds ?? []);
  const employee = await lockEmploymentEmployee(tx, ctx, employeeId, ctx.expectedRevision);
  await assertNotBeforeCurrentCycle(tx, ctx, employee.id, normalized);
  await assertBusinessSequence(tx, ctx, employee.id, normalized);
  await resolveInFlightRegularization(tx, ctx, employee, normalized);
  assertEmployTypeUsage(normalized);
  await assertDirectTransferAllowed(tx, ctx, employee.id, normalized, options.fromOrgAdjustment);
  await assertDirectRegularizationIdle(tx, ctx, employee.id, normalized, options);
  const selected = NEW_CYCLE_KINDS.includes(normalized.kind)
    ? undefined
    : await selectEmploymentCycle(tx, ctx, employee.id, normalized);
  const inherited = await prepareInheritance(tx, ctx, {
    ...normalized,
    employeeId: employee.id,
    staffId: selected?.cycle.id,
    retainedEmploymentForm: options.retainedEmploymentForm,
  });
  const creation = await prepareCreatedPayload(tx, ctx, employee.id, normalized, selected, options, inherited);
  const { prepared, checks, settled, actor } = creation;
  await validatePreparedEmployment(
    tx,
    ctx,
    employee.id,
    normalized.kind,
    prepared,
    checks,
    undefined,
    (options.rescheduledExit === true && normalized.kind === 'leave') || importedLeave,
    options.importedTenure?.until,
  );
  await validateProvinceCode(tx, normalized.fields.placeRegionCode, 'placeRegionCode');
  const id = await initializeEmploymentBusiness(
    tx,
    ctx,
    employee.id,
    normalized,
    selected?.predecessor?.fields ?? {},
    checks.effectiveFields,
    options,
  );
  // DEC-569：黑名单人员不允许再入职——新周期入职类（含添加待入职、改期重建）保存时拦截，放在编制校验之后
  // （原站先过编制超编确认、确认后才报黑名单）；命中即整笔回滚，不生成待入职记录
  if (NEW_CYCLE_KINDS.includes(normalized.kind)) await assertNotBlacklisted(tx, ctx, employee.id);
  // F-188：待入职阶段的“是否有试用期”随记录落库（改期 / 编辑换日期替换记录时由 entry-actions 带到这里）
  // F-194：同时生成待入职合同（起始日 = 计划入职日期、终止日为空）；Offer 同步生成待入职（BE-14）走同一通道
  const pendingAudit = await saveEntryExtras(tx, ctx, employee.id, id, normalized, options);
  const origins = settled?.origins ?? formFieldOrigins(prepared, normalized, { businessId: id, actor });
  const payload = await appendEmploymentPayload(tx, ctx, employee.id, id, normalized, prepared, {
    selectedStaffId: selected?.cycle.id,
    changeType: options.changeType ?? defaultChangeType(normalized.kind),
    status: entryStatusFor(normalized.kind, options.entry),
    recordId: normalized.mode === 'direct' && !gatedDirect ? id : undefined,
    origins,
  });
  const business = initialBusiness(employee, payload, gatedDirect);
  if (normalized.mode === 'direct' && !gatedDirect)
    await materializeEmploymentRecord(tx, ctx, business, withImportedUntil(options));
  await appendEmploymentState(tx, ctx, business, business.state);
  if (options.entry?.pendingEntry && !options.replacingPendingEntry && NEW_CYCLE_KINDS.includes(normalized.kind))
    await createPendingEntryCase(tx, ctx, employeeId, id, normalized.effectiveDate);
  await bindRehireRetirement(tx, ctx, business);
  await bumpEmploymentEmployee(tx, ctx, employee);
  // 待入职试用期、待入职合同是字段级变更（DEC-019），随创建进同一条审计（F-188 / F-194）
  const created = { ...payloadAudit(payload), ...pendingAudit };
  await auditEmployment(tx, ctx, 'employment.business.create', 'employment-business', id, null, created);
  return requireSavedBusiness(tx, ctx, id);
}

async function prepareCreatedPayload(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  normalized: NormalizedEmploymentInput,
  selected: SelectedEmploymentCycle | undefined,
  options: CreateEmploymentOptions,
  inherited: PreparedFormInheritance,
) {
  const initial = options.positionManagerDerivation ? withPositionManagerDerivation(inherited) : inherited;
  const actor = originActorKind(ctx, { employeeId, selfServiceEmployeeId: ctx.selfServiceEmployeeId }, options);
  const positionApplies =
    normalized.kind === 'transfer' && ctx.selfServiceEmployeeId === employeeId
      ? employeePositionApplicability(tx, ctx, normalized.effectiveDate)
      : undefined;
  const pending = positionApplies ? formFieldOrigins(initial, normalized, { actor }) : undefined;
  const settled = positionApplies
    ? await settleFieldValues(tx, ctx, undefined, initial, { pending, positionApplies })
    : undefined;
  const prepared = settled ? applySettledFields(initial, settled) : initial;
  const checks = await prepareEmploymentChecks(
    tx,
    ctx,
    prepared,
    selected,
    { positionApplies, pending },
    normalized.fields.positionId,
  );
  return { prepared, checks, settled, actor } as const;
}

interface PreparedChecks {
  readonly effectiveFields: PresetFields;
  readonly referenceFields?: PresetFields;
}

async function prepareEmploymentChecks(
  tx: Tx,
  ctx: EmploymentContext,
  prepared: PreparedInheritance,
  selected: SelectedEmploymentCycle | undefined,
  source: Omit<LandingCandidate, 'prepared'>,
  requestedPosition?: PresetFields['positionId'],
): Promise<PreparedChecks> {
  const predecessor = { staffId: selected?.cycle.id ?? '', predecessor: selected?.predecessor ?? null };
  if (source.positionApplies && prepared.deferredFieldCodes.includes('preset:departmentId')) {
    // 部门待定只影响保存载荷。引用校验按前驱解析后的归属检查，当前请求点名的职位仍严格校验。
    const { fields } = await projectLanding(tx, ctx, { ...source, prepared }, predecessor);
    return {
      effectiveFields: fields,
      referenceFields: {
        ...prepared.fields,
        departmentId: fields.departmentId,
        positionId: requestedPosition === undefined ? fields.positionId : requestedPosition,
      },
    };
  }
  const { fields } = await resolveEffectiveInheritance(tx, ctx, prepared, predecessor);
  return { effectiveFields: await employeePositionForChecks(fields, source.positionApplies) };
}

// 29 PB-R9：直接转正即“提交”，有转正流程在审批中时拒绝；申请在提交时判（transitions.ts）
async function assertDirectRegularizationIdle(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  input: NormalizedEmploymentInput,
  options: CreateEmploymentOptions,
) {
  if (input.kind === 'regularization' && input.mode === 'direct' && !options.generatedByAssessment)
    await assertProbationProcessesIdle(tx, ctx, { employeeId, action: 'regularize' });
}

/** 导入入职段落地时把有终点带给部门可用性校验（设计 §4.3）；普通入职原样透传。 */
function withImportedUntil(options: CreateEmploymentOptions) {
  return options.importedTenure ? { ...options, importedUntil: options.importedTenure.until } : options;
}

/**
 * 待入职合同 + 试用期随创建落库；历史离职导入两者都不生成（设计 §6 第 3 步）。
 * BE-3：入职 / 实习转正带了是否有试用期时写试用期版本链（entry-probation.ts；申请的开始日到生效时再定）。
 */
async function saveEntryExtras(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  businessId: string,
  normalized: NormalizedEmploymentInput,
  options: CreateEmploymentOptions,
) {
  if (options.importedTenure) return {};
  const pendingAudit = await saveAddedPendingEntryData(tx, ctx, employeeId, businessId, normalized, options.entry);
  await saveCreatedProbation(tx, ctx, employeeId, businessId, normalized, options.entry);
  return pendingAudit;
}

/**
 * 新周期入职类业务的创建前干跑（只读）：与 createEmploymentBusiness 同一条继承 → 引用 / 部门可用性 / 必填校验，不写任何数据。
 * 退休同时返聘在创建时用它提前暴露返聘部门 / 职位 / 引用问题（R2-T04 §8.2）；生效时的权威校验仍在 createEmploymentBusiness 里。
 */
export async function validateNewCycleEmployment(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  input: NormalizedEmploymentInput,
): Promise<void> {
  if (!NEW_CYCLE_KINDS.includes(input.kind)) throw new AppError('VALIDATION_FAILED', '只有入职类业务可以干跑');
  const prepared = await prepareInheritance(tx, ctx, { ...input, employeeId, staffId: undefined });
  const effective = await resolveEffectiveInheritance(tx, ctx, prepared, { staffId: '', predecessor: null });
  await validatePreparedEmployment(tx, ctx, employeeId, input.kind, prepared, { effectiveFields: effective.fields });
}

/** 初始业务头纯装配；继承与引用门禁仍在创建入口直接调用，保留 F-039 的强制调用点。 */
function initialBusiness(
  employee: LockedEmploymentBusiness['employee'],
  payload: EmploymentPayloadRow,
  gatedDirect: boolean,
): LockedEmploymentBusiness {
  const directState = gatedDirect ? 'approved' : 'effective';
  return {
    id: payload.businessId,
    employeeId: employee.id,
    revision: 1,
    employee,
    payload,
    state: payload.mode === 'direct' ? directState : 'draft',
    eventNo: 0,
  };
}

/** 实习转正（直接或申请）的变动类型固定为“实习转正”（R2f B41；31 Q-M0-122 ④ 实习转正中的异动类型）。 */
function defaultChangeType(kind: BusinessKind): ChangeType | undefined {
  return kind === 'intern_regularization' ? 'intern_regularization' : undefined;
}

/** F-006：职位变更同步直线经理时，在表单快照里记下派生规则。 */
function withPositionManagerDerivation(prepared: PreparedFormInheritance): PreparedFormInheritance {
  return {
    ...prepared,
    formSnapshot: {
      ...prepared.formSnapshot,
      fieldDerivations: [
        ...(prepared.formSnapshot.fieldDerivations ?? []),
        { rule: 'position-manager', referenceId: prepared.fields.positionId },
      ],
    },
  };
}

async function initializeEmploymentBusiness(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  normalized: NormalizedEmploymentInput,
  source: Partial<PresetFields>,
  fields: PresetFields,
  options: CreateEmploymentOptions,
) {
  const id = randomUUID();
  await insertEmploymentRow(tx, 'employment_business_objects', {
    id,
    tenantId: ctx.tenantId,
    employeeId: employeeId,
    revision: 1,
    createdAt: ctx.now.toISOString(),
  });
  if (options.withEstablishment && normalized.kind === 'transfer')
    await carryEstablishment(tx, ctx, id, normalized.effectiveDate, source, fields);
  await assertEstablishmentCapacity(
    tx,
    ctx,
    {
      businessId: id,
      employeeId: employeeId,
      kind: normalized.kind,
      effectiveDate: normalized.effectiveDate,
      fields: fields,
      departmentId: fields.departmentId,
      positionId: fields.positionId,
      // 导入选“不向后更新”时其后组织调整不随之改写，控编不模拟该传播（S1-P2-04）。
      propagates: options.forwardUpdate !== false,
    },
    options.establishmentWarnings,
  );
  return id;
}

async function replanEditableExit(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  patch: EmploymentBusinessPatch,
  options: RescheduleOptions,
) {
  // 通用入口只放开草稿 / 驳回，以及审批中心授权的在审编辑；approved 只能走离职专用入口。
  if (
    business.payload.kind === 'leave' &&
    (['draft', 'rejected'].includes(business.state) || (business.state === 'in_review' && options.approvalEdit)) &&
    (await exitDateChange(tx, ctx, business, patch))
  ) {
    await rescheduleExit(tx, ctx, business, patch, options);
    const { lastWorkDate: _last, effectiveDate: _effective, ...remaining } = patch;
    return Object.keys(remaining).length ? remaining : null;
  }
  return patch;
}

async function requireUnchangedExitDates(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  patch: EmploymentBusinessPatch,
  options: RescheduleOptions,
) {
  // 未开放的离职入口与退休日期保留原拒绝（F-140b1 / DEC-687）。
  if (isExitKind(business.payload.kind))
    await requireExitGate(tx, ctx, 'update', {
      employeeId: business.employeeId,
      business,
      patch,
      approvalEdit: options.approvalEdit === true,
    });
}

interface EditedPayloadInput {
  readonly business: LockedEmploymentBusiness;
  readonly normalized: NormalizedEmploymentInput;
  readonly patch: EmploymentBusinessPatch;
  readonly selected: Awaited<ReturnType<typeof selectEmploymentCycle>> | undefined;
  readonly options: RescheduleOptions;
  readonly requestFields: ReadonlySet<string>;
  readonly employeeTransfer: boolean;
  readonly approvalPositionClear: boolean;
}

/**
 * 修改草稿的候选态：先重推继承、写来源草稿，再按适用性判定已有值（F-036 §4.6），最后解析有效值供校验。
 * 判定必须在校验之前：职位不再属于新部门时，要先退成空值，校验才不会拿旧职位去比新部门。
 */
async function prepareEditedPayload(tx: Tx, ctx: EmploymentContext, input: EditedPayloadInput) {
  const { business, normalized, patch, selected, options, requestFields, employeeTransfer, approvalPositionClear } =
    input;
  const before = business.payload;
  const patched = await prepareEmploymentPatch(
    tx,
    ctx,
    {
      ...normalized,
      employeeId: business.employeeId,
      staffId: selected?.cycle.id,
      requestFieldCodes: requestFields,
      ...(employeeTransfer && options.approvalEdit ? { approvalPositionEdit: true } : {}),
    },
    before,
  );
  const actor = await fieldOriginEditor(tx, ctx, before, options);
  const positionApplies = employeeTransfer ? employeePositionApplicability(tx, ctx, patched.effectiveDate) : undefined;
  const drafts = formFieldOrigins(patched, normalized, { request: patch, businessId: business.id, before, actor });
  if (approvalPositionClear) drafts.push({ fieldCode: POSITION_FIELD, originKind: 'approval-edit', value: null });
  await endDiscardedFormOverrides(tx, ctx, before, patched, discardedFormFields(patch.fields), drafts);
  // 本次请求自己输入的新值不判（由校验把关）；同值回传不算新输入，照常按适用性判（DEC-977）。
  const settled = await settleFieldValues(
    tx,
    ctx,
    business.id,
    { fields: patched.fields, deferredFieldCodes: patched.deferredFieldCodes },
    {
      pending: drafts,
      positionApplies,
    },
  );
  const prepared = applySettledFields(patched, settled);
  const checks = await prepareEmploymentChecks(
    tx,
    ctx,
    prepared,
    selected,
    { businessId: business.id, pending: drafts, positionApplies },
    patch.fields?.positionId,
  );
  return { prepared, checks, settled };
}

export async function updateEmploymentBusiness(
  tx: Tx,
  ctx: EmploymentContext,
  id: string,
  input: EmploymentBusinessPatch,
  options: RescheduleOptions = {},
): Promise<EmploymentBusiness> {
  const { pendingTransferAck, confirmed, ...businessPatch } = normalizeBusinessPatch(input);
  const business = await lockExitForEdit(tx, ctx, id);
  // 员工自助单据上同值的职位、职务、职级、序列不算本次输入（DEC-950），其后一律用扣完之后的这份。
  const current = (await requireEmployeeTransferBusiness(tx, ctx, id, businessPatch)) ?? businessPatch;
  if (isExitKind(business.payload.kind) || ctx.managerTransfer) rejectPlaceRegionInput(current.fields);
  const remaining = await replanEditableExit(tx, ctx, business, current, {
    pendingTransferAck,
    confirmed,
    ...options,
  });
  if (remaining === null) return requireSavedBusiness(tx, ctx, id);
  await requireUnchangedExitDates(tx, ctx, business, remaining, options);
  // DEC-053：被驳回的申请可在同一单上修改后重提；审批中修改由审批中心按节点可编辑字段放行（REQ-APV-003 R2）。
  if (business.payload.mode !== 'application' || !['draft', 'in_review', 'rejected'].includes(business.state))
    throw new AppError('CONFLICT', '只有草稿、审批中或被驳回的申请可以修改', { reason: 'PAYLOAD_IMMUTABLE' });
  // 审批中的单据只能由审批中心按当前节点的可编辑字段修改，业务端修改一律 409（PR #35 第二轮清单 1）。
  if (business.state === 'in_review' && !options.approvalEdit) {
    throw new AppError('CONFLICT', '审批中的申请只能由当前审批节点修改', { reason: 'APPROVAL_IN_PROGRESS' });
  }
  const before = business.payload;
  const change = await prepareEmployeeAwarePatch(tx, ctx, before, remaining, options);
  const { normalized } = change;
  await assertRegularizationApplication(tx, ctx, business, normalized);
  await assertNotBeforeCurrentCycle(tx, ctx, business.employeeId, normalized);
  await assertBusinessSequence(tx, ctx, business.employeeId, normalized);
  assertEmployTypeUsage(normalized);
  // 申请保持创建时所在的周期；改期落到别的周期须另起申请。
  const selected = NEW_CYCLE_KINDS.includes(normalized.kind)
    ? undefined
    : await selectEmploymentCycle(tx, ctx, business.employeeId, {
        effectiveDate: normalized.effectiveDate,
        expectedStaffId: before.selectedStaffId,
      });
  const { prepared, checks, settled } = await prepareEditedPayload(tx, ctx, {
    ...change,
    business,
    selected,
    options,
  });
  await validatePreparedEmployment(tx, ctx, business.employeeId, normalized.kind, prepared, checks, business);
  const { effectiveFields } = checks;
  await validateProvinceCode(tx, remaining.fields?.placeRegionCode, 'placeRegionCode');
  await assertEstablishmentCapacity(tx, ctx, {
    businessId: id,
    employeeId: business.employeeId,
    kind: normalized.kind,
    effectiveDate: normalized.effectiveDate,
    fields: effectiveFields,
    departmentId: effectiveFields.departmentId,
    positionId: effectiveFields.positionId,
  });
  await bumpEmploymentBusiness(tx, ctx, business);
  business.payload = await appendEmploymentPayload(tx, ctx, business.employeeId, id, normalized, prepared, {
    previous: before,
    selectedStaffId: selected?.cycle.id,
    changeType: before.changeType ?? undefined,
    // 改期后按新生效日的前一条重新确定继承的人员状态（PR #93 首审 P2-1），不沿用原日期下的值
    status: inheritedStatus(normalized.kind, selected?.predecessor ?? null),
    origins: settled.origins,
  });
  await bindRehireRetirement(tx, ctx, business);
  // 申请修改是人工意图：事件绑定新载荷版本，迟到重建据此把它当作新的初始输入（R6-P2-01）。
  await auditEmployment(
    tx,
    ctx,
    'employment.business.payload.append',
    'employment-business',
    id,
    payloadAudit(before),
    payloadAudit(business.payload),
    business.payload.id,
  );
  return requireSavedBusiness(tx, ctx, id);
}

async function prepareEmployeeAwarePatch(
  tx: Tx,
  ctx: EmploymentContext,
  before: EmploymentPayloadRow,
  remaining: EmploymentBusinessPatch,
  options: RescheduleOptions,
) {
  const employeeTransfer = before.kind === 'transfer' && (await isEmployeeTransfer(tx, ctx, before.businessId));
  // 待定在载荷里也显示为空，但审批节点显式清空须覆盖落地时的继承策略（F-036 §5.3）。
  const approvalPositionClear =
    employeeTransfer &&
    options.approvalEdit === true &&
    remaining.fields?.positionId === null &&
    before.deferredFieldCodes.includes(POSITION_FIELD);
  return {
    ...normalizePatchedInput(ctx, before, remaining, approvalPositionClear),
    employeeTransfer,
    approvalPositionClear,
  };
}

function omitUnchangedInheritedFields(
  before: EmploymentPayloadRow,
  patch: EmploymentBusinessPatch,
): EmploymentBusinessPatch {
  const { startsNewCycle, fieldModes, excludedAutofillFields, customInheritance } = before.formSnapshot;
  if (startsNewCycle) return patch;
  // DEC-977：同值重提不构成覆盖，改期时由 DEC-041 重新取前驱。
  const entered = new Set([...before.explicitFieldCodes, ...changedInputFields(before, patch)]);
  // F-605 §2：即使当前载荷尚未解析而呈 NULL，显式清空也要阻止生效时再沿用前驱。
  if (patch.fields?.placeRegionCode === null) entered.add('preset:placeRegionCode');
  const unchangedEditable = (code: string) => fieldModes[code] === 'editable' && !entered.has(code);
  const fields = { ...patch.fields };
  for (const field of INHERITED_FIELDS) {
    if (!excludedAutofillFields?.includes(field) && unchangedEditable(`preset:${field}`)) delete fields[field];
  }
  const customFields = { ...patch.customFields };
  for (const id of Object.keys(customFields)) {
    if (customInheritance[id] && Object.hasOwn(before.customFields, id) && unchangedEditable(`custom:${id}`))
      delete customFields[id];
  }
  return { ...patch, fields, customFields };
}

export function normalizePatchedInput(
  ctx: EmploymentContext,
  before: EmploymentPayloadRow,
  input: EmploymentBusinessPatch,
  approvalPositionClear = false,
) {
  const candidate = omitUnchangedInheritedFields(before, input);
  const patch = approvalPositionClear ? { ...candidate, fields: { ...candidate.fields, positionId: null } } : candidate;
  const fields: Partial<Record<keyof typeof before.fields, unknown>> = Object.fromEntries(
    before.explicitFieldCodes
      .filter((code) => code.startsWith('preset:'))
      .map((code) => {
        const field = code.slice('preset:'.length) as keyof typeof before.fields;
        return [field, before.fields[field]];
      }),
  );
  for (const field of discardedFormFields(patch.fields)) delete fields[field];
  const customFields = Object.fromEntries(
    before.explicitFieldCodes
      .filter((code) => code.startsWith('custom:'))
      .map((code) => [code.slice('custom:'.length), before.customFields[code.slice('custom:'.length)] ?? null]),
  );
  const lastWorkDate = patch.lastWorkDate === undefined ? before.lastWorkDate : patch.lastWorkDate;
  // 修改最后工作日时重新推导 D+1；客户端另填生效日仍由统一校验拒绝矛盾值。
  const effectiveDate = patch.effectiveDate ?? (patch.lastWorkDate === undefined ? before.effectiveDate : undefined);
  const normalized = normalizeEmploymentInput(ctx, {
    kind: before.kind,
    mode: before.mode,
    formId: before.formId,
    effectiveDate,
    lastWorkDate,
    fields: { ...fields, ...patch.fields },
    customFields: { ...customFields, ...patch.customFields },
  });
  // F-036 S4：候选态（normalized）= 沿用的覆盖值 + 本次请求。requestFields 是“本次输入”的唯一来源（DEC-431①）：
  // 沿用的值当时已校验过，也可能由向后更新、序列同步这类系统写入而来，不能再受“当前表单是否允许编辑”约束，
  // 也不能触发派生；这两处都改读它，不再各自从候选的键集合里猜。
  const requestFields = new Set([
    ...Object.keys(patch.fields ?? {}).map((field) => `preset:${field}`),
    ...Object.keys(patch.customFields ?? {}).map((id) => `custom:${id}`),
  ]);
  return { normalized, patch, requestFields };
}

function assertEmployTypeUsage(input: Pick<NormalizedEmploymentInput, 'kind' | 'fields'>): void {
  if (!NEW_CYCLE_KINDS.includes(input.kind) && Object.prototype.hasOwnProperty.call(input.fields, 'employType')) {
    throw new AppError('VALIDATION_FAILED', '非入职类业务不能设置人员类别', { reason: 'EMPLOY_TYPE_NOT_ALLOWED' });
  }
}

/** 生效日当天及以前最后一条（同日取最后一次操作，DEC-108）决定本业务能否接在其后。 */
export async function assertBusinessSequence(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  input: Pick<NormalizedEmploymentInput, 'kind' | 'effectiveDate' | 'mode'>,
  beforeOrder?: number,
): Promise<void> {
  // 落地时按实际插入点判断前一条（同日插到中间时不是当日最后一条，DEC-108）。
  const previous = await sequencePredecessorKind(tx, ctx.tenantId, employeeId, input.effectiveDate, beforeOrder);
  const reason = sequenceViolation(previous, input.kind);
  // DEC-675：只放宽申请发起 / 改期 / 预览；物化传入真实插入点，直接方式也保持严格。
  if (
    reason === RETIRE_REHIRE_REQUIRES_RETIREMENT &&
    input.mode === 'application' &&
    beforeOrder === undefined &&
    (await hasPendingRetirement(tx, ctx.tenantId, employeeId, input.effectiveDate))
  )
    return;
  if (reason === RETIRE_REHIRE_REQUIRES_RETIREMENT)
    throw new AppError('CONFLICT', '须先发起退休，返聘日须晚于退休日；直接方式须等待退休生效', { reason });
  if (reason) throw new AppError('CONFLICT', '任职业务前后顺序不合法', { reason });
  // 实习转正另看插入点之后与前驱身份（F-215）：新增、申请改期、落地（审批通过后到期生效记生效失败，DEC-052）都经这里
  await assertInternRegularizationEligible(tx, ctx, employeeId, input);
}

/** 时间轴上满足 bound 的最后一条任职记录的业务类型（同日取最后一次操作，DEC-108）；默认不限日期 = 员工当前最新一条。 */
export async function latestTimelineRecord(
  tx: Tx,
  tenantId: string,
  employeeId: string,
  bound: SQL = sql`true`,
): Promise<{ kind: BusinessKind } | undefined> {
  const [latest] = rowsOf<{ kind: BusinessKind }>(
    await tx.execute(sql`
    SELECT r.kind FROM employment_timeline t
    JOIN employment_records r ON r.tenant_id=t.tenant_id AND r.id=t.record_id
    WHERE t.tenant_id=${tenantId} AND t.employee_id=${employeeId}::uuid AND ${bound}
    ORDER BY t.start_date DESC, t.sort_order DESC LIMIT 1
  `),
  );
  return latest;
}

/** 前一条为 previous 时能否接 kind：终止任职后只能开新周期，在职时不能再入职（`07` §2、DEC-077）。 */
export function sequenceViolation(previous: BusinessKind | undefined, kind: BusinessKind): string | undefined {
  const terminal = previous !== undefined && ['leave', 'retirement'].includes(previous);
  if (kind === 'hire' && previous && !terminal) return 'EMPLOYEE_ALREADY_EMPLOYED';
  if (kind === 'rehire' && previous !== 'leave') return 'REHIRE_REQUIRES_LEAVE';
  if (kind === 'retire_rehire' && previous !== 'retirement') return RETIRE_REHIRE_REQUIRES_RETIREMENT;
  if (!NEW_CYCLE_KINDS.includes(kind) && (!previous || terminal)) return 'ACTIVE_EMPLOYMENT_REQUIRED';
  return undefined;
}

/**
 * 插到当日中间时，原位置上的那条（随后后移）将以新记录为前一条，也须合法：例如离职申请插到同日直接调动之前
 * 会形成“离职 → 同周期调动”（PR #53 P2-R2-2）。不合法时整条拒绝，定时生效据此记生效失败（DEC-052）。
 */
async function assertSuccessorSequence(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  kind: BusinessKind,
  position: TimelinePosition,
): Promise<void> {
  if (!position.shifted) return;
  const [successor] = rowsOf<{ kind: BusinessKind }>(
    await tx.execute(sql`
    SELECT r.kind FROM employment_timeline t
    JOIN employment_records r ON r.tenant_id=t.tenant_id AND r.id=t.record_id
    WHERE t.tenant_id=${ctx.tenantId} AND t.employee_id=${employeeId}::uuid
      AND t.start_date=${position.date}::date AND t.sort_order=${position.order}
  `),
  );
  // 离职设计 §5.8（退休同，R2-T04 §4.1）：离职 / 退休之后紧跟已落地的调动（未来直接调动 / 同日迟到落地、
  // 按 C-3 排在其后）放行，落地后由 detachFutureTransfers 摘下该调动的时间轴行，离职 / 退休照常生效
  if (isExitKind(kind) && successor?.kind === 'transfer') return;
  const reason = successor && sequenceViolation(kind, successor.kind);
  if (reason) {
    throw new AppError('CONFLICT', '任职业务前后顺序不合法', {
      reason: 'SUCCESSOR_SEQUENCE_INVALID',
      successor: reason,
    });
  }
}

async function assertDirectTransferAllowed(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  input: NormalizedEmploymentInput,
  fromOrgAdjustment?: true,
) {
  if (input.mode !== 'direct' || input.kind !== 'transfer') return;
  if (!fromOrgAdjustment || !ctx.orgAdjustmentId || ctx.userId !== SYSTEM_USER_ID) {
    const settings = await readEmploymentSettings(tx, ctx.tenantId);
    if (!settings.allowDirectTransfer)
      throw new AppError('CONFLICT', '本租户调动须走审批', { reason: 'DIRECT_TRANSFER_DISABLED' });
  }
  // DEC-154：调用方已锁员工，提交申请 / 审批 / 直接调动均在同一员工锁下复核最新状态（F-008）。
  const [pending] = rowsOf<{ state: string; effectiveDate: string }>(
    await tx.execute(sql`
      SELECT s.state,p.effective_date::text AS "effectiveDate" FROM employment_business_objects b
      JOIN LATERAL (SELECT kind, mode, effective_date FROM employment_payload_versions p
        WHERE p.tenant_id=b.tenant_id AND p.business_id=b.id ORDER BY p.version_no DESC LIMIT 1) p ON true
      JOIN LATERAL (SELECT state FROM employment_state_events s
        WHERE s.tenant_id=b.tenant_id AND s.business_id=b.id ORDER BY s.event_no DESC LIMIT 1) s ON true
      WHERE b.tenant_id=${ctx.tenantId} AND b.employee_id=${employeeId}::uuid
        AND p.kind='transfer' AND p.mode='application' AND s.state IN ('in_review','approved')
      ORDER BY (s.state='in_review') DESC,p.effective_date LIMIT 1
    `),
  );
  if (pending?.state === 'approved')
    throw new AppError('CONFLICT', `当前存在未生效的调动记录（生效日期：${pending.effectiveDate}），无法进行此操作`, {
      reason: 'TRANSFER_APPROVED_PENDING',
    });
  if (pending) {
    throw new AppError('CONFLICT', '当前存在审批中的调动记录，无法进行此操作', {
      reason: 'TRANSFER_IN_REVIEW',
    });
  }
}

/**
 * 非入职类业务落在插入点前一条（同日取最后一次操作，DEC-108）所属的周期；不再接受客户端指定周期（DEC-111）。
 * expectedStaffId 是申请创建时解析出的周期：改期或生效时若已落到别的周期则拒绝，不跨周期落地。
 */
export async function selectEmploymentCycle(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  input: { effectiveDate: string; expectedStaffId?: string | null; beforeOrder?: number },
): Promise<SelectedEmploymentCycle> {
  const previous = await findPredecessor(tx, ctx.tenantId, employeeId, input.effectiveDate, input.beforeOrder);
  if (!previous) throw new AppError('VALIDATION_FAILED', '员工尚无可用于此业务的任职周期');
  if (input.expectedStaffId && previous.staffId !== input.expectedStaffId) {
    throw new AppError('CONFLICT', '任职业务前后顺序不合法', { reason: 'EMPLOYMENT_CYCLE_MISMATCH' });
  }
  return { cycle: await loadEmploymentCycle(tx, ctx, employeeId, previous.staffId), predecessor: previous };
}

export async function loadEmploymentCycle(tx: Tx, ctx: EmploymentContext, employeeId: string, staffId: string) {
  const [cycle] = rowsOf<EmploymentCycleRow>(
    await tx.execute(sql`
      SELECT id, entry_date::text AS "entryDate", entry_type AS "entryType", employ_type AS "employType"
      FROM employment_cycles
      WHERE tenant_id = ${ctx.tenantId} AND employee_id = ${employeeId}::uuid
        AND id = ${staffId}::uuid LIMIT 1
    `),
  );
  if (!cycle) throw new AppError('SERVICE_UNAVAILABLE', '任职周期不可用');
  return cycle;
}

interface PayloadAppendOptions {
  readonly previous?: EmploymentPayloadRow;
  readonly selectedStaffId?: string;
  readonly changeType?: ChangeType;
  readonly status?: VersionStatus;
  readonly recordId?: string;
  readonly origins: readonly FieldOriginDraft[];
}

export async function appendEmploymentPayload(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  businessId: string,
  input: NormalizedEmploymentInput,
  prepared: PreparedInheritance & { originPolicies?: PreparedFormInheritance['originPolicies'] },
  options: PayloadAppendOptions,
): Promise<EmploymentPayloadRow> {
  const { originPolicies: _policies, ...values } = prepared;
  const payload: EmploymentPayloadRow = {
    ...values,
    id: randomUUID(),
    tenantId: ctx.tenantId,
    employeeId,
    businessId,
    versionNo: (options.previous?.versionNo ?? 0) + 1,
    previousVersionId: options.previous?.id ?? null,
    kind: input.kind,
    changeType: options.changeType ?? null,
    mode: input.mode,
    effectiveDate: input.effectiveDate,
    lastWorkDate: input.lastWorkDate,
    formId: input.formId,
    selectedStaffId: options.selectedStaffId ?? null,
  };
  const { fields, ...metadata } = payload;
  const markers = await insertEmploymentRow(
    tx,
    'employment_payload_versions',
    { ...fields, ...metadata, createdAt: ctx.now.toISOString() },
    { ctx, origins: options.origins, recordId: options.recordId, status: options.status },
  );
  // 未显式给出时由插入触发器继承（迁移 0062），以库中的值为准
  return { ...payload, ...markers, ...(await storedStatus(tx, ctx, payload.id)) };
}

async function storedStatus(tx: Tx, ctx: EmploymentContext, payloadId: string) {
  const [row] = rowsOf<{ employeeStatus: number; entryStatus: number | null }>(
    await tx.execute(sql`SELECT employee_status AS "employeeStatus", entry_status AS "entryStatus"
      FROM employment_payload_versions WHERE tenant_id=${ctx.tenantId} AND id=${payloadId}::uuid`),
  );
  return row ?? {};
}

export async function appendEmploymentState(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  state: EmploymentBusiness['status'],
  /** 状态事件的附加说明（如被离职作废：{ reason: 'exit', exitBusinessId }），随审计与 outbox 记录。 */
  meta?: Readonly<Record<string, unknown>>,
): Promise<void> {
  const before = business.eventNo ? business.state : null;
  await insertEmploymentRow(tx, 'employment_state_events', {
    id: randomUUID(),
    tenantId: ctx.tenantId,
    employeeId: business.employeeId,
    businessId: business.id,
    payloadVersionId: business.payload.id,
    state,
    eventNo: business.eventNo + 1,
    commandId: ctx.commandId,
    createdAt: ctx.now.toISOString(),
  });
  business.state = state;
  business.eventNo += 1;
  if (state === 'in_review') await bindRehireRetirement(tx, ctx, business);
  if (state === 'approved') await alignApprovedRehire(tx, ctx, business);
  await retirementChanged(tx, ctx, business);
  await auditEmployment(
    tx,
    ctx,
    `employment.business.state.${state}`,
    'employment-business',
    business.id,
    { state: before },
    { state },
    undefined,
    meta,
  );
  if (business.payload.kind === 'leave' || business.payload.kind === 'retirement')
    await queueExitAccount(tx, ctx, business.id, state === 'deleted' || state === 'voided');
}

async function cycleForMaterialization(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  newCycle: boolean,
  position: TimelinePosition,
): Promise<SelectedEmploymentCycle | undefined> {
  if (newCycle) return undefined;
  const selected = await selectEmploymentCycle(tx, ctx, business.employeeId, {
    effectiveDate: business.payload.effectiveDate,
    expectedStaffId: business.payload.selectedStaffId,
    beforeOrder: position.order,
  });
  if (selected && business.payload.kind === 'intern_regularization') {
    await assertNoInternCycleSuccessor(tx, ctx, business, selected.cycle.id);
  }
  return selected;
}

/** DEC-186：已物化的未来调动改期也必须重新验证实际插入点，禁止越过离职或跨任职周期。 */
export async function validateTransferReposition(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  record: EmploymentRecord,
) {
  const payload = business.payload;
  const position = await timelinePosition(tx, ctx, business.employeeId, payload.effectiveDate, business.id);
  await assertNotBeforeCurrentCycle(tx, ctx, business.employeeId, payload);
  await assertBusinessSequence(tx, ctx, business.employeeId, payload, position.order);
  await assertSuccessorSequence(tx, ctx, business.employeeId, payload.kind, position);
  await selectEmploymentCycle(tx, ctx, business.employeeId, {
    effectiveDate: payload.effectiveDate,
    expectedStaffId: record.staffId,
    beforeOrder: position.order,
  });
  const { next } = await employmentTimelineNeighbors(tx, ctx, business.employeeId, payload.effectiveDate, business.id);
  await validateNewEmploymentReferences(
    tx,
    ctx,
    record.fields,
    payload.effectiveDate,
    {
      employeeId: business.employeeId,
      window: windowBefore(payload.effectiveDate, next),
    },
    false,
    isExitKind(payload.kind),
  );
}

interface LandingValues extends ForwardValues {
  readonly origins: readonly FieldOriginDraft[];
  /** 落地折叠后人工覆盖已回落、不再是有效来源的字段（迟到重建的参与字段据此剔除，设计 §6.6）。 */
  readonly inactive?: ReadonlySet<string>;
}

interface MaterializeOptions {
  forwardUpdate?: boolean;
  rebuilt?: LandingValues;
  /** S2a′ 已用规划后的同周期前驱折叠，供实际落地和后续复制共用。 */
  projectedLanding?: LandingValues;
  forwardTrigger?: 'import';
  establishmentWarnings?: EstablishmentWarning[];
  /** 离职落地（exit-activation.ts）：不作为状态传播的来源（设计 §5.6）。 */
  skipStatusPropagation?: boolean;
  /** 历史离职导入的入职段（F-139a）：部门可用性按 [入职日, until) 整段判，而不是 [入职日, ∞)。 */
  importedUntil?: string;
}

/**
 * DEC-161：审批通过后仍可能新增停用排期，落地前按 DEC-150 重查整个时段；拒绝后由生效端口记失败与 HR 待办、按 DEC-112
 * 挂起后序，不能截断任职或改期绕过。离职 / 退休记录不占用部门（离职设计 R-O6）：跳过部门可用性，只校验引用对象存在。
 */
function validateMaterializedReferences(
  tx: Tx,
  ctx: EmploymentContext,
  payload: EmploymentPayloadRow,
  fields: PresetFields,
  reporting: ReportingCheck | undefined,
  newCycle: boolean,
  importedUntil?: string,
) {
  const terminating = ['leave', 'retirement'].includes(payload.kind);
  return validateNewEmploymentReferences(
    tx,
    ctx,
    fields,
    payload.effectiveDate,
    reporting,
    newCycle,
    terminating,
    importedUntil,
  );
}

async function materializedFields(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  inherited: Pick<PreparedInheritance, 'fields' | 'customFields'>,
  employType: EmployType,
  order: number,
  traineeStartDate?: string,
) {
  const values = {
    fields: { ...inherited.fields, employType, jobNumber: business.employee.code },
    customFields: inherited.customFields,
  };
  // 两个开关各管各的业务类型（DEC-796 重聘 / DEC-797 实习转正），同一次落地只会命中其一。
  const rehired = await applyRehireSeniority(tx, ctx, business, values, order);
  return applyInternSeniority(tx, ctx, business, { ...values, fields: rehired }, traineeStartDate);
}

/**
 * 落地记录所属的任职周期标识。DEC-797：实习转正也开新任职周期（入职日期 = 转正日、新 staffId），
 * 原实习开始日存到新周期上；继承仍取实习周期（sourceStaffId）的前一条。
 */
function cycleIdentity(payload: LockedEmploymentBusiness['payload'], selected: SelectedEmploymentCycle | undefined) {
  const regularizes = payload.kind === 'intern_regularization';
  const staffId = regularizes ? randomUUID() : (selected?.cycle.id ?? randomUUID());
  return {
    staffId,
    entryDate: regularizes ? payload.effectiveDate : (selected?.cycle.entryDate ?? payload.effectiveDate),
    traineeStartDate: regularizes ? selected?.cycle.entryDate : undefined,
    sourceStaffId: selected?.cycle.id ?? staffId,
  };
}

/** F-036 §5.3 / §6.3：按实际插入点的前驱折叠落地值与来源草稿，可在写入前用于重建规划。 */
export async function projectRecordLanding(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  effective: EffectiveInheritancePoint,
  rebuilt?: LandingValues,
): Promise<LandingValues> {
  const positionApplies =
    business.payload.kind === 'transfer' && (await isEmployeeTransfer(tx, ctx, business.id))
      ? employeePositionApplicability(tx, ctx, business.payload.effectiveDate)
      : undefined;
  return projectLanding(
    tx,
    ctx,
    {
      prepared: { ...business.payload, ...rebuilt },
      businessId: business.id,
      positionApplies,
      pending: rebuilt?.origins,
    },
    effective,
  );
}

/** 与实际落地按同一日期和插入点取前驱。预检只读，落地时才追加来源行。 */
export async function previewPendingEmployeeTransferFields(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  effectiveDate: string,
): Promise<PresetFields | undefined> {
  if (!(await isEmployeeTransfer(tx, ctx, business.id))) return undefined;
  const position = await timelinePosition(tx, ctx, business.employeeId, effectiveDate, business.id);
  const payload = { ...business.payload, effectiveDate };
  const selected = await cycleForMaterialization(tx, ctx, { ...business, payload }, false, position).catch(
    (error: unknown) => {
      // 没有同周期前驱时无法预演，仍由前序、迟到及落地门禁按原顺序判定。
      if (error instanceof AppError && (error.code === 'VALIDATION_FAILED' || error.code === 'CONFLICT')) return;
      throw error;
    },
  );
  if (!selected) return undefined;
  const { fields } = await projectLanding(
    tx,
    ctx,
    {
      prepared: payload,
      businessId: business.id,
      positionApplies: employeePositionApplicability(tx, ctx, effectiveDate),
    },
    { staffId: selected.cycle.id, predecessor: selected.predecessor },
  );
  return { ...fields, employType: effectiveEmployType(payload, selected) };
}

type LandingResolved = Awaited<ReturnType<typeof resolveEffectiveInheritance>>;

interface LandingCandidate {
  readonly prepared: PreparedInheritance;
  readonly businessId?: string;
  readonly positionApplies?: PositionApplicability;
  readonly pending?: readonly FieldOriginDraft[];
}

async function projectLanding(
  tx: Tx,
  ctx: EmploymentContext,
  { prepared, businessId, positionApplies, pending = [] }: LandingCandidate,
  effective: EffectiveInheritancePoint,
) {
  const resolved = await resolveEffectiveInheritance(tx, ctx, prepared, effective);
  // 已解析的部门用于复判覆盖、解析结果与继承三层；回落后重新待定的字段再从同一前驱解析。
  const candidate = { fields: resolved.fields, deferredFieldCodes: [] };
  const preview = await settleFieldValues(tx, ctx, businessId, candidate, { pending, positionApplies });
  const resolvedCodes = new Set(resolved.resolutions.map(({ fieldCode }) => fieldCode));
  const reopened = [...preview.deferred].filter((code) => !resolvedCodes.has(code));
  const reopenedBase = reopened.length
    ? resolveReopenedFields(
        reopened,
        { fields: resolved.fields, customFields: resolved.customFields, formSnapshot: prepared.formSnapshot },
        effective,
      )
    : resolved;
  const resolutions = [...resolved.resolutions, ...(reopened.length ? reopenedBase.resolutions : [])];
  const final = { ...reopenedBase, resolutions };
  const rows = await landingRows(final, positionApplies);
  const settled = await settleFieldValues(
    tx,
    ctx,
    businessId,
    { fields: final.fields, deferredFieldCodes: [] },
    { pending: [...pending, ...rows], positionApplies },
  );
  const fields: Record<string, unknown> = { ...final.fields };
  const customFields: Record<string, unknown> = { ...final.customFields };
  for (const [code, value] of settled.values) {
    if (code.startsWith('preset:')) fields[code.slice('preset:'.length)] = value;
    else customFields[code.slice('custom:'.length)] = value;
  }
  return {
    ...final,
    fields: fields as unknown as typeof final.fields,
    customFields: customFields as typeof final.customFields,
    origins: settled.origins,
    inactive: settled.inactive,
  };
}

/** 解析结果记成 resolved 行；受适用性约束的字段，解析值不适用有效部门时落空值并写明原因。 */
async function landingRows(resolved: LandingResolved, positionApplies?: PositionApplicability) {
  const candidate = { fields: resolved.fields, deferredFieldCodes: [] };
  const rows: FieldOriginDraft[] = [];
  for (const { fieldCode, value, sourceRecordId } of resolved.resolutions) {
    const applies =
      fieldCode === POSITION_FIELD && positionApplies
        ? await positionApplies(value, candidate)
        : applicabilityOf(fieldCode)?.({ value }, candidate);
    rows.push({
      fieldCode,
      originKind: 'resolved',
      value: applies === false ? null : value,
      ...(applies === false ? { reason: FIELD_NOT_APPLICABLE } : {}),
      sourceRecordId,
      sourceBusinessId: sourceRecordId,
    });
  }
  return rows;
}

export async function materializeEmploymentRecord(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  options: MaterializeOptions = {},
): Promise<void> {
  const payload = business.payload;
  // DEC-108：按操作先后定插入点；先提交、后落地的申请可能插在当日已有记录之前，前驱与顺序校验都以插入点为准。
  const position = await timelinePosition(tx, ctx, business.employeeId, payload.effectiveDate, business.id);
  await assertNotBeforeCurrentCycle(tx, ctx, business.employeeId, payload);
  await assertBusinessSequence(tx, ctx, business.employeeId, payload, position.order);
  await assertSuccessorSequence(tx, ctx, business.employeeId, payload.kind, position);
  const newCycle = NEW_CYCLE_KINDS.includes(payload.kind);
  const selected = await cycleForMaterialization(tx, ctx, business, newCycle, position);
  const { staffId, entryDate, traineeStartDate, sourceStaffId } = cycleIdentity(payload, selected);
  const effective = { staffId: sourceStaffId, predecessor: selected?.predecessor ?? null };
  const inherited =
    options.projectedLanding ?? (await projectRecordLanding(tx, ctx, business, effective, options.rebuilt));
  // F-036 §4.4.2 #16：实际落地一次追加重建来源、解析行和适用性判定。
  await appendPayloadFieldOrigins(tx, ctx, payload, business.id, inherited.origins);
  const employType = effectiveEmployType(payload, selected);
  const fields = await materializedFields(tx, ctx, business, inherited, employType, position.order, traineeStartDate);
  await requireScopedEmploymentObject(tx, ctx, business.employeeId, fields.departmentId);
  const { next } = await employmentTimelineNeighbors(tx, ctx, business.employeeId, payload.effectiveDate, business.id);
  // 申请到生效日落地时按实际插入位置（DEC-108）与当日的汇报链再判一次循环汇报（审批期间他人的任职可能已变）；
  // 插在当日操作更晚的记录之前时区间为空，经理当天就被取代，不校验。
  const reporting =
    fields.directManagerId !== null
      ? { employeeId: business.employeeId, window: windowBefore(payload.effectiveDate, next) }
      : undefined;
  await validateMaterializedReferences(tx, ctx, payload, fields, reporting, newCycle, options.importedUntil);
  assertRequiredTransferFields(payload.kind, payload.formSnapshot, { ...fields });
  await checkMaterializedCapacity(tx, ctx, business, fields, options);
  if (newCycle || payload.kind === 'intern_regularization')
    await insertNewEmploymentCycle(tx, ctx, business, { staffId, entryDate, employType, traineeStartDate });
  await insertEmploymentRow(tx, 'employment_records', {
    ...fields,
    id: business.id,
    tenantId: ctx.tenantId,
    employeeId: business.employeeId,
    payloadVersionId: business.payload.id,
    staffId,
    entryDate,
    kind: payload.kind,
    changeType: payload.changeType ?? null,
    startDate: payload.effectiveDate,
    lastWorkDate: payload.lastWorkDate,
    serviceType: 'primary',
    isInserted: !!next,
    inheritanceSourceId: selected?.predecessor?.staffId === sourceStaffId ? selected.predecessor.id : null,
    customFields: inherited.customFields,
    createdAt: ctx.now.toISOString(),
  });
  await insertEmploymentTimeline(tx, ctx, business.employeeId, business.id, staffId, payload.effectiveDate);
  const status = await propagateMaterializedStatus(tx, ctx, business, staffId, selected?.predecessor ?? null, options);
  await auditMaterialization(
    tx,
    ctx,
    business,
    selected?.predecessor ?? null,
    fields,
    inherited.customFields,
    staffId,
    entryDate,
    status,
  );
  if (options.forwardUpdate !== false) {
    await forwardMaterializedRecord(
      tx,
      ctx,
      business,
      staffId,
      selected?.predecessor ?? null,
      {
        fields,
        customFields: inherited.customFields,
      },
      options,
    );
  }
  await queueTransferLinkage(tx, ctx, business.id, payload.kind, fields, payload.effectiveDate);
  await registerCompletion(tx, ctx, business, fields);
  await notifyMaterialized(tx, ctx, business, status);
}

/**
 * 落地后的同事务通知：人员履历投影；R3-T05 设计 §5.4 / DEC-343 的状态钩子（继任离职自动结束、人才池出池），
 * 员工行已锁。
 */
async function notifyMaterialized(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  status: VersionStatus,
): Promise<void> {
  const { payload } = business;
  await personnelHooks.sync(tx, ctx, business.employeeId, business.id, payload.kind, payload.effectiveDate);
  await employeeStatusHooks.recordMaterialized(tx, ctx, {
    employeeId: business.employeeId,
    recordId: business.id,
    kind: payload.kind,
    effectiveDate: payload.effectiveDate,
    lastWorkDate: payload.lastWorkDate,
    employeeStatus: status.employeeStatus,
  });
}

/**
 * 落地记录的人员状态由插入触发器决定（入职类取载荷、转正 / 离职 / 退休取本身、其余继承插入点前一条）。
 * 与同周期前一条不同时（如转正把试用改为正式），晚于它的后续版本一并更新（29 PB-R7），不受“是否向后更新”选项影响。
 */
async function propagateMaterializedStatus(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  staffId: string,
  predecessor: EmploymentRecord | null,
  options: Pick<MaterializeOptions, 'skipStatusPropagation'>,
): Promise<VersionStatus> {
  const [row] = rowsOf<VersionStatus>(
    await tx.execute(sql`SELECT employee_status AS "employeeStatus", entry_status AS "entryStatus"
      FROM employment_records WHERE tenant_id=${ctx.tenantId} AND id=${business.id}::uuid`),
  );
  if (!row) throw new AppError('SERVICE_UNAVAILABLE', '任职记录保存结果不可用');
  if (predecessor && predecessor.staffId === staffId && !options.skipStatusPropagation)
    await propagateEmployeeStatus(
      tx,
      ctx,
      { id: business.id, employeeId: business.employeeId, staffId, effectiveDate: business.payload.effectiveDate },
      predecessor.employeeStatus,
      row.employeeStatus,
      business.payload.kind === 'regularization' ? 'regularization' : 'materialize',
    );
  return row;
}

function effectiveEmployType(payload: EmploymentPayloadRow, selected?: SelectedEmploymentCycle): EmployType {
  if (payload.kind === 'intern_regularization') return 'internal';
  if (NEW_CYCLE_KINDS.includes(payload.kind)) return payload.fields.employType ?? 'internal';
  const sameCycle = selected?.predecessor?.staffId === selected?.cycle.id;
  return resolveCycleEmployType(
    sameCycle ? selected?.predecessor?.fields.employType : null,
    selected?.cycle.employType,
  );
}

function customAudit(fields: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [`custom:${key}`, value]));
}

function payloadAudit(payload: EmploymentPayloadRow): Record<string, unknown> {
  return {
    ...payload.fields,
    ...customAudit(payload.customFields),
    kind: payload.kind,
    effectiveDate: payload.effectiveDate,
    ...(payload.employeeStatus === undefined
      ? {}
      : { employeeStatus: payload.employeeStatus, entryStatus: payload.entryStatus ?? null }),
  };
}

export async function requireSavedBusiness(tx: Tx, ctx: EmploymentContext, id: string): Promise<EmploymentBusiness> {
  const saved = await loadEmploymentBusiness(
    tx,
    ctx.tenantId,
    id,
    tenantLocalDate(ctx.now, ctx.timezone),
    undefined,
    'read',
    ctx,
  );
  if (!saved) throw new AppError('SERVICE_UNAVAILABLE', '任职业务保存结果不可用');
  return saved;
}

async function forwardMaterializedRecord(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  staffId: string,
  predecessor: EmploymentRecord | null,
  after: ForwardValues,
  options: Pick<MaterializeOptions, 'establishmentWarnings' | 'forwardTrigger'>,
) {
  await forwardUpdateEmployment(tx, ctx, {
    establishmentWarnings: options.establishmentWarnings,
    trigger: options.forwardTrigger ?? 'materialize',
    employeeId: business.employeeId,
    businessId: business.id,
    staffId,
    effectiveDate: business.payload.effectiveDate,
    before: predecessor?.staffId === staffId ? predecessor : { fields: emptyPresetFields(), customFields: {} },
    after,
  });
}

/** 转正日之后不能还有实习周期的记录：它们会悬在新周期之外（与删除转正的既有限制同一原因）。 */
async function assertNoInternCycleSuccessor(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  internStaffId: string,
) {
  const { next } = await employmentTimelineNeighbors(
    tx,
    ctx,
    business.employeeId,
    business.payload.effectiveDate,
    business.id,
  );
  if (next && next.staffId === internStaffId)
    throw new AppError('CONFLICT', '转正日之后还有实习期内的任职记录', { reason: 'INTERN_CYCLE_SUCCESSOR_EXISTS' });
}

async function insertNewEmploymentCycle(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  cycle: { staffId: string; entryDate: string; employType: EmployType; traineeStartDate?: string },
) {
  await insertEmploymentRow(tx, 'employment_cycles', {
    id: cycle.staffId,
    tenantId: ctx.tenantId,
    employeeId: business.employeeId,
    entryDate: cycle.entryDate,
    entryType: business.payload.kind,
    employType: cycle.employType,
    traineeStartDate: cycle.traineeStartDate ?? null,
    createdAt: ctx.now.toISOString(),
  });
}

async function checkMaterializedCapacity(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  fields: PresetFields,
  options: { forwardUpdate?: boolean; establishmentWarnings?: EstablishmentWarning[] },
) {
  const { kind, effectiveDate } = business.payload;
  // R2-T08 §7.6：落地（含定时生效）时员工主部门或落地部门正在执行组织调整即 409，由生效端口记失败后重试；
  // 离职 / 退休不判。须先于编制锁（锁序 ④ → ⑤）。
  if (!isExitKind(kind)) {
    const target = { employeeId: business.employeeId, departmentIds: [fields.departmentId], date: effectiveDate };
    await assertNotPausedByOrgAdjustment(tx, ctx, target);
  }
  await assertEstablishmentCapacity(
    tx,
    ctx,
    {
      businessId: business.id,
      employeeId: business.employeeId,
      kind: business.payload.kind,
      effectiveDate: business.payload.effectiveDate,
      fields,
      departmentId: fields.departmentId,
      positionId: fields.positionId,
      propagates: options.forwardUpdate !== false,
    },
    options.establishmentWarnings,
  );
}

async function validatePreparedEmployment(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  kind: BusinessKind,
  prepared: PreparedInheritance,
  { effectiveFields, referenceFields = prepared.fields }: PreparedChecks,
  existing?: LockedEmploymentBusiness,
  terminatingSnapshot = false,
  importedUntil?: string,
) {
  assertRequiredTransferFields(kind, prepared.formSnapshot, { ...effectiveFields });
  if (kind === 'transfer')
    await validateTransferSubordinates(tx, ctx, employeeId, effectiveFields, prepared.effectiveDate);
  await requireScopedEmploymentObject(tx, ctx, employeeId, prepared.fields.departmentId, existing?.id);
  if (referenceFields.departmentId !== prepared.fields.departmentId)
    await requireScopedEmploymentObject(tx, ctx, employeeId, referenceFields.departmentId, existing?.id);
  // DEC-108 / PR #54：审批中编辑保留原提交操作顺序；草稿/驳回单重提时排在同日最后。
  const reporting = await newRecordReporting(
    tx,
    ctx,
    employeeId,
    effectiveFields.directManagerId ? ['preset:directManagerId'] : prepared.explicitFieldCodes,
    prepared.effectiveDate,
    existing?.state === 'in_review' ? existing.id : undefined,
  );
  await validateNewEmploymentReferences(
    tx,
    ctx,
    referenceFields,
    prepared.effectiveDate,
    reporting,
    NEW_CYCLE_KINDS.includes(kind),
    terminatingSnapshot,
    importedUntil,
  );
  // R2-T08 §7.6：保存 / 修改时员工主部门或目标部门正在执行组织调整即 409；离职 / 退休不判。
  if (!isExitKind(kind)) {
    const target = { employeeId, departmentIds: [effectiveFields.departmentId], date: prepared.effectiveDate };
    await assertNotPausedByOrgAdjustment(tx, ctx, target);
  }
}

async function registerCompletion(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  fields: PresetFields,
) {
  if (business.payload.kind === 'transfer')
    for (const field of clearedTransferFields(business.payload.formSnapshot, { ...fields }))
      await openCompletion(
        tx,
        ctx,
        business.employeeId,
        business.id,
        `preset:${field}`,
        business.payload.effectiveDate,
      );
  await reconcileCompletion(tx, ctx, business.employeeId);
}

async function auditMaterialization(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  predecessor: EmploymentRecord | null,
  fields: PresetFields,
  customFields: Readonly<Record<string, unknown>>,
  staffId: string,
  entryDate: string,
  status: VersionStatus,
) {
  const payload = business.payload;
  await auditEmployment(
    tx,
    ctx,
    'employment.record.create',
    'employment-record',
    business.id,
    predecessor
      ? {
          ...predecessor.fields,
          ...customAudit(predecessor.customFields),
          employeeStatus: predecessor.employeeStatus,
          entryStatus: predecessor.entryStatus,
        }
      : null,
    {
      ...fields,
      ...customAudit(customFields),
      employeeStatus: status.employeeStatus,
      entryStatus: status.entryStatus,
      staffId,
      entryDate,
      effectiveDate: payload.effectiveDate,
    },
    undefined,
    payload.kind === 'transfer'
      ? {
          clearedFieldCodes: clearedTransferFields(payload.formSnapshot, { ...fields }).map(
            (field) => `preset:${field}`,
          ),
        }
      : undefined,
  );
}
