import { CONTRACT_OBJECT, contractAction } from '@italent/domain';
import { loadContract, loadRequest, requestWriteFields, mergeFields } from '../contracts/service.js';
import { fieldsSchema, parse } from '../contracts/input.js';
import { checkFields, checkOperationScope } from '../contracts/context.js';
/**
 * 审批中心的功能权限：流程配置仅限租户级管理员（DEC-102）；管理员转交 / 干预受身份对象权限控制（DEC-080 真实字段与按钮），
 * 再按其数据范围限定到范围内员工的实例（数据范围默认为空，fail-closed）。
 * “我的待办 / 我发起的 / 通知”按接收人过滤，不需要身份权限。
 */
import { sql, type Tx, withTenant } from '@italent/db';
import {
  APPROVAL_INSTANCE_OBJECT,
  APPROVAL_OBJECTS,
  IDP_OBJECTS,
  APPROVAL_PROCESS_OBJECT,
  buttonResource,
  mayResubmit,
  MODULE_OBJECTS,
  OFFER_OBJECT,
  PERSONNEL_REQUEST_OBJECT,
  RETIREMENT_INTENTION_BUTTON,
} from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import { requirePermission } from '../../authorization.js';
import { holdFailClosed, type CommandGuard } from '../../commands.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { requireAssessmentResubmitRight } from '../employment/assessment-access.js';
import { employmentCreator } from '../employment/context.js';
import { authorizeIntentionApproval } from '../employment/retirement-intention-access.js';
import type { WholeReceipt } from '../org-adjustment/submission.js';
import type { WholeGuard } from '../org-adjustment/whole-command.js';
import type { ApproverEditRecord } from '../org-adjustment/transfer-access.js';
import { isStageMentor, mentorSourcesOf } from '../idp/plan-mentor.js';
import { registerObjectDefinition } from '../permission/catalog.js';
import {
  authorizeInTransaction,
  resolveModuleScope,
  resolveModuleScopeInTransaction,
  scopeSql,
  type ModuleScope,
} from '../permission/module-access.js';
import type { ScopeBusinessContext } from '../permission/module-contracts.js';
import { requireObjectWrite } from '../permission/object-write.js';
import { approvalError, rowsOf, type ApprovalContext } from './context.js';
import { personOfUser } from './resolver.js';
import { instanceOfTask, loadInstance } from './store.js';

for (const object of APPROVAL_OBJECTS) registerObjectDefinition(object);

const IDP_PLAN_OBJECT = IDP_OBJECTS.plan.code;

type ProcessButton =
  'create' | 'installPresets' | 'simulateByObject' | 'update' | 'newVersion' | 'publish' | 'discard' | 'simulate';

/**
 * DEC-102：流程配置权仅限租户级管理员——持有“流程矩阵”能力的企业管理员身份（租户管理员、系统管理员、矩阵管理员；
 * 矩阵管理员即专门的流程管理员）。与实例干预权（ApprovalInstance 按钮 + 数据范围）分开，部门级身份即使持有
 * 流程对象按钮也不能修改租户全局流程。原站取证与此一致（`14` §11.5，Q-M0-42）。
 */
const PROCESS_ADMIN = 'admin.process_matrix';

export async function isProcessAdmin(deps: TenantRouteDeps, ctx: TenantContext): Promise<boolean> {
  return deps.authorize({ ...ctx, action: PROCESS_ADMIN });
}

/**
 * F-326 §3.7：模拟读变量 / 矩阵当前值会披露真实人员，只有流程管理员可用；路由声明仍是 processView，
 * 所以这里在处理器内二次校验（不是管理员即拒绝，不返回部分结果）。
 */
export async function requireCurrentSourcesAdmin(deps: TenantRouteDeps, ctx: TenantContext): Promise<void> {
  if (await isProcessAdmin(deps, ctx)) return;
  throw approvalError('FORBIDDEN', 'APPROVAL_SIMULATION_CURRENT_ADMIN_ONLY', '读取变量与矩阵当前值仅限流程管理员');
}

/** 查看 / 仿真：流程管理员，或身份对象权限可查看流程。 */
export async function requireProcessView(deps: TenantRouteDeps, ctx: TenantContext): Promise<void> {
  if (await isProcessAdmin(deps, ctx)) return;
  await requirePermission(deps.authorize, { ...ctx, action: 'object.view', resource: APPROVAL_PROCESS_OBJECT });
}

export async function requireProcessButton(
  deps: TenantRouteDeps,
  ctx: TenantContext,
  button: ProcessButton,
): Promise<void> {
  if (button === 'simulate' || button === 'simulateByObject') {
    await requireProcessView(deps, ctx);
    return;
  }
  await requirePermission(deps.authorize, { ...ctx, action: PROCESS_ADMIN });
}

async function hasButton(deps: TenantRouteDeps, ctx: TenantContext, button: string, level: 'list' | 'detail') {
  return deps.authorize({
    ...ctx,
    action: 'object.button',
    resource: buttonResource(APPROVAL_INSTANCE_OBJECT, button, level),
  });
}

/**
 * 实例的数据范围谓词（对 approval_instances 别名 i）：人员维度取异动员工；“使用用户”维度取任职业务的真实创建人
 * （与任职模块的范围判断一致，F10）；兼职申请取发起人（R2-T05 P-47）。员工子集变更没有任职创建人，“使用用户”维度对其不成立（默认拒绝）。
 */
export function instanceScopeSql(ctx: TenantContext, scope: ModuleScope): SQL {
  return scopeSql(scope, {
    person: sql`i.subject_employee_id`,
    creator: sql`CASE WHEN i.business_type='employment'
      THEN ${employmentCreator(ctx.tenantId, sql`i.business_id`, true)}
      WHEN i.business_type='contract' THEN (SELECT created_by FROM contract_requests c
        WHERE c.tenant_id=i.tenant_id AND c.id=i.business_id)
      WHEN i.business_type='part_time' THEN (SELECT q.initiator_user_id FROM part_time_requests q
        WHERE q.tenant_id=i.tenant_id AND q.id=i.business_id)
      WHEN i.business_type='retirement_intention' THEN (SELECT r.initiator_user_id FROM retirement_intentions r
        WHERE r.tenant_id=i.tenant_id AND r.id=i.business_id) END`,
  });
}

async function requireSelfServiceSubmit(deps: TenantRouteDeps, ctx: TenantContext) {
  await requirePermission(deps.authorize, {
    ...ctx,
    action: 'object.button',
    resource: buttonResource(PERSONNEL_REQUEST_OBJECT, 'self-service-submit', 'list'),
  });
}

/** Offer 两类审批（BE-14a3）：业务单是 Offer / 批量审批单，范围与权限按 Offer 对象判定，不落进任职记录的默认分支。 */
const OFFER_BUSINESS_TYPES = ['offer', 'offer_batch'];
const isOfferBusiness = (businessType: string) => OFFER_BUSINESS_TYPES.includes(businessType);

/**
 * Offer 实例的数据范围谓词（对 approval_instances 别名 i）：单个 Offer 按录用部门（组织维度）/ 创建人（使用用户维度）；
 * 批量单要求**每一份**子表 Offer 都在范围内（一份范围外即整单不在范围，P1-01）。Offer 已删除时不在范围（fail-closed）。
 */
function offerInstanceScopeSql(scope: ModuleScope): SQL {
  const inScope = scopeSql(scope, { org: sql`o.department_id`, creator: sql`o.created_by` });
  return sql`(CASE WHEN i.business_type='offer' THEN EXISTS (SELECT 1 FROM offers o
      WHERE o.tenant_id=i.tenant_id AND o.id=i.business_id AND ${inScope})
    ELSE EXISTS (SELECT 1 FROM offer_batch_approval_items b WHERE b.tenant_id=i.tenant_id AND b.batch_id=i.business_id)
      AND NOT EXISTS (SELECT 1 FROM offer_batch_approval_items b
        JOIN offers o ON o.tenant_id=b.tenant_id AND o.id=b.offer_id
        WHERE b.tenant_id=i.tenant_id AND b.batch_id=i.business_id AND NOT COALESCE((${inScope}), false)) END)`;
}

/**
 * Offer 审批的发起人复核（P1-01，DEC-455）：与发起入口同一口径——Offer 对象编辑开关 + 本单关联的每一份 Offer 都在当前
 * Offer 范围内（与 runOfferWrite 事务内同一解析），不看任职撤回按钮与任职范围。在调用方事务内按当前授权判定。
 */
async function requireOfferOwnerRight(deps: TenantRouteDeps, ctx: TenantContext, tx: Tx, instanceId: string) {
  const authorize = authorizeInTransaction(deps.authorize, tx);
  await requirePermission(authorize, { ...ctx, action: 'object.update', resource: OFFER_OBJECT, fields: [] });
  const scope = await resolveModuleScopeInTransaction(deps, ctx, tx, OFFER_OBJECT);
  const [covered] = rowsOf(
    await tx.execute(sql`SELECT 1 FROM approval_instances i WHERE i.tenant_id=${ctx.tenantId}
      AND i.id=${instanceId}::uuid AND ${offerInstanceScopeSql(scope)}`),
  );
  if (!covered) throw approvalError('FORBIDDEN', 'APPROVAL_SCOPE_DENIED', '该申请已不在您的数据范围内');
}

/**
 * 撤回命令的事务内复核（P1-01）：Offer 两类在命令事务内、首次执行与同键重放都按当前权限再判一次；其他业务类型的撤回
 * 仍只在路由前置复核（requireWithdrawRight），行为不变。
 */
export function withdrawGuard(deps: TenantRouteDeps, ctx: TenantContext, instanceId: string): CommandGuard {
  return {
    before: async (tx) => {
      const instance = await loadInstance(tx, ctx.tenantId, instanceId);
      if (isOfferBusiness(instance.businessType)) await requireOfferOwnerRight(deps, ctx, tx, instanceId);
      // 意向退休申请：在撤回按钮 / 员工范围前置之外，再过写范围（申请时部门快照 + 发起人），两道都过才执行
      if (instance.businessType === 'retirement_intention')
        await authorizeIntentionApproval(tx, deps, ctx, instance.businessId);
      if (instance.businessType === 'org_adjustment') await orgAdjustmentOwner(tx, deps, ctx, instance, 'withdraw');
    },
  };
}

/**
 * 组织调整（R2-T08 §6.3，BE-10c）：审批中心撤回 / 重提与申请单路由 11 / 10 同一口径——撤回无按钮，重提按提交判编辑按钮
 * 与全部明细涉及的组织；都锁申请单后判主体组织与调整范围。动态加载：组织调整适配器在审批模块的静态依赖链上。
 */
async function orgAdjustmentOwner(
  tx: Tx,
  deps: TenantRouteDeps,
  ctx: TenantContext,
  instance: { readonly businessId: string },
  mode: 'withdraw' | 'resubmit',
  lock = true,
) {
  const { authorizeOwnerOf } = await import('../org-adjustment/submission.js');
  return authorizeOwnerOf(tx, deps, ctx, instance.businessId, mode, lock);
}

/**
 * 审批中编辑 / 编辑并同意的同键重放复核（第 3 轮 P2-1）：只在重放时按审批人当前授权再判一遍首次成功的编辑，首次执行的
 * 错误码与顺序不变。目前只有组织调整在审批中开放明细编辑；其他业务类型不做事。
 */
export function approvalEditGuard(
  ctx: ApprovalContext,
  taskId: string,
  fields: Readonly<Record<string, unknown>> | undefined,
): CommandGuard | undefined {
  if (!fields || !Object.keys(fields).length) return undefined;
  return {
    before: async () => undefined,
    replayed: async (tx, result) => {
      const instance = await loadInstance(tx, ctx.tenantId, await instanceOfTask(tx, ctx.tenantId, taskId));
      if (instance.businessType !== 'org_adjustment') return;
      const { replayApproverEdit } = await import('../org-adjustment/approval-edit.js');
      const records = (result.body as { editRecords?: unknown[] }).editRecords ?? [];
      await replayApproverEdit(tx, ctx, instance.businessId, fields, records as ApproverEditRecord[]);
    },
  };
}

/**
 * 重提命令的事务内复核（DEC-455，BE-15b1 第 1 轮 P1-1）：试用期考核的重提在命令事务内、首次执行与同键重放都按当前权限
 * 再判一次，与考核发起 / 修改共用同一个检查入口（创建权限、按钮、字段权限、考核数据范围）；其他业务类型的重提行为不变。
 */
export function resubmitGuard(
  deps: TenantRouteDeps,
  ctx: TenantContext,
  instanceId: string,
  corrections: Readonly<Record<string, unknown>> = {},
  whole = false,
): WholeGuard & { checkAdjustmentRevision(): Promise<WholeReceipt> } {
  let lockedReceipt: WholeReceipt | undefined;
  let snapshotRevision: number | undefined;
  let lockedRevision: number | undefined;
  return {
    whole,
    before: async (tx, lock = true) => {
      const instance = await loadInstance(tx, ctx.tenantId, instanceId);
      if (instance.businessType === 'probation_assessment')
        await requireAssessmentResubmitRight(tx, deps, ctx, instance.businessId, corrections);
      if (instance.businessType === 'retirement_intention')
        await authorizeIntentionApproval(tx, deps, ctx, instance.businessId, { fields: corrections });
      if (instance.businessType === 'org_adjustment') {
        if (!lock && !mayResubmit(instance.initiatorUserId, ctx.userId)) {
          throw approvalError('FORBIDDEN', 'APPROVAL_NOT_INITIATOR', '只有原发起人可以重新提交');
        }
        const { revision, receipt } = await orgAdjustmentOwner(tx, deps, ctx, instance, 'resubmit', lock);
        if (lock) {
          lockedRevision = revision;
          lockedReceipt = receipt || undefined;
        } else snapshotRevision = revision;
      }
    },
    replayed: async (tx, result) => {
      if (!whole) return;
      const instance = await loadInstance(tx, ctx.tenantId, instanceId);
      const { replayResubmit } = await import('../org-adjustment/submission.js');
      await replayResubmit(tx, deps, ctx, instance, result.body);
    },
    checkAdjustmentRevision: async () => {
      if (snapshotRevision !== undefined && snapshotRevision === lockedRevision && lockedReceipt) return lockedReceipt;
      const error = new AppError('REVISION_CONFLICT', '申请单已被修改，请刷新后重试');
      // 已判完锁内权限且台账未命中。保留本次拒绝，避免失败回查时再次变化的字段权将 409 改成 403。
      await holdFailClosed(error);
      throw error;
    },
  };
}

/**
 * 审批侧撤回时复核发起人当前权限（PR #35 第二轮 C-非5）：任职申请须仍持有任职撤回按钮与编辑权，
 * 且该业务仍在其数据范围内（含“创建人 = 本人”，F10）；员工子集变更须仍可使用自助申请入口。发起人身份在命令内校验。
 */
export async function requireWithdrawRight(deps: TenantRouteDeps, ctx: TenantContext, instanceId: string) {
  const instance = await withTenant(deps.db, ctx.tenantId, (tx) => loadInstance(tx, ctx.tenantId, instanceId));
  if (instance.businessType === 'personnel_change') {
    await requireSelfServiceSubmit(deps, ctx);
    return;
  }
  if (isOfferBusiness(instance.businessType)) {
    await withTenant(deps.db, ctx.tenantId, (tx) => requireOfferOwnerRight(deps, ctx, tx, instanceId));
    return;
  }
  // 组织调整：撤回没有按钮，权限只在命令守卫内（锁申请单后）判，见 withdrawGuard
  if (instance.businessType === 'org_adjustment') return;
  // 发展计划（DEC-318 K-39）：所有者撤回按计划的编辑权、编辑按钮与 IDP 范围复核（IDP 没有单独的撤回按钮）
  const objectCode =
    instance.businessType === 'contract'
      ? CONTRACT_OBJECT
      : instance.businessType === 'idp'
        ? IDP_PLAN_OBJECT
        : MODULE_OBJECTS.employmentRecord.code;
  const withdrawButton =
    { contract: 'withdraw', idp: 'update', retirement_intention: RETIREMENT_INTENTION_BUTTON }[
      instance.businessType as string
    ] ?? 'Employment.Withdraw';
  await requireObjectWrite(deps.authorize, ctx, { objectCode, operation: 'update', payload: {} });
  await requirePermission(deps.authorize, {
    ...ctx,
    action: 'object.button',
    resource: buttonResource(objectCode, withdrawButton, 'detail'),
  });
  const scope = await resolveModuleScope(deps, ctx, undefined, objectCode, `${objectCode}.list`);
  const predicate = instanceScopeSql(ctx, scope);
  const [covered] = rowsOf(
    await withTenant(deps.db, ctx.tenantId, (tx) =>
      tx.execute(sql`SELECT 1 FROM approval_instances i WHERE i.tenant_id=${ctx.tenantId}
        AND i.id=${instanceId}::uuid AND ${predicate}`),
    ),
  );
  if (!covered) throw approvalError('FORBIDDEN', 'APPROVAL_SCOPE_DENIED', '该申请已不在您的数据范围内');
}

/**
 * 发展计划所有者的重提（DEC-113 / DEC-318 K-39，PR #115 第 3 轮 R2-1）：与撤回同一口径——计划编辑权、编辑按钮
 * （IDP 没有单独的撤回 / 重提按钮）与 IDP 范围（K-50），在调用方事务内按当前授权解析。
 */
async function requireIdpOwnerRight(deps: TenantRouteDeps, ctx: TenantContext, tx: Tx, instanceId: string) {
  const authorize = authorizeInTransaction(deps.authorize, tx);
  await requireObjectWrite(authorize, ctx, { objectCode: IDP_PLAN_OBJECT, operation: 'update', payload: {} });
  await requirePermission(authorize, {
    ...ctx,
    action: 'object.button',
    resource: buttonResource(IDP_PLAN_OBJECT, 'update', 'detail'),
  });
  const scope = await resolveModuleScopeInTransaction(deps, ctx, tx, IDP_PLAN_OBJECT, `${IDP_PLAN_OBJECT}.list`);
  const [covered] = rowsOf(
    await tx.execute(sql`SELECT 1 FROM approval_instances i WHERE i.tenant_id=${ctx.tenantId}
      AND i.id=${instanceId}::uuid AND ${instanceScopeSql(ctx, scope)}`),
  );
  if (!covered) throw approvalError('FORBIDDEN', 'APPROVAL_SCOPE_DENIED', '该申请已不在您的数据范围内');
}

// 合同的事务内复核沿用 void；路由首判复用已读的业务类型，仅组织调整接快照。
type ResubmitType<T> = T extends Tx ? never : 'org_adjustment';

/**
 * DEC-113 / F3：重提只由原发起人进行，并按首次提交复核其当前权限——员工子集变更须仍持有自助申请按钮，且账号仍绑定
 * 异动本人（自助申请的范围就是本人）；发展计划按所有者当前的计划编辑权、按钮与 IDP 范围。任职申请经任职模块的“提交”重提，那里按任职权限校验，审批侧命令直接拒绝。
 */
export async function requireResubmitRight<T extends Tx | undefined = undefined>(
  deps: TenantRouteDeps,
  ctx: TenantContext,
  instanceId: string,
  corrections: Readonly<Record<string, unknown>> = {},
  transaction?: T,
): Promise<void | ResubmitType<T>> {
  const read = async (tx: Tx) => ({
    instance: await loadInstance(tx, ctx.tenantId, instanceId),
    person: await personOfUser(tx, ctx.tenantId, ctx.userId),
  });
  const { instance, person } = transaction ? await read(transaction) : await withTenant(deps.db, ctx.tenantId, read);
  if (!mayResubmit(instance.initiatorUserId, ctx.userId)) {
    throw approvalError('FORBIDDEN', 'APPROVAL_NOT_INITIATOR', '只有原发起人可以重新提交');
  }
  if (!transaction && instance.businessType === 'org_adjustment') return instance.businessType as ResubmitType<T>;
  if (instance.businessType === 'idp') {
    const check = (tx: Tx) => requireIdpOwnerRight(deps, ctx, tx, instanceId);
    await (transaction ? check(transaction) : withTenant(deps.db, ctx.tenantId, check));
    return;
  }
  if (instance.businessType === 'contract') {
    corrections = parse(fieldsSchema, corrections);
    const check = async (tx: Tx) => {
      const scope = await resolveModuleScopeInTransaction(deps, ctx, tx, CONTRACT_OBJECT, `${CONTRACT_OBJECT}.list`);
      const request = await loadRequest(tx, ctx.tenantId, instance.businessId);
      const authorize = authorizeInTransaction(deps.authorize, tx);
      await requirePermission(authorize, {
        ...ctx,
        action: 'object.button',
        resource: buttonResource(
          CONTRACT_OBJECT,
          contractAction(request.operation, request.mode),
          request.operation === 'create' ? 'list' : 'detail',
        ),
      });
      const context = {
        ...ctx,
        scope,
        authorize,
        now: deps.clock(),
        commandId: '',
        expectedRevision: 0,
      };
      const target = request.targetId ? await loadContract(tx, ctx.tenantId, request.targetId) : null;
      await checkOperationScope(tx, context, request, target);
      await checkFields(
        context,
        request.operation === 'create' ? 'create' : 'update',
        mergeFields(requestWriteFields(request), corrections),
      );
    };
    if (transaction) await check(transaction);
    else await withTenant(deps.db, ctx.tenantId, check);
  }
  if (instance.businessType !== 'personnel_change') return;
  await requireSelfServiceSubmit(deps, ctx);
  if (!person || person !== instance.subjectEmployeeId) {
    throw approvalError('FORBIDDEN', 'APPROVAL_NOT_SELF', '账号已不再绑定该员工，不能重新提交本人申请');
  }
}

/** 管理员按钮 + 员工数据范围；返回限定实例的 SQL 谓词（对 approval_instances 别名 i）。 */
export async function adminScope(
  deps: TenantRouteDeps,
  ctx: TenantContext,
  buttons: readonly ('adminTransfer' | 'adminIntervene' | 'adminLogs')[],
): Promise<SQL | null> {
  let allowed = false;
  for (const button of buttons)
    allowed ||= await hasButton(deps, ctx, button, button === 'adminLogs' ? 'list' : 'detail');
  if (!allowed) return null;
  return byBusinessScope(ctx, listScopeOf(deps, ctx));
}

/** 各业务对象的列表页范围（任职记录 / 合同 / IDP 计划）。 */
const listScopeOf = (deps: TenantRouteDeps, ctx: TenantContext) => (objectCode: string) =>
  resolveModuleScope(deps, ctx, undefined, objectCode, `${objectCode}.list`);

/**
 * F-067：转交 / 改派目标须在操作人对该实例业务对象的管理范围内（IDP-R16“受管理单元限制”）。`inScope` 对 approval_instances
 * 别名 i，只取实例的业务类型来选范围对象（与实例范围同一映射，DEC-043），目标员工按人员 / 组织维度判断；“使用用户”
 * 维度针对的是业务创建人，对目标员工不成立（默认拒绝）。
 * `exception`：范围外也可作为目标的例外（DEC-358①，同 DEC-354）——IDP 审批待办的目标可以是该计划当前的指导人 / 带教人。
 */
export interface TargetScope {
  readonly inScope: (employeeId: string) => SQL;
  readonly exception: (
    tx: Tx,
    instance: { readonly businessType: string; readonly businessId: string },
    employeeId: string,
  ) => Promise<boolean>;
}

export async function adminTargetScope(
  deps: TenantRouteDeps,
  ctx: TenantContext & ScopeBusinessContext,
): Promise<TargetScope> {
  const scopes = await businessScopes(listScopeOf(deps, ctx));
  const mentorSources = await mentorSourcesOf(deps, ctx);
  return {
    inScope: (employeeId) => perBusinessType(scopes, (scope) => scopeSql(scope, { person: sql`${employeeId}::uuid` })),
    exception: async (tx, instance, employeeId) =>
      instance.businessType === 'idp' &&
      (await isStageMentor(tx, ctx.tenantId, instance.businessId, employeeId, mentorSources)),
  };
}

interface BusinessScopes {
  readonly employment: ModuleScope;
  readonly contract: ModuleScope;
  readonly idp: ModuleScope;
  readonly offer: ModuleScope;
  readonly orgAdjustment: ModuleScope;
}

async function businessScopes(resolve: (objectCode: string) => Promise<ModuleScope>): Promise<BusinessScopes> {
  return {
    employment: await resolve(MODULE_OBJECTS.employmentRecord.code),
    contract: await resolve(CONTRACT_OBJECT),
    idp: await resolve(IDP_PLAN_OBJECT),
    offer: await resolve(OFFER_OBJECT),
    orgAdjustment: await resolve(MODULE_OBJECTS.orgAdjustment.code),
  };
}

/**
 * 各业务实例按所属应用的数据范围判断（DEC-043）：合同按合同对象，发展计划按 IDP 应用（计划对象，K-50：员工当前任职
 * 在范围内），Offer / Offer 批量审批按 Offer 对象（BE-14a3 P1-01 同类：offerPredicate 缺省同 predicate）。
 * 组织调整按申请单对象的审批主体组织；其余（任职、员工子集）按任职记录。
 * IDP、Offer 都不能落进任职记录的 TenantBase 范围（PR #115 第 2 轮 P1）。
 */
function perBusinessType(
  scopes: BusinessScopes,
  predicate: (scope: ModuleScope) => SQL,
  offerPredicate: (scope: ModuleScope) => SQL = predicate,
  orgAdjustmentPredicate: (scope: ModuleScope) => SQL = predicate,
): SQL {
  return sql`((i.business_type='contract' AND ${predicate(scopes.contract)})
    OR (i.business_type='idp' AND ${predicate(scopes.idp)})
    OR (i.business_type IN ('offer','offer_batch') AND ${offerPredicate(scopes.offer)})
    OR (i.business_type='org_adjustment' AND ${orgAdjustmentPredicate(scopes.orgAdjustment)})
    OR (i.business_type NOT IN ('contract','idp','offer','offer_batch','org_adjustment')
      AND ${predicate(scopes.employment)}))`;
}

/** R2-T08 §4.1 / §9.2：按申请单审批主体组织判断，业务头不存在或租户不一致时看全部也不能放行。 */
function orgAdjustmentInstanceScopeSql(scope: ModuleScope): SQL {
  const inScope = scopeSql(scope, { org: sql`a.approval_subject_org_id` });
  return sql`EXISTS (SELECT 1 FROM org_adjustments a
    WHERE a.tenant_id=i.tenant_id AND a.id=i.business_id AND ${inScope})`;
}

async function byBusinessScope(ctx: TenantContext, resolve: (objectCode: string) => Promise<ModuleScope>) {
  return perBusinessType(
    await businessScopes(resolve),
    (scope) => instanceScopeSql(ctx, scope),
    offerInstanceScopeSql,
    orgAdjustmentInstanceScopeSql,
  );
}

/**
 * DEC-123：某成员（替代人）的数据范围对实例的谓词，在调用方事务内解析（成员停用的平台事务内使用）。
 * 与管理员范围同一对象与页面（任职记录列表），但不要求管理员按钮——这是系统自动接管，不是该成员的操作。
 */
export async function memberInstanceScope(deps: TenantRouteDeps, ctx: TenantContext, tx: Tx): Promise<SQL> {
  return byBusinessScope(ctx, (objectCode) =>
    resolveModuleScopeInTransaction(deps, ctx, tx, objectCode, `${objectCode}.list`),
  );
}
