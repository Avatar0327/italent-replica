import { employmentDashboardDate } from './dashboard-date.js';
import { assertRefsUnchanged } from '../attachments/binding.js';
import { createHash } from 'node:crypto';
import { linkageApproval } from '../transfer/linkage/approval.js';
import type { ForeignField } from './foreign-fields.js';
import { queueExitAccount } from '../employment/exit-account-store.js';
import { plannedEffectiveDate } from '../employment/timeline.js';
import { lockAllParticipantHeads, lockTransferBusiness } from '../employment/transfer-locks.js';
import { EMPLOYMENT_OBJECT } from '../employment/context.js';
/**
 * 业务适配：把任职申请、人员自助变更申请转换为审批快照（表单值、变更前原值、变化字段、条件取值、路由部门），
 * 并在审批结束时调用各模块已有的可信端口（任职状态机 / 申请落地），与审批写入同事务。
 */
import { lockEstablishment } from '../establishment/store.js';
import { lockExitOrganizationResources, lockOtherBusinessHeads } from '../employment/exit-void-applications.js';
import { lockOrganizationSettings } from '../org/locks.js';
import { contractAdapter } from '../contracts/adapter.js';
import { idpAdapter } from '../idp/approval-adapter.js';
import { talentReviewAdapter } from '../talent-review/approval-adapter.js';
import { offerAdapter, offerBatchAdapter } from '../offer/approval-adapter.js';
import { orgAdjustmentAdapter } from '../org-adjustment/approval-adapter.js';
import { entryInfoCollectionAdapter } from '../onboarding/approval-contract.js';
import { assessmentAdapter } from '../employment/assessment-approval-adapter.js';
import { partTimeAdapter } from '../employment/part-time/approval-adapter.js';
import { retirementIntentionAdapter } from '../employment/retirement-intention-adapter.js';
import { exitHandoverAdapter } from '../employment/exit-handover-adapter.js';
import { sql, type Tx } from '@italent/db';
import {
  APPROVAL_TYPES,
  EXIT_FORM_FIELDS,
  approvalTypeOfBusiness,
  PROFILE_FORM_FIELDS,
  SUBSETS,
  subsetProcessCode,
  tenantLocalDate,
  type ApprovalTypeCode,
  type SubsetKind,
} from '@italent/domain';
import { findCurrentRecord, findPredecessor, loadEmploymentBusiness } from '../employment/read-model.js';
import { lockEmploymentEmployee } from '../employment/record-store.js';
import { parseExitPatch, updateExitFields } from '../employment/exit-application.js';
import { businessKind, loadExitRequest } from '../employment/exit-gate.js';
import { assertRetirementFields, loadRetirementRequest } from '../employment/retirement-application.js';
import { requireExitEditRights } from '../employment/replay-guard.js';
import { authorizeInTransaction, resolveModuleScopeInTransaction } from '../permission/module-access.js';
import { transitionEmployment } from '../employment/transitions.js';
import { PRESET_FIELD_NAMES, type PresetFields } from '../employment/types.js';
import { updateEmploymentBusiness } from '../employment/write-service.js';
import { resolveTransferForm } from '../transfer/configuration.js';
import {
  applyApprovedChangeInTransaction,
  disapproveChangeInTransaction,
  currentChangeValues,
  loadChange,
  resubmitChangeInTransaction,
  withdrawChangeInTransaction,
} from '../personnel/change-requests.js';
import { changeOriginals } from '../personnel/frozen.js';
import { lockPerson } from '../personnel/store.js';
import { loadSubset } from '../personnel/subsets.js';
import { AppError } from '../../errors.js';
import { approvalError, rowsOf, type ApprovalContext, type Row } from './context.js';
import { employeeHeader, mayAdvanceBusiness, mayMergeSeat, profileValues } from './adapter-support.js';

export { mayMergeSeat };

/** 办理决定：同意、不同意（出口动作）、驳回（beforeApprove 区分用）。 */
export type TaskDecision = 'approve' | 'disagree' | 'reject';

export type BusinessType =
  | 'employment'
  | 'personnel_change'
  | 'contract'
  | 'idp'
  | 'talent_review'
  | 'part_time'
  | 'offer'
  | 'offer_batch'
  | 'probation_assessment'
  | 'entry_info_collection'
  | 'org_adjustment'
  | 'retirement_intention'
  | 'exit_handover';

export interface BusinessSnapshot {
  readonly approvalType: ApprovalTypeCode;
  readonly businessType: BusinessType;
  readonly businessId: string;
  /** 审批人来源日期（F-318a，DEC-686）：按该日解析组织 / 任职记录类来源；不填时这类来源取不到人。 */
  readonly businessDate?: string;
  /** 字段权限所在对象：最小披露与盲审都按该对象的可查看字段判断（DEC-057 / DEC-058）。 */
  readonly fieldObjectCode: string;
  /** 表单带出的员工档案只读字段（DEC-122 性别、年龄）：值在 values 中，按员工信息对象的字段查看权裁剪。 */
  readonly profileFields: readonly string[];
  readonly subjectEmployeeId: string | null;
  readonly title: string;
  readonly values: Readonly<Row>;
  readonly originals: Readonly<Row> | null;
  readonly changedFields: readonly string[];
  /** 嵌套的其他对象字段（R1-T10 合同变更）：披露与盲审按所属对象的权限判断（foreign-fields.ts）。 */
  readonly foreignFields?: readonly ForeignField[];
  readonly conditionValues: Readonly<Row>;
  readonly latestDepartmentId: string | null;
  readonly recordDepartmentId: string | null;
  /** 发展计划的指导人（R3-T07，审批人表达式 idp_tutor）；其他业务为空。 */
  readonly tutorEmployeeId?: string | null;
  /** 离职交接申请的工作交接人（离职申请的交接人，审批人表达式 handover_work_owner，R2 BE-8b2）；其他业务为空。 */
  readonly handoverEmployeeId?: string | null;
  /** 退休申请里的返聘计划（审批人表达式 rehire_direct_manager / rehire_department_hrbp，F-478 S4）；其他业务与不返聘为空。 */
  readonly rehirePlan?: RehirePlanRef | null;
  /**
   * 看板日期（规格 35 B51，人事流程看板判“业务已过期 / 晚提交 / 晚审批”）：Offer = 入职日期、离职 = 最后工作日，
   * 其余 = 生效日期；业务没有这类日期时不填。实例发起与重提时写入审批实例 business_date 列（DEC-402 不回填存量）。
   * 与上面的 businessDate（F-318a 审批人来源日期）不是一回事：离职单两者不同，合同 / Offer 只填本字段，
   * 不得互相代用，否则会改变审批人来源的解析结果。
   */
  readonly dashboardDate?: string | null;
  /** 业务载荷版本：实例记下审批人所读的版本，绕过审批改了业务单即判旧审批失效（AGENTS §10「并发」）。 */
  readonly version: string;
  /**
   * 流程编码由服务端按业务与发起入口派生，不由发起人指定（PR #35 第二轮清单 14），取原站标准编码（`14` §11.1）：
   * 调动取创建时冻结的入口编码（如 Customized{n}TransferFlow），其他任职业务取审批类型的标准编码，
   * 员工子集变更按子集取各自的编码。客户端提交参数不能覆盖这份绑定。
   */
  readonly processCode: string | null;
}

/** 返聘审批人来源只读返聘计划的两个字段：返聘部门与返聘后直线经理（员工 ID）。 */
export interface RehirePlanRef {
  readonly departmentId: string | null;
  readonly directManagerId: string | null;
}

export interface BusinessAdapter {
  /** 按业务侧既有顺序加锁（员工 → 业务单），审批命令随后再锁实例，与业务入口的锁序一致（清单 11）。 */
  /**
   * @param reassignFrom 仅改派类入口传入（手动交接、成员撤销 / 停用接管）：原持有人。传了就只在可能会签合席时取
   *   业务的组织 / 编制资源锁（mayAdvanceBusiness），普通办理总取。
   */
  lock(tx: Tx, ctx: ApprovalContext, businessId: string, reassignFrom?: string): Promise<void>;
  snapshot(tx: Tx, ctx: ApprovalContext, businessId: string): Promise<BusinessSnapshot>;
  /** 实例推进的同事务出口；包括只改任务/实例、尚未改变业务状态的办理。不得在这里更新全局账号。 */
  persisted?(tx: Tx, ctx: ApprovalContext, snapshot: BusinessSnapshot): Promise<void>;
  /** 批准可能自动顺延业务日期；只回传看板投影，不替换审批人所读的业务版本。 */
  approved(tx: Tx, ctx: ApprovalContext, businessId: string): Promise<void | { readonly dashboardDate: string | null }>;
  rejected(tx: Tx, ctx: ApprovalContext, businessId: string): Promise<void>;
  /** 沿「不同意」连线流转到结束（DEC-144）：业务单办结为“未通过”、不生效，不能修改重提。 */
  disapproved(tx: Tx, ctx: ApprovalContext, businessId: string): Promise<void>;
  /** 审批侧发起的撤回（业务侧撤回已由业务模块自己迁移状态）。 */
  withdrawn(tx: Tx, ctx: ApprovalContext, businessId: string): Promise<void>;
  /**
   * 审批侧发起的同单重提（DEC-099 / DEC-103）：业务单回到待审批，修正追加为业务侧新版本，并按首次提交复核当前权限
   * （第四轮 N1）。任职申请经任职模块的“提交”重提，这里拒绝。
   */
  resubmit(tx: Tx, ctx: ApprovalContext, businessId: string, corrections: Readonly<Row>): Promise<void>;
  edit(tx: Tx, ctx: ApprovalContext, businessId: string, fields: Readonly<Row>): Promise<void>;
  /**
   * 批量操作（异常管理员交接 / 停用接管）在逐单锁实例之前，按业务自己的规范顺序一次锁齐本批业务行（R3-T07 P3-2：
   * 发展计划按计划 ID 升序，与 IDP 批量干预一致）。没有批量锁序要求的业务不实现。
   * @param options.organization 是否提前取组织锁（F-065）。两条路径要区分：
   *   - 手动交接（true）：登记替代人（成员行 KEY SHARE）之前取，因为入职首次绑定是“组织锁 → 成员行 FOR UPDATE”；
   *   - 全局停用（true，F-069）：在锁账号行之前预取；锁账号行后核对当前有效成员是否都已预取，未覆盖的租户即 409，
   *     持账号锁时不再补取；
   *   - 撤销成员关系（false）：没有账号锁前缀，最后才对成员行 NO KEY UPDATE，不预取，调动实例在 openRun 时按既有顺序取得。
   * @param options.reassignFrom 仅手动交接传入（F-070）：原异常管理员。组织锁是租户粒度（org/locks.ts），不能收窄到单个
   *   组织，只能收窄“要不要取”：批里没有调动、也不可能会签合席（本激活里除待转任务外没有别的占席任务）时只是改派、
   *   不推进业务，不取。
   */
  lockMany?(
    tx: Tx,
    ctx: ApprovalContext,
    businessIds: readonly string[],
    options: { readonly organization: boolean; readonly reassignFrom?: string },
    /** 不同单据共用业务行时合并排序（单份与批量 Offer）。 */
    byType?: ReadonlyMap<BusinessType, readonly string[]>,
  ): Promise<void>;
  /**
   * 办理决定前的业务前提（R3-T07 无目标校验 IDP-R10）；同意、不同意、驳回都会调用，`decision` 标明是哪一种，
   * 只该拦“同意 / 提交”的前提（F-155 回顾必填）据此跳过另两种。不满足时抛错，任务不动。
   * 同意带编辑（with_approve 的 fields）时在编辑之后调用，看到的是编辑后的业务单（BE-10c 第 3 轮）。
   */
  beforeApprove?(
    tx: Tx,
    ctx: ApprovalContext,
    businessId: string,
    nodeKey: string,
    decision: TaskDecision,
  ): Promise<void>;
  /**
   * F-048：集合审批的“对象 → 主体”映射（docs/08_设计/F-048_审批多主体回避_设计.md §5.3）——本单涵盖的全部对象对应的
   * 员工 ID（可重复、可含单主体，含已终止对象）。不实现即单主体业务（只有 snapshot.subjectEmployeeId）。只在发起与重提时
   * 调用；不得写入、不得自行判断回避。实现方用 runSubjectAdapterContract 跑契约测试。
   */
  subjects?(tx: Tx, ctx: ApprovalContext, businessId: string): Promise<readonly string[]>;
}

const same = (left: unknown, right: unknown) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

async function businessRevision(tx: Tx, tenantId: string, id: string): Promise<number> {
  const [row] = rowsOf<{ revision: number }>(
    await tx.execute(
      sql`SELECT revision FROM employment_business_objects WHERE tenant_id=${tenantId} AND id=${id}::uuid`,
    ),
  );
  if (!row) throw new AppError('NOT_FOUND', '任职业务不存在');
  return Number(row.revision);
}

/** 审批中心以可信身份推进任职状态；不带数据范围（审批不授予范围，DEC-057），由节点规则约束。 */
async function employmentTransition(
  tx: Tx,
  ctx: ApprovalContext,
  id: string,
  action: 'approve' | 'reject' | 'disapprove' | 'withdraw',
) {
  const expectedRevision = await businessRevision(tx, ctx.tenantId, id);
  const authorize = ctx.lateRebuildAuthorize;
  await transitionEmployment(
    tx,
    { ...ctx, expectedRevision },
    {
      id,
      action,
      approvalRebuildActor:
        authorize &&
        (async () => ({
          kind: 'operator',
          scope: await resolveModuleScopeInTransaction({ authorize, clock: () => ctx.now }, ctx, tx, EMPLOYMENT_OBJECT),
          authorize: authorizeInTransaction(authorize, tx),
          injected: true,
        })),
    },
  );
}

async function latestPayload(tx: Tx, tenantId: string, businessId: string) {
  // DEC-218：后台序列同步不改实例。并发令牌仅越过同事务 outbox 证明的序列同步版本，
  // 普通更正仍使用新的载荷编号、使旧审批409；表单值仍由 loadEmploymentBusiness 读取最新载荷。
  const [row] = rowsOf<{ id: string; last_work_date: string | null }>(
    await tx.execute(sql`WITH RECURSIVE versions AS (
      (SELECT p.* FROM employment_payload_versions p WHERE tenant_id=${tenantId}
        AND business_id=${businessId}::uuid ORDER BY version_no DESC LIMIT 1)
      UNION ALL
      SELECT previous.* FROM versions current
      JOIN employment_payload_versions previous ON previous.tenant_id=current.tenant_id
        AND previous.business_id=current.business_id AND previous.id=current.previous_version_id
        AND previous.version_no<current.version_no
      WHERE EXISTS (SELECT 1 FROM employment_outbox o WHERE o.tenant_id=current.tenant_id
        AND o.business_id=current.business_id AND o.payload_version_id=current.id
        AND o.event_type='employment.sequence-sync' AND o.command_id=current.command_id)
    ) SELECT id,last_work_date::text FROM versions ORDER BY version_no LIMIT 1`),
  );
  if (!row) throw new AppError('SERVICE_UNAVAILABLE', '任职业务版本链不完整');
  return { version: row.id, lastWorkDate: row.last_work_date ?? null };
}

async function exitInitiation(tx: Tx, tenantId: string, businessId: string): Promise<string> {
  const row = await loadExitRequest(tx, tenantId, businessId);
  return row?.initiator ?? 'hr';
}

/**
 * R2-T03 §9 exitMetadata：离职扩展行上的表单字段（离职类型 / 原因 / 去向等）；不是离职单返回空。
 * 退休（R2-T04 §3.4）只带交接人 / 加黑，另返回退休类型、是否同时返聘与创建时快照的预计退休日期（审批人只看本单字段，DEC-057）。
 */
/**
 * 离职 / 退休的流程匹配与出口守卫事实：发起方式（R2-T03 §4B）；退休再多「是否同时返聘」
 * （F-478 S4，业务出口守卫的事实，办理人不能改变它，创建后不可改）。
 */
async function exitConditionValues(
  tx: Tx,
  tenantId: string,
  businessId: string,
  kind: string,
  exit: Row,
): Promise<Record<string, string>> {
  if (kind !== 'leave' && kind !== 'retirement') return {};
  return {
    'business.initiation': await exitInitiation(tx, tenantId, businessId),
    ...(kind === 'retirement' && typeof exit.reEmployed === 'boolean'
      ? { 'business.reEmployed': String(exit.reEmployed) }
      : {}),
  };
}
async function exitMetadata(tx: Tx, tenantId: string, businessId: string, kind: string): Promise<Row> {
  const row = (await loadExitRequest(tx, tenantId, businessId)) as Row | undefined;
  if (!row) return {};
  // 空列表按“没填”口径（null），避免撤光附件后的 [] 被当成新填内容进变化字段 / 盲审
  const value = (field: string) =>
    field === 'attachmentRefs' ? ((row[field] as unknown[] | null)?.length ? row[field] : null) : (row[field] ?? null);
  if (kind !== 'retirement') return Object.fromEntries(EXIT_FORM_FIELDS.map((field) => [field, value(field)]));
  const retirement = await loadRetirementRequest(tx, tenantId, businessId);
  return {
    handoverEmployeeId: row.handoverEmployeeId ?? null,
    addToBlacklist: row.addToBlacklist ?? null,
    retireType: retirement?.retireType ?? null,
    reEmployed: retirement?.reEmployed ?? null,
    expectedRetirementDate: retirement?.expectedRetirementDate ?? null,
  };
}

/** 退休申请里的返聘计划（只取审批人来源要用的部门与直线经理）；不返聘或没有计划为 null。 */
async function rehirePlanOf(tx: Tx, tenantId: string, businessId: string): Promise<RehirePlanRef | null> {
  const plan = (await loadRetirementRequest(tx, tenantId, businessId))?.rehirePlan;
  if (!plan) return null;
  return { departmentId: plan.fields.departmentId ?? null, directManagerId: plan.fields.directManagerId ?? null };
}

/** 变更前原值：前一条任职的字段、自定义字段与业务日期；离职扩展字段没有前一版（为空）。 */
function originalsOf(before: Awaited<ReturnType<typeof findPredecessor>>, exit: Row): Row | null {
  if (!before) return null;
  return {
    ...before.fields,
    ...customValues(before.customFields),
    effectiveDate: before.effectiveDate,
    lastWorkDate: null,
    ...Object.fromEntries(Object.keys(exit).map((field) => [field, null])),
  };
}

/** 离职扩展字段的指纹（审批版本的一段）；不是离职单为空。 */
const exitVersion = (exit: Row) =>
  Object.keys(exit).length ? `exit-${createHash('sha256').update(JSON.stringify(exit)).digest('hex')}` : '';

/**
 * 审批中编辑离职单（独立编辑与编辑并同意都经适配器 edit）：与 HR 编辑同一复核入口 requireExitEditRights，
 * 在本命令事务内按审批人当前授权判 DimissionEdit、审批管理员按钮与字段编辑权（设计 §4，DEC-455）。
 * 审批人只操作本单，不走 HR 员工范围（DEC-057）；可信造数的离职（没有扩展行）保持 main 行为。
 */
async function requireExitApprovalEdit(tx: Tx, ctx: ApprovalContext, businessId: string, input: Readonly<Row>) {
  const exit = await loadExitRequest(tx, ctx.tenantId, businessId);
  if (!exit) return;
  if (!ctx.exitEditAuthorize) throw new AppError('FORBIDDEN', '没有编辑离职单的权限');
  const scoped = { ...ctx, authorize: authorizeInTransaction(ctx.exitEditAuthorize, tx) };
  const kind = (await businessKind(tx, ctx.tenantId, businessId)) === 'retirement' ? 'retirement' : 'leave';
  await requireExitEditRights(tx, scoped, { employeeId: exit.employeeId, kind, payload: input }, businessId);
}

/** 离职扩展字段的“有值”口径：没有前一版可比，填了（非空、非 false）即本单内容，进变化字段与盲审。 */
const filledExitFields = (exit: Row) =>
  Object.keys(exit).filter((field) => exit[field] !== null && exit[field] !== false);

/** 13 §6.3：类型字典与入口不是一一对应；以可信入口绑定匹配，不从类型序号拼接编码。 */
async function transferProcessCode(tx: Tx, tenantId: string, businessId: string, formId: string) {
  const [entry] = rowsOf<{ processCode: string }>(
    await tx.execute(sql`SELECT process_code AS "processCode" FROM transfer_requests
      WHERE tenant_id=${tenantId} AND business_id=${businessId}::uuid`),
  );
  // 已存业务保留创建时的绑定；旧任职业务没有入口元数据时，按它的服务端表单定义解析。
  return entry?.processCode ?? (await resolveTransferForm(tx, tenantId, formId)).processCode;
}

async function transferMetadata(tx: Tx, tenantId: string, businessId: string) {
  const [row] = rowsOf<{ transferTypeCode: string; reasonCode: string | null; withEstablishment: boolean }>(
    await tx.execute(sql`
    SELECT transfer_type_code AS "transferTypeCode",reason_code AS "reasonCode",
      with_establishment AS "withEstablishment" FROM transfer_requests
    WHERE tenant_id=${tenantId} AND business_id=${businessId}::uuid
  `),
  );
  return row ?? {};
}

/** 自定义字段以权限字段编码 `custom:<id>` 出现在审批载荷里，与任职字段权限一致。 */
const customValues = (values: Readonly<Record<string, unknown>> | undefined): Row =>
  Object.fromEntries(Object.entries(values ?? {}).map(([id, value]) => [`custom:${id}`, value]));

/**
 * 审批字段 → 任职业务修改：任职预置字段进 fields，`custom:<id>` 进 customFields，业务日期与最后工作日写顶层
 * （最后工作日变化时由任职模块重算生效日并校验日期关系）。
 */
function employmentPatch(input: Readonly<Row>) {
  const fields: Row = {};
  const customFields: Row = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === 'effectiveDate' || key === 'lastWorkDate') continue;
    if (key.startsWith('custom:')) customFields[key.slice('custom:'.length)] = value;
    else fields[key] = value;
  }
  return {
    ...(typeof input.effectiveDate === 'string' ? { effectiveDate: input.effectiveDate } : {}),
    ...(Object.hasOwn(input, 'lastWorkDate') ? { lastWorkDate: input.lastWorkDate as string | null } : {}),
    ...(Object.keys(fields).length ? { fields: fields as Partial<PresetFields> } : {}),
    ...(Object.keys(customFields).length ? { customFields: customFields as Record<string, never> } : {}),
  };
}

/**
 * 审批编辑字段按归属拆开：离职扩展字段 / 其余任职字段。datesOnly = 任职部分只有业务日期（审批表单整张回传的日期），
 * 这时日期随离职字段一起交给离职编辑判定（与当前值相同即放行），不另走一次任职修改。
 */
function splitExitEdit(input: Readonly<Row>) {
  const exit: Row = {};
  const employment: Row = {};
  for (const [key, value] of Object.entries(input)) (EXIT_FORM_FIELDS.includes(key) ? exit : employment)[key] = value;
  const datesOnly = Object.keys(employment).every((key) => key === 'effectiveDate' || key === 'lastWorkDate');
  return { exit, employment, datesOnly };
}

/** 流程发起条件里的任职引用（调动前 / 本单）。 */
const ref = (prefix: 'before' | 'record', source: Partial<PresetFields> | undefined) =>
  Object.fromEntries(
    (['departmentId', 'postId', 'positionId', 'levelId'] as const).map((key) => [
      `${prefix}.${key}`,
      source?.[key] ?? null,
    ]),
  );

/** DEC-195③ / D-13：已生效的调动与离职在审批详情显示原定（§5.0A 计划生效日）与实际生效日。 */
async function completedTransferDates(
  tx: Tx,
  ctx: ApprovalContext,
  business: NonNullable<Awaited<ReturnType<typeof loadEmploymentBusiness>>>,
): Promise<Row> {
  if (!['transfer', 'leave', 'retirement'].includes(business.kind) || business.status !== 'effective') return {};
  const planned = plannedEffectiveDate(ctx.tenantId, sql`${business.id}::uuid`, sql`${business.effectiveDate}::date`);
  const [dates] = rowsOf<Row>(await tx.execute(sql`SELECT ${planned}::text AS "originalEffectiveDate"`));
  return { ...dates, actualEffectiveDate: business.effectiveDate };
}

/** 专用审批表单沿用其白名单，省份也不进入需要披露的变化清单。 */
function employmentPresetChanges(
  formFields: readonly string[],
  fields: PresetFields,
  values: Row,
  originals: Row | null,
) {
  const placeRegionApplicable = formFields.includes('placeRegionCode');
  if (!placeRegionApplicable) {
    delete values.placeRegionCode;
    delete originals?.placeRegionCode;
  }
  return PRESET_FIELD_NAMES.filter(
    (field) => (field !== 'placeRegionCode' || placeRegionApplicable) && !same(fields[field], originals?.[field]),
  );
}

const employmentAdapter: BusinessAdapter = {
  async lock(tx, ctx, businessId, reassignFrom) {
    const [owner] = rowsOf<{ employee_id: string; kind: string }>(
      await tx.execute(sql`SELECT employee_id, (SELECT kind FROM employment_payload_versions p
        WHERE p.tenant_id=b.tenant_id AND p.business_id=b.id ORDER BY version_no DESC LIMIT 1) AS kind
        FROM employment_business_objects b WHERE tenant_id=${ctx.tenantId} AND id=${businessId}::uuid`),
    );
    if (!owner) throw new AppError('NOT_FOUND', '任职业务不存在');
    await lockTransferBusiness(tx, ctx, businessId);
    await lockEmploymentEmployee(tx, ctx, owner.employee_id);
    // F-036 §6.3：迟到审批可能写其他任职头，须先于组织和编制锁取齐。
    if (owner.kind === 'transfer') await lockAllParticipantHeads(tx, ctx);
    await tx.execute(sql`SELECT 1 FROM employment_business_objects
      WHERE tenant_id=${ctx.tenantId} AND id=${businessId}::uuid FOR UPDATE`);
    // org/locks.ts：员工 / 业务 → 组织 → 编制 → 实例；审批推进时只重入资源锁。
    if (owner.kind === 'transfer') await lockEstablishment(tx, ctx, { initializeDefault: false });
    // 离职最后节点同意 / 会签合席结算会当场进入生效链（R2-T03 §5.2）：组织 / 编制资源在审批实例锁之前取齐。
    // 是否可能推进业务由 mayAdvanceBusiness 统一判断（手动交接 / 成员撤销接管只在可能合席时取，F-070）。
    else if (
      (owner.kind === 'leave' || owner.kind === 'retirement') &&
      (owner.kind === 'leave' || (await mayAdvanceBusiness(tx, ctx, [businessId], reassignFrom)))
    ) {
      if (owner.kind === 'leave') await lockOtherBusinessHeads(tx, ctx, owner.employee_id, businessId);
      await lockExitOrganizationResources(tx, ctx, owner.employee_id, businessId, {
        establishment: owner.kind === 'leave',
      });
    }
  },
  /**
   * F-065：批量交接在登记替代人（对成员行取 KEY SHARE）之前取齐组织锁，顺序与 lock 一致（员工 / 业务 → 组织 → 编制）。
   * 入职绑定账号是“组织锁 → 成员行 FOR UPDATE”；交接若先持成员行再等组织锁就与它成环。会签合席结算可能推进任一种任职
   * 业务（落地时校验部门要取组织锁），所以只要批里有任职业务就取组织锁，调动另取编制锁。
   */
  async lockMany(tx, ctx, businessIds, options) {
    if (!options.organization) return;
    const rows = rowsOf<{ id: string; employee_id: string; kind: string | null }>(
      await tx.execute(sql`SELECT b.id::text AS id, b.employee_id::text AS employee_id,
        (SELECT kind FROM employment_payload_versions p
          WHERE p.tenant_id=b.tenant_id AND p.business_id=b.id ORDER BY version_no DESC LIMIT 1) AS kind
        FROM employment_business_objects b
        WHERE b.tenant_id=${ctx.tenantId} AND b.id = ANY(${`{${businessIds.join(',')}}`}::uuid[]) ORDER BY b.id`),
    );
    if (rows.some((row) => row.kind === 'transfer')) {
      await lockAllParticipantHeads(tx, ctx);
      await lockEstablishment(tx, ctx, { initializeDefault: false });
    } else if (rows.length && (await mayAdvanceBusiness(tx, ctx, businessIds, options.reassignFrom))) {
      await lockOrganizationSettings(tx, ctx.tenantId);
      // 离职合席结算会当场进入生效链：有未落地调动申请时还要取编制锁（与 lock 的离职分支同一个取锁函数）
      for (const row of rows.filter((item) => item.kind === 'leave' || item.kind === 'retirement'))
        await lockExitOrganizationResources(tx, ctx, row.employee_id, row.id);
    }
  },
  async snapshot(tx, ctx, businessId) {
    const asOf = tenantLocalDate(ctx.now, ctx.timezone);
    const business = await loadEmploymentBusiness(tx, ctx.tenantId, businessId, asOf);
    if (!business) throw new AppError('NOT_FOUND', '任职业务不存在');
    const approvalType = approvalTypeOfBusiness(business.kind);
    if (!approvalType) throw approvalError('CONFLICT', 'APPROVAL_TYPE_UNKNOWN', '该业务没有审批类型');
    const type = APPROVAL_TYPES[approvalType];
    const processCode =
      business.kind === 'transfer'
        ? await transferProcessCode(tx, ctx.tenantId, businessId, business.formId)
        : type.defaultProcessCode;
    const before = await findPredecessor(tx, ctx.tenantId, business.employeeId, business.effectiveDate);
    const current = await findCurrentRecord(tx, ctx.tenantId, business.employeeId, asOf);
    const employee = await employeeHeader(tx, ctx.tenantId, business.employeeId);
    // 人员类型（employType）由任职周期派生、申请载荷不携带（write-service effectiveEmployType），不算本单变化。
    const employType = business.kind === 'intern_regularization' ? 'internal' : before?.fields.employType;
    const fields: PresetFields = { ...business.fields, employType: business.fields.employType ?? employType ?? null };
    const payload = await latestPayload(tx, ctx.tenantId, businessId);
    const linkage = await linkageApproval(tx, ctx.tenantId, businessId, business.kind, business); // R1-T10 P1-6
    const exit = ['leave', 'retirement'].includes(business.kind)
      ? await exitMetadata(tx, ctx.tenantId, businessId, business.kind)
      : {};
    // 清单 3：载荷、原值与变化检测覆盖预置字段、自定义字段、业务日期与最后工作日。
    const originals = originalsOf(before, exit);
    const values: Row = {
      ...fields,
      ...(business.kind === 'transfer' ? await transferMetadata(tx, ctx.tenantId, businessId) : {}),
      ...exit,
      ...linkage.values,
      ...customValues(business.customFields),
      effectiveDate: business.effectiveDate,
      ...(await completedTransferDates(tx, ctx, business)),
      lastWorkDate: payload.lastWorkDate,
      kind: business.kind,
      mode: business.mode,
      ...(await profileValues(tx, ctx, business.employeeId)),
    };
    const customCodes = new Set([
      ...Object.keys(customValues(business.customFields)),
      ...Object.keys(customValues(before?.customFields)),
    ]);
    const changedFields = [
      ...employmentPresetChanges(type.formFields, fields, values, originals),
      ...[...customCodes].filter((code) => !same(values[code], originals?.[code])),
      // 业务日期是本单新内容，审批人必须看得到；最后工作日只在离职 / 退休单上出现。
      'effectiveDate',
      ...(payload.lastWorkDate ? ['lastWorkDate'] : []),
      ...(values.withEstablishment === true ? ['withEstablishment'] : []),
      ...filledExitFields(exit),
      ...linkage.changedFields,
    ];
    return {
      approvalType,
      businessType: 'employment',
      businessDate: business.effectiveDate,
      businessId,
      fieldObjectCode: type.objectCode,
      profileFields: PROFILE_FORM_FIELDS,
      subjectEmployeeId: business.employeeId,
      // 清单 8：标题不含个人数据（DEC-057），待办与列表原样展示也不泄露被隐藏的姓名。
      title: `${type.name}申请`,
      values,
      originals,
      changedFields,
      conditionValues: {
        processCode,
        'business.kind': business.kind,
        'employee.code': employee.code,
        'employee.name': employee.name,
        'record.effectiveDate': business.effectiveDate,
        ...(await exitConditionValues(tx, ctx.tenantId, businessId, business.kind, exit)),
        ...ref('before', before?.fields),
        ...ref('record', fields),
      },
      latestDepartmentId: current?.fields.departmentId ?? null,
      recordDepartmentId: fields.departmentId,
      ...(business.kind === 'retirement' ? { rehirePlan: await rehirePlanOf(tx, ctx.tenantId, businessId) } : {}),
      ...(linkage.foreignFields.length ? { foreignFields: linkage.foreignFields } : {}),
      // 离职扩展字段不在任职载荷里：其指纹也进审批版本，HR 改了离职类型等内容，旧审批页面随即失效（#388 P2-1）
      version: [payload.version, linkage.version, exitVersion(exit)].filter(Boolean).join(':'),
      processCode,
      dashboardDate: employmentDashboardDate(business.kind, payload.lastWorkDate, business.effectiveDate),
    };
  },
  async persisted(tx, ctx, snapshot) {
    // F-261 P2-1：即使业务仍在审批中，也统一关联当前命令，留给提交后消费/调度回查。
    if (!['leave', 'retirement'].includes(snapshot.approvalType)) return;
    await queueExitAccount(tx, ctx, snapshot.businessId);
  },
  async approved(tx, ctx, id) {
    await employmentTransition(tx, ctx, id, 'approve');
    // F-417③ / DEC-677：只补退休返聘批准时的派生顺延，其他任职类型保留原审批日期语义。
    if ((await businessKind(tx, ctx.tenantId, id)) !== 'retire_rehire') return;
    const latest = await employmentAdapter.snapshot(tx, ctx, id);
    return { dashboardDate: latest.dashboardDate ?? null };
  },
  rejected: (tx, ctx, id) => employmentTransition(tx, ctx, id, 'reject'),
  disapproved: (tx, ctx, id) => employmentTransition(tx, ctx, id, 'disapprove'),
  withdrawn: (tx, ctx, id) => employmentTransition(tx, ctx, id, 'withdraw'),
  resubmit: () => {
    throw approvalError('CONFLICT', 'APPROVAL_RESUBMIT_VIA_BUSINESS', '任职申请请在申请单上修改后重新提交');
  },
  async edit(tx, ctx, id, rawInput) {
    // F-479 §2.4：审批编辑不能改附件。表单整张回传时带的 attachmentRefs 与当前相同视同没改（不进字段编辑权判定），不同 400
    const { attachmentRefs, ...input } = rawInput;
    if (attachmentRefs !== undefined)
      assertRefsUnchanged((await loadExitRequest(tx, ctx.tenantId, id))?.attachmentRefs, attachmentRefs);
    // 同值回传剔除后没有业务字段变更：不调 updateEmploymentBusiness({})，动作沿用既有授权照常成功
    if (!Object.keys(input).length) return;
    await requireExitApprovalEdit(tx, ctx, id, input);
    // R2-T03 §4B / F-140：扩展字段写薄扩展行，日期变更与任职字段共用改期编排。
    const { exit, employment, datesOnly } = splitExitEdit(input);
    if (!Object.keys(exit).length || !datesOnly) {
      const expectedRevision = await businessRevision(tx, ctx.tenantId, id);
      await updateEmploymentBusiness(
        tx,
        { ...ctx, expectedRevision, reportingDisclosureAuthorize: ctx.handlingAuthorize },
        id,
        employmentPatch(employment),
        { approvalEdit: true, ...ctx.exitReschedule },
      );
    }
    if (Object.keys(exit).length) {
      const expectedRevision = await businessRevision(tx, ctx.tenantId, id);
      const patch = parseExitPatch({ ...(datesOnly ? { ...employment, ...exit } : exit), ...ctx.exitReschedule });
      const kind = (await businessKind(tx, ctx.tenantId, id)) === 'retirement' ? 'retirement' : 'leave';
      if (kind === 'retirement') assertRetirementFields(patch.fields);
      await updateExitFields(tx, { ...ctx, expectedRevision }, id, patch, { approvalEdit: true, kind });
    }
  },
};

async function personnelChange(tx: Tx, ctx: ApprovalContext, id: string) {
  const change = await loadChange(tx, { ...ctx, expectedRevision: 0 }, id);
  const subset = String(change.subset) as SubsetKind;
  if (!Object.hasOwn(SUBSETS, subset)) throw new AppError('SERVICE_UNAVAILABLE', '申请子集不存在');
  return { change, subset };
}

const personnelAdapter: BusinessAdapter = {
  async lock(tx, ctx, businessId) {
    const { change } = await personnelChange(tx, ctx, businessId);
    await lockPerson(tx, { ...ctx, expectedRevision: 0 }, String(change.employeeId));
  },
  async snapshot(tx, ctx, businessId) {
    const { change, subset } = await personnelChange(tx, ctx, businessId);
    const employeeId = String(change.employeeId);
    const values = await currentChangeValues(tx, { ...ctx, expectedRevision: 0 }, businessId);
    const originals = await changeOriginals(tx, ctx.tenantId, change, subset, values);
    const employee = await employeeHeader(tx, ctx.tenantId, employeeId);
    const today = tenantLocalDate(ctx.now, ctx.timezone);
    const current = await findCurrentRecord(tx, ctx.tenantId, employeeId, today);
    const departmentId = current?.fields.departmentId ?? null;
    return {
      approvalType: 'personnel_change',
      businessType: 'personnel_change',
      businessId,
      fieldObjectCode: SUBSETS[subset].objectCode,
      profileFields: [],
      subjectEmployeeId: employeeId,
      title: `${APPROVAL_TYPES.personnel_change.name}申请`,
      values,
      originals,
      changedFields: Object.keys(values).filter((key) => !same(values[key], originals?.[key])),
      conditionValues: {
        processCode: subsetProcessCode(subset),
        'employee.code': employee.code,
        'employee.name': employee.name,
        'employee.departmentId': departmentId,
        'request.subset': subset,
      },
      latestDepartmentId: departmentId,
      recordDepartmentId: departmentId,
      // F-326 §3.4（偏离见 PR 描述）：员工信息变更没有任职申请业务日，矩阵条件按租户当天的任职求值
      businessDate: today,
      version: `revision:${Number(change.revision)}`,
      processCode: subsetProcessCode(subset),
    };
  },
  async approved(tx, ctx, id) {
    const { change, subset } = await personnelChange(tx, ctx, id);
    if (change.recordId) {
      const live = await loadSubset(
        tx,
        { ...ctx, expectedRevision: 0 },
        String(change.employeeId),
        subset,
        String(change.recordId),
        true,
      ).catch(() => null);
      if (!live || live.deleted || Number(live.revision) !== Number(change.targetRevision)) {
        throw approvalError('CONFLICT', 'APPROVAL_BUSINESS_CONFLICT', '申请针对的记录已被修改或删除，请撤回后重新申请');
      }
    }
    await applyApprovedChangeInTransaction(tx, { ...ctx, expectedRevision: Number(change.revision) }, id);
  },
  // 驳回到发起人：申请保持待审批，可在同一实例上重提或撤回（DEC-053）。
  rejected: async () => undefined,
  async disapproved(tx, ctx, id) {
    await disapproveChangeInTransaction(tx, { ...ctx, expectedRevision: 0 }, id);
  },
  async withdrawn(tx, ctx, id) {
    await withdrawChangeInTransaction(tx, { ...ctx, expectedRevision: 0 }, id);
  },
  async resubmit(tx, ctx, id, corrections) {
    await resubmitChangeInTransaction(tx, { ...ctx, expectedRevision: 0 }, id, corrections);
  },
  edit: () => {
    // DEC-105：首版不做员工子集变更的审批中编辑（有意差异，原站可绑定，`14` §11.3）；要改内容时驳回，
    // 由申请人在同一张单上修正重提（DEC-099）。
    throw approvalError('CONFLICT', 'APPROVAL_EDIT_UNSUPPORTED', '员工子集变更不支持审批中编辑，请驳回后由申请人修正');
  },
};

export const ADAPTERS: Readonly<Record<BusinessType, BusinessAdapter>> = {
  contract: contractAdapter,
  employment: employmentAdapter,
  personnel_change: personnelAdapter,
  idp: idpAdapter,
  // R3-T04 C-08：PR-A 占位（无发起入口），PR-D 接入盘点结果审批（集合审批）
  talent_review: talentReviewAdapter,
  // BE-7 PT-4a：兼职申请（业务单 = 兼职申请，PT-4a 只有内部申请服务，公开入口随 PT-4b）
  part_time: partTimeAdapter,
  // R2 BE-14a3：Offer 审批（业务单 = Offer）与 Offer 批量审批（业务单 = 批量审批单，一单多份 Offer）
  offer: offerAdapter,
  offer_batch: offerBatchAdapter,
  // R2 BE-15b1：试用中考核 / 转正考核（业务单 = 考核记录）
  probation_assessment: assessmentAdapter,
  get entry_info_collection() {
    // 采集发起与回调共用审批引擎，模块装载时延后取适配器。
    return entryInfoCollectionAdapter;
  },
  // R2-T08 BE-10a：组织调整（业务单 = 组织调整申请单），BE-10a 为占位，BE-10c 接入真适配器
  org_adjustment: orgAdjustmentAdapter,
  // R2 BE-5d2：意向退休日期申请（业务单 = 意向申请；通过只记录，不写人事字段，A-6）
  retirement_intention: retirementIntentionAdapter,
  // R2 BE-8b2：离职交接申请（业务单 = 交接申请；通过只置已完成，不改离职状态）
  exit_handover: exitHandoverAdapter,
};
