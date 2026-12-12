import { validateProvinceCode } from '../insurance/province-code.js';
import { CUSTOM_FIELD_OBJECT_TYPES } from '@italent/domain';
import { withEstablishmentConfirmation } from './activation-checks.js';
import { deleteConfirmed, splitConfirmed } from './establishment-confirmation.js';
import { customFieldWriteGuard } from './custom-field-guard.js';
import { listVisibleCustomFields } from '../personnel/custom-field-directory.js';
import { composeBusiness, disclosedBy, selectEmploymentRead, type EmploymentRead } from './approval-content.js';
import { registerEmploymentFormRoutes } from './employment-form-routes.js';
import { registerEmploymentTypeRoutes } from './employment-type-routes.js';
import { requireEmployeeTransferBusiness } from '../transfer/employee-policy.js';
import { lockImportParticipants } from './forward-import.js';
import { lockTransferParticipants } from './transfer-locks.js';
import { listCompletionTodos } from '../transfer/completion.js';
import { requireTransferButton } from '../transfer/access.js';
import { eq, permissionUserPersonLinks, sql, type Tx, withTenant } from '@italent/db';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { requirePermission } from '../../authorization.js';
import { AppError } from '../../errors.js';
import { pauseDisclosureHandler } from '../org-adjustment/pause-disclosure.js';
import type { TenantRouteDeps, TenantRouteModule } from '../../routes.js';
import { tenantOf, type TenantEnv } from '../../tenant-context.js';
import { authorizeInTransaction, getModuleViewableFields } from '../permission/module-access.js';
import { provisionEmployeeUser } from '../permission/user-provisioning.js';
import {
  readSettings,
  updateSettings,
  createCustomField,
  fieldInput,
  optionsInput,
  setCustomFieldOptions,
  setCustomFieldInheritance,
  listCustomFields,
} from './configuration.js';
import {
  readContext,
  readPageContext,
  jsonBody,
  pageQuery,
  revision,
  queryDate,
  runWrite,
  commandContext,
  uuidParam,
  requireEmployeeInScope,
  requireEmploymentScope,
  requireEmploymentWrite,
  requirePlaceRegionPreviewWrite,
  requireScopedEmploymentObject,
  trimEmploymentResponse,
  EMPLOYEE_OBJECT,
  EMPLOYMENT_OBJECT,
} from './context.js';
import { createEmployee, employeeName, getEmployee, listEmployees } from './employees.js';
import { EmploymentError } from './errors.js';
import { normalizeEmploymentInput, normalizeBusinessPatch, rejectPlaceRegionInput } from './fields.js';
import { previewEmploymentEditForwardUpdate, previewEmploymentForwardUpdate } from './forward-preview.js';
import { createExitApplication } from './exit-application.js';
import { isCancelReplay, isCancellableState } from './exit-cancel.js';
import {
  businessState,
  isExitKind,
  loadExitRequest,
  requireExitGate,
  withAckWarnings,
  type ExitOperation,
  type ExitGateTarget,
} from './exit-gate.js';
import { splitExitOptions } from './exit-initiation.js';
import { importEmploymentRecords, normalizeEmploymentImport, previewEmploymentImport } from './forward-import.js';
import { requireSavedValuesApplicable } from './field-origin-write.js';
import { editEmploymentRecord } from './record-edit.js';
import { deleteEmploymentRecord, normalizeRecordDelete } from './record-delete.js';
import { discloseLegacyLinkedBlock, discloseRecordDeleteBlock } from './record-delete-disclosure.js';
import { exitCommandGuard } from './exit-guards.js';
import {
  importWriteGuard,
  type CreateTarget,
  recordDeleteGuard,
  recordEditGuard,
  requireBusinessWriteScope,
  type EditTarget,
} from './replay-guard.js';
import { prepareInheritance, inheritancePreview } from './inheritance.js';
import { lockEmploymentBusiness, lockEmploymentEmployee } from './record-store.js';
import { listEmploymentRecords, loadEmploymentBusiness, loadEmploymentRecord } from './read-model.js';
import {
  createEmploymentBusiness,
  NEW_CYCLE_KINDS,
  requireSavedBusiness,
  updateEmploymentBusiness,
} from './write-service.js';
import { retryActivation } from './activation-service.js';
import { assertRetryReceiptVisible } from './late-termination-disclosure.js';
import { listActivationTodos } from './activation-store.js';
import { transitionEmployment } from './transitions.js';
import { requireEmploymentTransitionWrite } from './transition-access.js';
import { employmentWithdrawalFailure } from './withdraw-eligibility.js';
import {
  disclosePendingApplications,
  PendingApplicationError,
  LinkedChangesError,
  ReportingCycleDeletionError,
} from './deletion-guards.js';
import { visibleEmploymentRecords } from './visibility.js';
import { frozenOriginRows, liveOriginRows, loadOriginFacts } from './field-origins-read.js';
import { decideEmploymentRead } from './read-decision.js';
import { employmentApprovalHooks } from './approval-hooks.js';
import type { EmploymentBusiness, EmploymentBusinessPatch, EmploymentContext } from './types.js';
import { registerTransferRoutes } from '../transfer/routes.js';
import { requireTransferSource } from '../transfer/access.js';
import {
  requireDirectTransfer,
  requirePendingManagerReferences,
  transferBusinessContext,
} from '../transfer/service.js';
import { sameOrderScopeGuard, sameOrderWriteGuard, transferReceiptNames } from '../transfer/same-order-guard.js';
import { batchEditEmploymentRecords, normalizeBatchEdit } from './batch-edit.js';
import { recordOperationLog } from '../../audit/record.js';
import { auditActor } from '../../system-actor.js';
import { rawImportRows, withFailedImportLog } from '../../audit/record.js';
import { failedImportAnchors, importedItems } from './import-audit.js';
import { policedSub } from '../../route-policy/index.js';
import { EMPLOYMENT_POLICIES } from './policy.js';
import { registerExitRoutes, runExitCancel } from './exit-routes.js';
import { registerAllPeople } from './all-people.js';
import { registerRecordList } from './record-list.js';
import { registerRetirementRoutes } from './retirement-routes.js';
import { assertNoRehireKeys } from './retirement-rehire.js';
import { registerAutoAssessmentRoutes } from './auto-assessment-routes.js';
import { registerAutoRegularizationRoutes } from './auto-regularization-routes.js';
import { registerRetirementRuleRoutes } from './retirement-rule-routes.js';
import { registerRetirementIntentionRoutes } from './retirement-intention-routes.js';
import { registerAssessmentRoutes } from './assessment-routes.js';
import { registerBlacklistRoutes } from './blacklist-routes.js';
import { registerExitHandoverRoutes } from './exit-handover-routes.js';
import { assertEntryOptionsAllowed, splitEntryOptions } from './entry-options.js';
import { registerEntrySignRoutes } from './entry-esign-routes.js';
import { registerEntryRoutes } from './entry-routes.js';
import { registerEntryEmailRoutes } from './entry-email-routes.js';
import { registerInternRoutes } from './intern-routes.js';
import {
  createRegularizationViaBusinesses,
  registerProbationRoutes,
  splitProbationResult,
} from './probation-routes.js';
import { installPartTime } from './part-time/install.js';
import { registerPartTimeRequestRoutes } from './part-time/request-routes.js';
import { registerPartTimeRoutes } from './part-time/routes.js';
import {
  isRegularizationEntryKind,
  patchedProbationResult,
  updateRegularizationApplication,
} from './regularization.js';
import { installExitAccount } from './exit-account-hooks.js';
import { registerExitAccountRoutes } from './exit-account-routes.js';

export const registerEmploymentRoutes: TenantRouteModule = (router, deps) => {
  // F-039：子应用套本模块登记表（EMPLOYMENT_POLICIES），注册行不变、处理函数不变
  const module = policedSub(router, EMPLOYMENT_POLICIES, () => new Hono<TenantEnv>());
  module.onError((error, c) => {
    if (error instanceof EmploymentError) {
      return c.json({ error: { code: error.code, message: error.message, details: error.details } }, error.status);
    }
    // 执行暂停（组织调整）的编号按查看人的调整单可见性披露，其余错误同 handleError（F-342 / F-355）
    return pauseDisclosureHandler(deps)(error, c);
  });
  // R2-T05 §4.9：兼职的钩子 / 探针装配点，生产与测试都经 createApp 必经此处
  installPartTime();
  installExitAccount();
  registerExitAccountRoutes(module, deps);
  registerTransferRoutes(module, deps);
  registerEmployees(module, deps);
  registerEmployeeRecords(module, deps);
  registerRecordList(module, deps);
  registerAllPeople(module, deps);
  registerInheritancePreview(module, deps);
  registerBusinesses(module, deps);
  registerFieldOrigins(module, deps);
  registerActivation(module, deps);
  registerForwardUpdates(module, deps);
  registerRecordDelete(module, deps);
  registerBatchEdit(module, deps);
  registerSettings(module, deps);
  registerCustomFields(module, deps);
  registerExitRoutes(module, deps, authorizeBusinessWrite);
  registerRetirementRoutes(module, deps, authorizeBusinessWrite);
  registerBlacklistRoutes(module, deps);
  registerExitHandoverRoutes(module, deps);
  registerEntryRoutes(module, deps, authorizeBusinessWrite);
  registerEntrySignRoutes(module, deps);
  registerEntryEmailRoutes(module, deps, authorizeBusinessWrite);
  registerInternRoutes(module, deps);
  registerProbationRoutes(module, deps, authorizeBusinessWrite);
  registerAutoRegularizationRoutes(module, deps);
  registerRetirementRuleRoutes(module, deps);
  registerEmploymentFormRoutes(module, deps);
  registerEmploymentTypeRoutes(module, deps);
  registerRetirementIntentionRoutes(module, deps);
  registerAutoAssessmentRoutes(module, deps);
  registerAssessmentRoutes(module, deps);
  registerPartTimeRoutes(module, deps);
  registerPartTimeRequestRoutes(module, deps);
  router.route('/api/tenant/employment', module);
};

/** 登录邮箱不是人员字段：建档 / 入职时交给权限模块的用户端口（DEC-128；入职必填，DEC-140），不参与任职字段权限校验。 */
const loginEmail = z.email().max(320).optional();

function registerEmployees(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.post('/employees', async (c) => {
    const ctx = await readContext(c, deps, 'object.create', revision(c), undefined, EMPLOYEE_OBJECT);
    const input = parse(
      z.strictObject({
        code: z.string().trim().min(1).max(100),
        name: z.string().trim().min(1).max(200),
        loginEmail,
      }),
      await jsonBody(c),
    );
    const profile = { code: input.code, name: input.name };
    await requireEmploymentWrite(ctx, 'create', profile, 'Employee.Create', EMPLOYEE_OBJECT);
    // DEC-121（保持 DEC-081）：新员工尚无任职鉴权字段，仅显式看全部范围可创建；开通预置只覆盖职务、编制方案。
    requireEmploymentScope(ctx);
    return runWrite(c, deps, ctx, input, async (tx, context) => {
      const employee = await createEmployee(tx, context, profile);
      // DEC-128：建档即在同一事务内自动创建并绑定租户用户（AC-PRM-31）
      await provisionEmployeeUser(tx, context, {
        employeeId: employee.id,
        loginEmail: input.loginEmail,
        displayName: employee.name,
      });
      return { status: 201, body: employee };
    });
  });
  router.get('/employees', async (c) => {
    const ctx = await readPageContext(c, deps, 'list', undefined, EMPLOYEE_OBJECT);
    const page = pageQuery(c);
    await requireViewableFilters(deps, ctx, ['employeeStatus', 'entryStatus'], (key) => c.req.query(key));
    const view = parse(z.literal('labor').optional(), c.req.query('view'));
    if (view === 'labor') {
      const visible = await getModuleViewableFields(deps, ctx, EMPLOYMENT_OBJECT);
      if (visible && ['employmentForm', 'employType', 'employeeStatus'].some((key) => !visible.has(key)))
        throw new AppError('FORBIDDEN', '劳务视图筛选字段不可查看');
    }
    const items = await withTenant(deps.db, ctx.tenantId, (tx) =>
      listEmployees(
        tx,
        ctx.tenantId,
        queryDate(c, ctx),
        page,
        {
          view,
          code: c.req.query('code'),
          name: c.req.query('name'),
          status: parse(z.enum(['pending', 'employed', 'left', 'retired']).optional(), c.req.query('status')),
          // F-022：按当前人员状态 / 入职状态筛选（原站编码）
          employeeStatus: parse(z.coerce.number().int().optional(), c.req.query('employeeStatus')),
          entryStatus: parse(z.coerce.number().int().optional(), c.req.query('entryStatus')),
        },
        ctx.scope,
      ),
    );
    return c.json({
      items: await trimEmploymentResponse(deps, ctx, items),
      page: page.page,
      pageSize: page.pageSize,
      hasDataPermission: ctx.scope?.hasDataPermission ?? true,
    });
  });
  router.get('/employees/:id', async (c) => {
    const id = uuidParam(c);
    const ctx = await readPageContext(c, deps, 'detail', id, EMPLOYEE_OBJECT);
    const employee = await withTenant(deps.db, ctx.tenantId, (tx) =>
      getEmployee(tx, ctx.tenantId, id, queryDate(c, ctx), ctx.scope),
    );
    if (!employee) throw new AppError('NOT_FOUND', '员工不存在');
    return c.json(await trimEmploymentResponse(deps, ctx, employee));
  });
  registerEmployeeBusinessCreate(router, deps);
}

function registerEmployeeBusinessCreate(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.post('/employees/:id/businesses', async (c) => {
    const id = uuidParam(c);
    const ctx = await readContext(c, deps, 'object.create', revision(c), id);
    const { rawInput: unconfirmed, confirmed } = splitConfirmed(await jsonBody(c));
    const { rawInput: body, probationResult } = splitProbationResult(unconfirmed);
    // 转正经 regularization.ts 的单一入口（试用结果必填、F-205 默认转正日期），与 /regularizations 同一套
    if (isRegularizationEntryKind((body as { kind?: unknown } | null)?.kind))
      return createRegularizationViaBusinesses(c, deps, ctx, id, body, probationResult);
    if (probationResult !== undefined) throw new AppError('VALIDATION_FAILED', '只有转正业务可以提供试用结果');
    // 同时返聘只经退休专用入口（R2-T04 §8.2）：通用入口见到 reEmployed / rehire 直接 400，不落到“未知字段”的泛化报错
    assertNoRehireKeys(body);
    const { rawInput: withoutEmail, email } = splitLoginEmail(body);
    const { rawInput: withoutExit, exit } = splitExitOptions(withoutEmail);
    const { rawInput, entry } = splitEntryOptions(withoutExit);
    const input = normalizeEmploymentInput(ctx, rawInput);
    assertEntryOptionsAllowed(input, entry);
    if (email !== undefined && !NEW_CYCLE_KINDS.includes(input.kind)) {
      throw new AppError('VALIDATION_FAILED', '只有入职类业务可以提供登录邮箱');
    }
    if (!isExitKind(input.kind) && Object.keys(exit).length)
      throw new AppError('VALIDATION_FAILED', '只有离职或退休业务可以提供离职字段');
    await requireEmploymentWrite(ctx, 'create', rawInput as object, 'Employment.Create');
    if (input.kind === 'transfer') {
      await withTenant(deps.db, ctx.tenantId, async (tx) => {
        await requireTransferSource(tx, ctx, id, 'hr');
        if (input.mode === 'direct') await requireDirectTransfer(tx, ctx);
      });
    }
    if (input.fields.departmentId !== undefined) requireEmploymentScope(ctx, id, input.fields.departmentId);
    if (isExitKind(input.kind)) rejectPlaceRegionInput(input.fields);
    const gate: ExitGateTarget = {
      employeeId: id,
      kind: input.kind,
      initiation: 'hr',
      mode: input.mode,
      lastWorkDate: input.lastWorkDate!,
      exit,
    };
    const guard = isExitKind(input.kind)
      ? exitCommandGuard(deps, ctx, 'create', gate, { departmentId: input.fields.departmentId }, (_tx, scoped) =>
          requireGenericCreateRights(scoped, rawInput as object),
        )
      : genericCreateGuard(deps, ctx, id, input, rawInput as object);
    return runWrite(
      c,
      deps,
      ctx,
      { ...input, loginEmail: email, entry, exit, ...(confirmed === undefined ? {} : { confirmed }) },
      async (tx, context) => {
        if (isExitKind(input.kind)) {
          // 通用入口创建离职 / 退休与专用入口同一服务、同一门禁（§4A / §4B，R2-T04 §3.2）；发起方式固定为 HR
          const created = await createExitApplication(tx, context, {
            kind: input.kind as 'leave' | 'retirement',
            employeeId: id,
            initiation: 'hr',
            mode: input.mode,
            lastWorkDate: input.lastWorkDate!,
            effectiveDate: input.effectiveDate,
            formId: input.formId,
            fields: input.fields,
            customFields: input.customFields,
            exit,
          });
          return { status: 201, body: created };
        }
        if (input.kind === 'transfer') {
          await lockTransferParticipants(tx, context, id, input.fields.addedSubordinateIds ?? []);
          await lockEmploymentEmployee(tx, context, id, context.expectedRevision);
          await requireTransferSource(tx, context, id, 'hr');
          if (input.mode === 'direct') await requireDirectTransfer(tx, context);
        }
        // F-026：非严格控编超编先提示确认（整单回滚），带 confirmed 重提放行；严格控编仍拒绝
        // 重聘落地会改账号并恢复成员关系：先取租户行与账号锁，与移出租户（租户 → users → 成员行）同序（§5.5.3）
        if (NEW_CYCLE_KINDS.includes(input.kind)) await lockHiredAccount(tx, id);
        const confirmable = withEstablishmentConfirmation(context, confirmed);
        const business = await createEmploymentBusiness(tx, confirmable, id, input, entry ? { entry } : {});
        if (NEW_CYCLE_KINDS.includes(input.kind)) await ensureHiredAccount(tx, context, id, email);
        return { status: 201, body: business };
      },
      { guard },
    );
  });
}

/** 通用新建入口的对象新增权 + 通用新建按钮（含实际请求字段）：通用类型与走离职守卫的离职 / 退休分支在命令内共用。 */
async function requireGenericCreateRights(scoped: EmploymentContext, rawInput: object) {
  await requirePermission(scoped.authorize!, {
    ...scoped,
    action: 'object.create',
    resource: EMPLOYMENT_OBJECT,
    fields: [],
  });
  await requireEmploymentWrite(scoped, 'create', rawInput, 'Employment.Create');
}

/**
 * 通用新建（非离职 / 退休类型）的同单守卫：员工行 → 业务头 → 封口 → 锁内读授权（F-560 口径）。
 * F-565①：此前只有要做编制确认的类型（调动 / 实习转正 / 退休返聘）走它，入职、转正等其余类型没有守卫，授权在入口读完，
 * 等员工行锁期间被收回的范围仍被沿用；现在所有类型一律经此。普通调动另校验发起来源和直接调动开关。
 */
function genericCreateGuard(
  deps: TenantRouteDeps,
  ctx: EmploymentContext,
  employeeId: string,
  input: ReturnType<typeof normalizeEmploymentInput>,
  rawInput: object,
) {
  return sameOrderScopeGuard(deps, ctx, {
    ...transferReceiptNames(input.kind),
    // 员工行（调动再加新带入的下属）先于授权读取取齐并封口；执行体里的取锁此后都是重入（F-560）
    lock: {
      employeeId,
      extra: input.kind === 'transfer' ? (input.fields.addedSubordinateIds ?? []) : [],
    },
    authorize: async (tx, scoped) => {
      await requireGenericCreateRights(scoped, rawInput);
      const creator = await requireEmployeeInScope(tx, scoped, employeeId);
      if (input.kind === 'transfer') {
        await requireTransferSource(tx, scoped, employeeId, 'hr');
        if (input.mode === 'direct') await requireDirectTransfer(tx, scoped);
      }
      if (input.fields.departmentId !== undefined)
        requireEmploymentScope(scoped, employeeId, input.fields.departmentId, creator);
    },
  });
}

function registerEmployeeRecords(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get('/employees/:id/records', async (c) => {
    const id = uuidParam(c);
    const ctx = await readPageContext(c, deps, 'list');
    await requirePermission(deps.authorize, { ...ctx, action: 'tenant.employment.read', resource: id });
    const page = pageQuery(c);
    const items = await withTenant(deps.db, ctx.tenantId, async (tx) => {
      if (!(await getEmployee(tx, ctx.tenantId, id, queryDate(c, ctx)))) throw new AppError('NOT_FOUND', '员工不存在');
      const rows = await listEmploymentRecords(tx, ctx.tenantId, id, queryDate(c, ctx), page, ctx.scope);
      // DEC-177：没有任何一条对操作人可见的记录时按员工不存在处理，不暴露范围外员工是否存在。
      if (!rows.length && ctx.scope && !ctx.scope.all) {
        const visible =
          page.offset === 0
            ? rows
            : await listEmploymentRecords(tx, ctx.tenantId, id, queryDate(c, ctx), { limit: 1, offset: 0 }, ctx.scope);
        if (!visible.length) throw new AppError('NOT_FOUND', '员工不存在');
      }
      return rows;
    });
    return c.json({
      items: await trimEmploymentResponse(deps, ctx, items),
      page: page.page,
      pageSize: page.pageSize,
      hasDataPermission: ctx.scope?.hasDataPermission ?? true,
    });
  });
}

function registerInheritancePreview(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.post('/employees/:id/preview', async (c) => {
    const id = uuidParam(c);
    const ctx = await readPageContext(c, deps, 'detail', id);
    const input = normalizeEmploymentInput(ctx, await jsonBody(c));
    if (isExitKind(input.kind)) rejectPlaceRegionInput(input.fields);
    const prepared = await withTenant(deps.db, ctx.tenantId, async (tx) => {
      if (!(await getEmployee(tx, ctx.tenantId, id, queryDate(c, ctx), ctx.scope)))
        throw new AppError('NOT_FOUND', '员工不存在');
      const values = await prepareInheritance(tx, ctx, { ...input, employeeId: id });
      await requirePermission(authorizeInTransaction(deps.authorize, tx), {
        ...ctx,
        action: 'object.button',
        resource: 'TenantBase.EmploymentRecord#Employment.Preview@detail',
      });
      requireEmploymentScope(ctx, id, values.fields.departmentId);
      await requirePlaceRegionPreviewWrite(tx, ctx, 'create', input.fields);
      await validateProvinceCode(tx, input.fields.placeRegionCode, 'placeRegionCode');
      return values;
    });
    return c.json(await trimEmploymentResponse(deps, ctx, inheritancePreview(prepared)));
  });
}

/** 拆掉试用结果后什么都没剩的请求体（F-347 c：只改试用结果）。 */
const isEmptyBody = (value: unknown) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length;

/** F-347 c：转正申请可带试用结果（转正控制项，不进任职字段校验与字段权限）；只带它时其余修改为空。 */
async function readBusinessPatch(c: Context<TenantEnv>) {
  const split = splitProbationResult(await jsonBody(c));
  const raw = split.probationResult;
  const result = raw === undefined ? undefined : parse(patchedProbationResult, raw);
  const onlyResult = result !== undefined && isEmptyBody(split.rawInput);
  return { result, onlyResult, input: onlyResult ? {} : normalizeBusinessPatch(split.rawInput) };
}
/** 命令事务内按调动目标复核上下文（改单前；PATCH 的部门变更同步到调动目标）。 */
async function patchContext(tx: Tx, context: EmploymentContext, id: string, input: EmploymentBusinessPatch) {
  const departmentId = input.fields?.departmentId;
  const checked = await transferBusinessContext(
    tx,
    { ...context, transferTarget: undefined },
    id,
    'command',
    departmentId,
    input,
  );
  if (departmentId === undefined || !checked.transferTarget) return checked;
  return { ...checked, transferTarget: { ...checked.transferTarget, departmentId } };
}
function requireResultApplicable(result: string | undefined, kind: string) {
  if (result !== undefined && kind !== 'regularization')
    throw new AppError('VALIDATION_FAILED', '只有转正业务可修改试用结果', {
      reason: 'PROBATION_RESULT_NOT_APPLICABLE',
    });
}

// 已办读取：业务内容全取冻结份（含生效后的记录），流程事实取现值；字段仍叠当前字段权，范围不再参与裁剪。
// 生效状态是现值流程事实，但它的失败详情里有业务值（后续记录的生效日、嵌日期的提示）：再叠披露集合，
// 后续记录不是本人办理的内容，仍按读取人的当前范围判（第 2 轮审查 P1-1）。
async function shownBusiness(
  deps: TenantRouteDeps,
  ctx: EmploymentContext,
  read: EmploymentRead,
  value: EmploymentBusiness,
) {
  const frozen = read.frozen;
  const shown = frozen ? composeBusiness(value, frozen.content, frozen.allowed) : value;
  const failures = frozen ? { discloses: disclosedBy(frozen.allowed), scope: ctx.scope } : undefined;
  const body = await trimEmploymentResponse(deps, frozen ? { ...ctx, scope: undefined } : ctx, shown, failures);
  return { ...(body as object), contentView: read.contentView };
}

/** 定位业务三步的 NOT_FOUND / FORBIDDEN 归一为 404 “任职业务不存在”（无 details）；其它错误码原样抛出。 */
async function withUnifiedNotFound<T>(locate: () => Promise<T>): Promise<T> {
  try {
    return await locate();
  } catch (error) {
    if (error instanceof AppError && (error.code === 'NOT_FOUND' || error.code === 'FORBIDDEN'))
      throw new AppError('NOT_FOUND', '任职业务不存在');
    throw error;
  }
}

function registerFieldOrigins(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  // F-036-S5（设计 §4.9）：字段来源只读接口。第 1～3、7 步与详情路由逐步同调；第 4～6 步（定位业务并确认可看）
  // 的“不存在 / 无权”一律归一为同一个 404，不让状态码或文案区分“存在但不可见”。只读：不写审计、不带命令 ID。
  // asOf 在入口鉴权后、任何资源守卫之前解析：非法日期对可见与不可见的业务一律同一个 400。
  router.get('/businesses/:id/field-origins', async (c) => {
    const id = uuidParam(c);
    const ctx = await readPageContext(c, deps, 'detail');
    const asOf = queryDate(c, ctx);
    const read = await selectEmploymentRead(deps, ctx, id);
    const decision = await withUnifiedNotFound(() =>
      decideEmploymentRead(
        deps,
        ctx,
        id,
        () => asOf,
        read,
        (tx, gated, value) => loadOriginFacts(tx, gated, value, !!read.frozen),
      ),
    );
    const { contentView, ...shown } = (await shownBusiness(deps, decision.ctx, read, decision.value)) as {
      contentView: unknown;
    };
    const fields = read.frozen ? frozenOriginRows(shown) : await liveOriginRows(deps, ctx, decision.extra, asOf, shown);
    return c.json({ businessId: id, contentView, fields });
  });
}

// F-476 P4：GET /businesses/:id 先判内容来源——已办审批人读本人冻结内容（流程事实取现值），不套用其当前数据范围（DEC-834④），
// 字段仍叠当前字段权；其余读现值，范围照旧。
function registerBusinesses(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get('/businesses/:id', async (c) => {
    const id = uuidParam(c);
    const entry = await readPageContext(c, deps, 'detail');
    const read = await selectEmploymentRead(deps, entry, id);
    const { ctx, value } = await decideEmploymentRead(deps, entry, id, () => queryDate(c, entry), read);
    return c.json(await shownBusiness(deps, ctx, read, value));
  });
  router.get('/records/:id', async (c) => {
    const id = uuidParam(c);
    const ctx = await readPageContext(c, deps, 'detail');
    const value = await withTenant(deps.db, ctx.tenantId, (tx) =>
      loadEmploymentRecord(tx, ctx.tenantId, id, queryDate(c, ctx), ctx.scope),
    );
    if (!value) throw new AppError('NOT_FOUND', '任职记录不存在');
    await requirePermission(deps.authorize, { ...ctx, action: 'tenant.employment.read', resource: value.employeeId });
    return c.json(await trimEmploymentResponse(deps, ctx, value));
  });
  router.patch('/businesses/:id', async (c) => {
    const id = uuidParam(c);
    let ctx = await readContext(c, deps, 'object.update', revision(c));
    const patch = await readBusinessPatch(c);
    const { result, input } = patch;
    const options = { commandOnly: patch.onlyResult };
    ctx = await withTenant(deps.db, ctx.tenantId, (tx) =>
      transferBusinessContext(tx, ctx, id, 'before-command', input.fields?.departmentId, input, {
        deferManagerReferences: true,
      }),
    );
    // 业务写范围复核、纯经理的参照检查（403）与员工保存值策略（403）读同一份事务快照、按这个顺序：
    // 范围外一律 404；不会因两步之间 HR 改了草稿，就对已在范围外的新版本返回 403（F-564 第 2、3 轮，同 F-563）。
    let checked: Awaited<ReturnType<typeof requireEmployeeTransferBusiness>>;
    const current = await authorizeBusinessWrite(deps, ctx, id, undefined, async (tx, value) => {
      requireResultApplicable(result, value.kind);
      checked = await requireEmployeeTransferBusiness(tx, ctx, id, input);
    });
    const exitTarget = { employeeId: current.employeeId, kind: current.kind };
    await requireDraftEditPermission(ctx, input, checked, options);
    const departmentId = input.fields?.departmentId;
    if (departmentId !== undefined && ctx.transferTarget)
      ctx = { ...ctx, transferTarget: { ...ctx.transferTarget, departmentId } };
    if (departmentId !== undefined)
      await withTenant(deps.db, ctx.tenantId, (tx) =>
        requireScopedEmploymentObject(tx, ctx, current.employeeId, departmentId, id),
      );
    return runWrite(
      c,
      deps,
      ctx,
      result === undefined ? input : { ...input, probationResult: result },
      async (tx, context) => {
        const checked = await patchContext(tx, context, id, input);
        // 员工行锁已取（patchContext 'command'）：同值判定、保存值可信度与字段写权在锁内同一份载荷上重做。
        // 入口与 guard 在锁外读到的载荷可能已被并发提交改写（HR 传播 / 改单），不能拿旧结论放行（F-036 §5.2）。
        await requireDraftEditWrite((run) => run(tx), checked, id, input, options);
        // 带试用结果的转正申请走 updateRegularizationApplication（F-347 c）
        if (result !== undefined)
          return {
            status: 200,
            body: await updateRegularizationApplication(tx, checked, id, patch.onlyResult ? null : input, result),
          };
        const confirmable = withEstablishmentConfirmation(checked, input.confirmed);
        return { status: 200, body: await updateEmploymentBusiness(tx, confirmable, id, input) };
      },
      {
        guard: isExitKind(current.kind)
          ? exitCommandGuard(deps, ctx, 'update', { ...exitTarget, patch: input }, { businessId: id })
          : sameOrderWriteGuard(deps, ctx, {
              ...sameOrderTarget(id, current),
              targetDepartmentId: departmentId,
              referenceChange: input,
              authorize: async (tx, scoped) => {
                // 策略校验（保存值经理是否合格，403）会披露单据内容：先复核业务写范围，范围外一律 404（F-564，同 F-563）。
                // 守卫随后还会按同一口径再复核一次，只读、幂等。
                await requireBusinessWriteScope(tx, scoped.authorize!, scoped, id, current.employeeId);
                await requireDraftEditWrite((run) => run(tx), scoped, id, input, options);
                if (departmentId !== undefined)
                  await requireScopedEmploymentObject(tx, scoped, current.employeeId, departmentId, id);
              },
            }),
      },
    );
  });
  registerBusinessTransitions(router, deps);
}

/** 通用同单写入口的目标单据：回执名称只对调动单随命令保存（DEC-1000，转正等非调动单据照旧现查字典名）。 */
const sameOrderTarget = (businessId: string, current: { readonly kind: string; readonly employeeId: string }) => ({
  ...transferReceiptNames(current.kind),
  businessId,
  employeeId: current.employeeId,
});

/**
 * 通用 DELETE 对离职单是否按“撤销”处理：有离职扩展行，且（处于可撤销状态，或这个幂等键已是本业务的撤销命令——重放）。
 * 已作废 / 未通过 / 已删除且不是撤销重放的，仍是通用清理删除。
 */
async function routesToCancel(deps: TenantRouteDeps, ctx: EmploymentContext, id: string, key: string | undefined) {
  return withTenant(deps.db, ctx.tenantId, async (tx) => {
    if (!(await loadExitRequest(tx, ctx.tenantId, id))) return false;
    const state = await businessState(tx, ctx.tenantId, id);
    return (!!state && isCancellableState(state)) || (await isCancelReplay(tx, ctx.tenantId, key, id));
  });
}

/**
 * 首次执行与同键重放共用：校验员工单据与写权限。J5 不在这里：它必须排在业务写范围复核之后（见 afterScope）。
 * 提交时的员工保存值策略校验（requireEmployeeTransferBusiness，403 会披露单据上的直线经理是否合格）排在业务写范围复核
 * 之后：范围已收回的人一律只得到 404，不能借 403 区分“经理校验失败”与“范围外”（F-563）。
 */
async function authorizeTransition(
  tx: Tx,
  scoped: EmploymentContext,
  id: string,
  action: Parameters<typeof requireEmploymentTransitionWrite>[1],
) {
  if (action === 'submit') {
    await requireBusinessWriteScope(tx, scoped.authorize!, scoped, id);
    await requireEmployeeTransferBusiness(tx, scoped, id);
  }
  await requireEmploymentTransitionWrite(scoped, action);
}

/**
 * 通用状态动作的同单写入口。提交时的 J5（已保存字段适用性复判）是 afterScope：排在授权与业务写范围复核之后，
 * 首次执行、同键重放与失败回查都先经这里，再返回台账缓存或执行（DEC-431①：J5 只有这一个入口）。
 */
function transitionWriteGuard(
  deps: TenantRouteDeps,
  ctx: EmploymentContext,
  id: string,
  current: { readonly kind: string; readonly employeeId: string },
  action: Parameters<typeof requireEmploymentTransitionWrite>[1],
) {
  return sameOrderWriteGuard(deps, ctx, {
    ...sameOrderTarget(id, current),
    ...(action === 'submit'
      ? {
          referenceChange: {},
          afterScope: (tx: Tx, scoped: EmploymentContext) => requireSavedValuesApplicable(tx, scoped, id),
        }
      : {}),
    authorize: (tx, scoped) => authorizeTransition(tx, scoped, id, action),
  });
}

function registerBusinessTransitions(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  // R1-T11：revoke = HR 撤销未审批完成的申请（置作废、作废流程，AC-TRF-07）；withdraw 是发起人撤回到草稿（AC-TRF-28）。
  for (const action of ['submit', 'withdraw', 'revoke', 'delete'] as const) {
    router.on(
      action === 'delete' ? 'DELETE' : 'POST',
      `/businesses/:id${action === 'delete' ? '' : `/${action}`}`,
      async (c) => {
        const id = uuidParam(c);
        let ctx = await readContext(c, deps, action === 'delete' ? 'object.delete' : 'object.update', revision(c));
        ctx = await withTenant(deps.db, ctx.tenantId, (tx) =>
          transferBusinessContext(tx, ctx, id, 'before-command', undefined, action === 'submit' ? {} : undefined, {
            deferManagerReferences: true,
          }),
        );
        const { ack, confirmed } = await transitionControls(c, action);
        await requireEmploymentTransitionWrite(ctx, action);
        // 提交时业务写范围复核、纯经理的参照检查（403）与员工保存值策略（403）同一事务快照、按这个顺序（F-564，同 F-563）。
        const current = await authorizeBusinessWrite(deps, ctx, id, undefined, async (tx, value) => {
          if (ack !== undefined && !isExitKind(value.kind))
            throw new AppError('VALIDATION_FAILED', '只有离职提交可以带在途调动确认令牌');
          if (action === 'submit') await requireEmployeeTransferBusiness(tx, ctx, id);
        });
        // 离职 / 退休单的通用 DELETE 映射到撤销（设计 §4，B4；退休 R2-T04 §6，5a′）：与 POST exits|retirements/:id/cancel
        // 同一实现，不留绕过 §6B 的删除路径；已作废 / 未通过的单仍是清理删除，走下面的通用流程
        if (
          action === 'delete' &&
          isExitKind(current.kind) &&
          (await routesToCancel(deps, ctx, id, c.req.header('idempotency-key')))
        )
          return runExitCancel(c, deps, ctx, id, current.employeeId, true, current.kind as 'leave' | 'retirement');
        const operation: ExitOperation = action === 'submit' || action === 'withdraw' ? action : 'cancel';
        const guard = {
          guard: isExitKind(current.kind)
            ? exitCommandGuard(
                deps,
                ctx,
                operation,
                { employeeId: current.employeeId, kind: current.kind, deleting: action === 'delete' },
                { businessId: id },
              )
            : transitionWriteGuard(deps, ctx, id, current, action),
        };
        const write = runWrite(
          c,
          deps,
          ctx,
          { id, action, ...(ack ? { ack } : {}), ...(confirmed === undefined ? {} : { confirmed }) },
          async (tx, context) => {
            const checked = await transferBusinessContext(
              tx,
              { ...context, transferTarget: undefined },
              id,
              'command',
              undefined,
              action === 'submit' ? {} : undefined,
            );
            const denied = action === 'withdraw' && (await employmentWithdrawalFailure(tx, checked, id));
            if (denied) throw denied;
            const confirmable = transitionConfirmation(action, checked, confirmed);
            const business = await transitionEmployment(tx, confirmable, { id, action, ...(ack ? { ack } : {}) });
            // R1-T07：提交即按审批类型匹配流程并发起；撤回 / 撤销 / 删除同步结束在途实例，均与状态迁移同事务。
            if (action === 'submit') await employmentApprovalHooks.submitted(tx, context, id);
            else if (action === 'withdraw') await employmentApprovalHooks.withdrawn(tx, context, id);
            else await employmentApprovalHooks.deleted(tx, context, id);
            return {
              status: 200,
              body:
                action === 'submit' && isExitKind(business.kind)
                  ? await withAckWarnings(tx, context, business)
                  : business,
            };
          },
          guard,
        );
        return discloseDeletionBlock(deps, ctx, write);
      },
    );
  }
}

/**
 * 删除拒绝详情按操作人当前范围与字段权限披露（PR #73 第二轮 P2-1、第三轮 3）；不经此处的拒绝默认不带明细：
 * DEC-126 在途申请只给件数；循环汇报只在路径上的人都可见（DEC-177）且经理字段可看时才给完整路径。
 */
async function discloseDeletionBlock<T>(deps: TenantRouteDeps, ctx: EmploymentContext, write: Promise<T>) {
  try {
    return await write;
  } catch (error) {
    if (error instanceof LinkedChangesError) throw await discloseLegacyLinkedBlock(deps, ctx, error);
    if (!(error instanceof PendingApplicationError) && !(error instanceof ReportingCycleDeletionError)) throw error;
    const viewable = await getModuleViewableFields(deps, ctx, 'TenantBase.EmploymentRecord');
    if (error instanceof PendingApplicationError)
      throw await withTenant(deps.db, ctx.tenantId, (tx) => disclosePendingApplications(tx, ctx, error, viewable));
    if (viewable !== undefined && !viewable.has('directManagerId')) throw error;
    const people = error.path.map((employeeId) => ({ employeeId, departmentId: null }));
    const visible = await withTenant(deps.db, ctx.tenantId, (tx) =>
      visibleEmploymentRecords(tx, ctx.tenantId, ctx.scope, people),
    );
    throw visible.every(Boolean) ? error.disclosed : error;
  }
}

/** R1-T08：生效失败待办与 HR 重试（DEC-052 / DEC-112）；定时任务本身只经平台路径运行，租户接口上没有触发入口。 */
function registerActivation(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get('/completion-todos', async (c) => {
    const ctx = await readPageContext(c, deps, 'list');
    await requireTransferButton(ctx, 'hr');
    const page = pageQuery(c);
    const items = await withTenant(deps.db, ctx.tenantId, (tx) => listCompletionTodos(tx, ctx, page));
    const viewable = await getModuleViewableFields(deps, ctx, 'TenantBase.EmploymentRecord');
    return c.json({
      items: await Promise.all(
        items.map(async (item) => ({
          ...((await trimEmploymentResponse(deps, ctx, {
            id: item.id,
            employeeId: item.employeeId,
            effectiveDate: item.effectiveDate,
          })) as object),
          fieldCodes: item.fieldCodes.filter(
            (code) => viewable === undefined || viewable.has(code.replace(/^preset:/, '')),
          ),
        })),
      ),
      page: page.page,
      pageSize: page.pageSize,
    });
  });
  router.get('/activation-todos', async (c) => {
    const ctx = await readPageContext(c, deps, 'list');
    const page = pageQuery(c);
    const items = await withTenant(deps.db, ctx.tenantId, (tx) =>
      listActivationTodos(tx, ctx.tenantId, page, ctx.scope, ctx.timezone, ctx.userId),
    );
    return c.json({
      items: await trimEmploymentResponse(deps, ctx, items),
      page: page.page,
      pageSize: page.pageSize,
      hasDataPermission: ctx.scope?.hasDataPermission ?? true,
    });
  });
  router.post('/businesses/:id/activation/retry', async (c) => {
    const id = uuidParam(c);
    const ctx = await readContext(c, deps, 'object.update', revision(c));
    await emptySubmitBody(c);
    await requireEmploymentWrite(ctx, 'update', {}, 'Employment.RetryActivation');
    const current = await authorizeBusinessWrite(deps, ctx, id);
    const exit = isExitKind(current.kind);
    const guard = exit
      ? exitCommandGuard(deps, ctx, 'retry', { employeeId: current.employeeId, kind: current.kind }, { businessId: id })
      : sameOrderScopeGuard(deps, ctx, {
          ...transferReceiptNames(current.kind),
          lock: { businessId: id, allHeads: current.kind === 'transfer' }, // 重建可能写其他任职头（F-036 §6.3）
          writeScope: { businessId: id, employeeId: current.employeeId },
          authorize: (_tx, scoped) => requireEmploymentWrite(scoped, 'update', {}, 'Employment.RetryActivation'),
        });
    return runWrite(
      c,
      deps,
      ctx,
      { id, action: 'retry-activation' },
      async (tx, context) => {
        // 离职 / 退休的生效重试权限为 RetryActivation 与本类型直接办理按钮的交集（§4A；退休为 Retire，F-265）
        if (exit)
          await requireExitGate(tx, context, 'retry', {
            employeeId: current.employeeId,
            kind: current.kind,
            business: await lockEmploymentBusiness(tx, context, id),
          });
        await retryActivation(tx, context, id, current.employeeId);
        const body = await requireSavedBusiness(tx, context, id);
        await assertRetryReceiptVisible(tx, context, body);
        return { status: 200, body };
      },
      {
        guard: {
          ...guard,
          replayed: async (tx, replay) =>
            assertRetryReceiptVisible(tx, await commandContext(tx, deps, ctx), replay.body),
        },
      },
    );
  });
}

/** F-026：提交 / 删除恢复是交互保存入口，非严格控编超编先提示确认；撤回 / 撤销不判编制。 */
function transitionConfirmation(action: string, ctx: EmploymentContext, confirmed: boolean | undefined) {
  return action === 'submit' || action === 'delete' ? withEstablishmentConfirmation(ctx, confirmed) : ctx;
}

/** 提交的可选控制键：离职提交的在途调动确认令牌（§8）与非严格控编超编确认（F-026）；其余参数一律 400。 */
const submitControlSchema = z.strictObject({
  pendingTransferAck: z.string().max(200).optional(),
  confirmed: z.boolean().optional(),
});
async function transitionControls(
  c: Context<TenantEnv>,
  action: string,
): Promise<{ ack: string | undefined; confirmed: boolean | undefined }> {
  const none = { ack: undefined, confirmed: undefined };
  if (action === 'delete') return { ack: undefined, confirmed: await deleteConfirmed(c) };
  if (action !== 'submit' || !c.req.header('content-type')) return none;
  const body = parse(submitControlSchema, await jsonBody(c));
  return { ack: body.pendingTransferAck, confirmed: body.confirmed };
}
/** 提交不接受客户端参数：流程编码由审批中心按业务派生（PR #35 第二轮清单 14），带任何字段一律 400。 */
async function emptySubmitBody(c: Context<TenantEnv>): Promise<void> {
  if (c.req.header('content-type')) parse(z.strictObject({}), await jsonBody(c));
}

function registerBatchEdit(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  // R1-T16 / AC-AUD-03：批量编辑任职记录，逐条按单条编辑的权限与范围校验，整单同事务（batch-edit.ts）
  router.post('/records/batch-edit', async (c) => {
    const ctx = await readContext(c, deps, 'object.update');
    const input = normalizeBatchEdit(await jsonBody(c));
    await requireEmploymentWrite(ctx, 'update', input.patch, 'Employment.Edit');
    const departmentId = input.patch.fields?.departmentId;
    const targets: EditTarget[] = [];
    for (const item of input.items) {
      const current = await authorizeBusinessWrite(deps, ctx, item.id);
      targets.push({ id: item.id, employeeId: current.employeeId, kind: current.kind, patch: input.patch });
      if (departmentId !== undefined)
        await withTenant(deps.db, ctx.tenantId, (tx) =>
          requireScopedEmploymentObject(tx, ctx, current.employeeId, departmentId, item.id),
        );
    }
    return runWrite(
      c,
      deps,
      ctx,
      input,
      async (tx, context) => ({ status: 200, body: await batchEditEmploymentRecords(tx, context, input) }),
      { guard: recordEditGuard(deps, ctx, targets) },
    );
  });
}

type BusinessWriteValue = Awaited<ReturnType<typeof requireBusinessWriteScope>>;

/**
 * 入口的写范围复核。带 within 或有延后的纯经理参照检查时，范围复核与其后的载荷校验必须读同一个版本：
 * 分成两个事务时，HR 可在两步之间把目标改到范围外，后一步读到新版本，就会对范围外的草稿返回 403，
 * 与不存在的单据（404）可区分（F-564 第 3 轮）。所以放进同一 REPEATABLE READ 快照，顺序固定为：
 * 复核写范围（范围外 404）→ 补检延后的纯经理参照（403）→ 调用方的载荷校验（within）。
 */
async function authorizeBusinessWrite(
  deps: TenantRouteDeps,
  ctx: EmploymentContext,
  id: string,
  employeeId?: string,
  within?: (tx: Tx, value: BusinessWriteValue) => Promise<void>,
) {
  if (ctx.pendingManagerReferences !== undefined || within !== undefined)
    return withTenant(
      deps.db,
      ctx.tenantId,
      async (tx) => {
        const value = await requireBusinessWriteScope(tx, deps.authorize, ctx, id, employeeId);
        await requirePendingManagerReferences(tx, ctx, id);
        await within?.(tx, value);
        return value;
      },
      { isolationLevel: 'repeatable read' },
    );
  // 幂等重放也重验当前范围，不能依赖可能被命令台账跳过的 execute；同一道判定在命令内由 replay-guard 再过一遍。
  return withTenant(deps.db, ctx.tenantId, (tx) => requireBusinessWriteScope(tx, deps.authorize, ctx, id, employeeId));
}

function registerSettings(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get('/settings', async (c) => {
    const ctx = await readContext(c, deps, 'object.view', 0, undefined, 'TenantBase.EmploymentSettings');
    return c.json(
      await trimEmploymentResponse(
        deps,
        ctx,
        await withTenant(deps.db, ctx.tenantId, (tx) => readSettings(tx, ctx.tenantId)),
      ),
    );
  });
  router.put('/settings', async (c) => {
    const ctx = await readContext(
      c,
      deps,
      'tenant.employment.configuration.write',
      revision(c),
      undefined,
      'TenantBase.EmploymentSettings',
    );
    const input = parse(z.strictObject({ allowDirectTransfer: z.boolean() }), await jsonBody(c));
    await requireEmploymentWrite(ctx, 'update', input, undefined, 'TenantBase.EmploymentSettings');
    return runWrite(c, deps, ctx, input, async (tx, context) => ({
      status: 200,
      body: await updateSettings(tx, context, input),
    }));
  });
}

function registerCustomFields(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  registerCustomFieldOptions(router, deps);
  // F-523a：兼职页按任职对象查看权读取定义；字段裁剪复用业务目录，配置接口的准入不变。
  router.get('/custom-field-definitions', async (c) => {
    const ctx = tenantOf(c);
    await requirePermission(deps.authorize, { ...ctx, action: 'object.view', resource: EMPLOYMENT_OBJECT });
    return c.json({
      items: await listVisibleCustomFields(deps, ctx, { objectType: 'employment', objectCode: EMPLOYMENT_OBJECT }),
    });
  });
  router.post('/custom-fields', async (c) => {
    const ctx = await readContext(
      c,
      deps,
      'tenant.employment.configuration.write',
      revision(c),
      undefined,
      'TenantBase.EmploymentCustomField',
    );
    const input = parse(fieldInput, await jsonBody(c));
    await requireEmploymentWrite(ctx, 'create', input, undefined, 'TenantBase.EmploymentCustomField');
    return runWrite(
      c,
      deps,
      ctx,
      input,
      async (tx, context) => ({
        status: 201,
        body: await createCustomField(tx, context, input),
      }),
      { guard: customFieldWriteGuard(deps, ctx, 'create', input) },
    );
  });
  router.get('/custom-fields', async (c) => {
    const ctx = await readContext(c, deps, 'object.view', 0, undefined, 'TenantBase.EmploymentCustomField');
    const page = pageQuery(c);
    const objectType = parse(z.enum(CUSTOM_FIELD_OBJECT_TYPES).optional(), c.req.query('objectType'));
    const items = await withTenant(deps.db, ctx.tenantId, (tx) => listCustomFields(tx, ctx.tenantId, page, objectType));
    return c.json({
      items: await trimEmploymentResponse(deps, ctx, items),
      page: page.page,
      pageSize: page.pageSize,
      hasDataPermission: ctx.scope?.hasDataPermission ?? true,
    });
  });
  router.put('/custom-fields/:id/inheritance', async (c) => {
    const ctx = await readContext(
      c,
      deps,
      'tenant.employment.configuration.write',
      revision(c),
      undefined,
      'TenantBase.EmploymentCustomField',
    );
    const id = uuidParam(c);
    const input = parse(z.strictObject({ inherit: z.boolean() }), await jsonBody(c));
    await requireEmploymentWrite(ctx, 'update', input, undefined, 'TenantBase.EmploymentCustomField');
    return runWrite(
      c,
      deps,
      ctx,
      input,
      async (tx, context) => ({
        status: 200,
        body: await setCustomFieldInheritance(tx, context, id, input),
      }),
      { guard: customFieldWriteGuard(deps, ctx, 'update', input) },
    );
  });
}

function registerCustomFieldOptions(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.put('/custom-fields/:id/options', async (c) => {
    const ctx = await readContext(
      c,
      deps,
      'tenant.employment.configuration.write',
      revision(c),
      undefined,
      'TenantBase.EmploymentCustomField',
    );
    const id = uuidParam(c);
    const input = parse(optionsInput, await jsonBody(c));
    await requireEmploymentWrite(ctx, 'update', input, undefined, 'TenantBase.EmploymentCustomField');
    return runWrite(
      c,
      deps,
      ctx,
      input,
      async (tx, context) => ({
        status: 200,
        body: await setCustomFieldOptions(tx, context, id, input),
      }),
      { guard: customFieldWriteGuard(deps, ctx, 'update', input) },
    );
  });
}

/**
 * DEC-128 / DEC-140：办理入职（含重聘、入职申请）时在同一事务内确保人员已有绑定的租户用户；
 * 尚未绑定又没给登录邮箱即拒绝并提示补填，整单回滚。
 */
async function ensureHiredAccount(tx: Tx, context: EmploymentContext, employeeId: string, loginEmail?: string) {
  const displayName = await employeeName(tx, context.tenantId, employeeId);
  await provisionEmployeeUser(tx, context, { employeeId, loginEmail, displayName, accountRequired: true });
}

async function lockHiredAccount(tx: Tx, employeeId: string) {
  const [bound] = await tx
    .select({ userId: permissionUserPersonLinks.userId })
    .from(permissionUserPersonLinks)
    .where(eq(permissionUserPersonLinks.employeeId, employeeId));
  // 尚未绑定账号（新入职）时没有既有账号可锁；其账号锁与租户锁由 provisionAccount 在建账号时按同序取
  if (bound) await tx.execute(sql`SELECT tenant_lock_account(${bound.userId}::uuid, true)`);
}

/** 入职请求里的登录邮箱与任职业务字段分开：前者交给用户端口，后者照原样校验与鉴权。 */
function splitLoginEmail(body: unknown): { rawInput: unknown; email: string | undefined } {
  if (body === null || typeof body !== 'object' || Array.isArray(body) || !('loginEmail' in body)) {
    return { rawInput: body, email: undefined };
  }
  const { loginEmail: raw, ...rest } = body as Record<string, unknown>;
  return { rawInput: rest, email: parse(loginEmail, raw) };
}

/** 不能按不可查看的字段筛选，否则可借筛选结果推断隐藏值（与人员信息列表同一口径）。 */
async function requireViewableFilters(
  deps: TenantRouteDeps,
  ctx: EmploymentContext,
  keys: readonly string[],
  query: (key: string) => string | undefined,
) {
  const used = keys.filter((key) => query(key) !== undefined);
  if (!used.length) return;
  const viewable = await getModuleViewableFields(deps, ctx, EMPLOYEE_OBJECT);
  if (viewable && used.some((key) => !viewable.has(key))) throw new AppError('FORBIDDEN', '筛选字段不可查看');
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new AppError('VALIDATION_FAILED', '请求字段不合法', result.error.issues);
  return result.data;
}

function registerForwardUpdates(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.post('/employees/:id/forward-update-preview', async (c) => {
    const id = uuidParam(c);
    const ctx = await readPageContext(c, deps, 'detail', id);
    const input = normalizeEmploymentInput(ctx, await jsonBody(c));
    if (isExitKind(input.kind)) rejectPlaceRegionInput(input.fields);
    await requirePreviewButton(deps, ctx);
    return c.json(
      await trimEmploymentResponse(
        deps,
        ctx,
        await withTenant(deps.db, ctx.tenantId, (tx) => previewEmploymentForwardUpdate(tx, ctx, id, input)),
      ),
    );
  });
  router.post('/records/:id/forward-update-preview', async (c) => {
    const id = uuidParam(c);
    const ctx = await readPageContext(c, deps, 'detail');
    const input = normalizeBusinessPatch(await jsonBody(c));
    const value = await withTenant(deps.db, ctx.tenantId, (tx) =>
      loadEmploymentBusiness(tx, ctx.tenantId, id, queryDate(c, ctx), ctx.scope),
    );
    if (!value) throw new AppError('NOT_FOUND', '任职业务不存在');
    await requirePermission(deps.authorize, { ...ctx, action: 'tenant.employment.read', resource: value.employeeId });
    await requirePreviewButton(deps, ctx);
    return c.json(
      await trimEmploymentResponse(
        deps,
        ctx,
        await withTenant(deps.db, ctx.tenantId, (tx) => previewEmploymentEditForwardUpdate(tx, ctx, id, input)),
      ),
    );
  });
  router.post('/employees/:id/import/forward-update-preview', async (c) => {
    const id = uuidParam(c);
    const ctx = await readPageContext(c, deps, 'list', id);
    const input = normalizeEmploymentImport(await jsonBody(c));
    await requirePreviewButton(deps, ctx);
    await authorizeImport(deps, ctx, id, input, true);
    return c.json(
      await trimEmploymentResponse(
        deps,
        ctx,
        await withTenant(deps.db, ctx.tenantId, (tx) => previewEmploymentImport(tx, ctx, id, input)),
      ),
    );
  });
  router.patch('/records/:id', async (c) => {
    const id = uuidParam(c);
    const ctx = await readContext(c, deps, 'object.update', revision(c));
    const input = normalizeBusinessPatch(await jsonBody(c));
    const current = await authorizeBusinessWrite(deps, ctx, id);
    await requireEmploymentWrite(ctx, 'update', input, 'Employment.Edit');
    const departmentId = input.fields?.departmentId;
    if (departmentId !== undefined)
      await withTenant(deps.db, ctx.tenantId, (tx) =>
        requireScopedEmploymentObject(tx, ctx, current.employeeId, departmentId, id),
      );
    return runWrite(
      c,
      deps,
      ctx,
      input,
      // F-026：单条编辑是交互保存入口；批量编辑与导入不带确认标记，维持“只提示”口径（DEC-015）
      async (tx, context) => ({
        status: 200,
        body: await editEmploymentRecord(tx, withEstablishmentConfirmation(context, input.confirmed), id, input),
      }),
      // F-195 / F-202：重放、失败回查也在命令内按当前授权重过编辑权限与范围；离职 / 退休记录另过 Dimission* 权限链
      { guard: recordEditGuard(deps, ctx, [{ id, employeeId: current.employeeId, kind: current.kind, patch: input }]) },
    );
  });
  router.post('/employees/:id/import', (c) => importEmployment(c, deps));
}

function registerRecordDelete(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  // F-361① S2：档案页签删除任职记录（DEC-939 U2-B）；F-616 只收紧通用删除的拒绝披露，不改删除规则（DEC-942）。
  router.delete('/records/:id', async (c) => {
    const id = uuidParam(c);
    const ctx = await readContext(c, deps, 'object.delete', revision(c));
    const input = normalizeRecordDelete(c.req.header('content-type') ? await jsonBody(c) : undefined);
    await requireEmploymentWrite(ctx, 'delete', {}, 'Employment.Delete');
    await authorizeBusinessWrite(deps, ctx, id);
    const write = runWrite(
      c,
      deps,
      ctx,
      { id, action: 'delete-record', ...input },
      async (tx, context) => {
        const body = await deleteEmploymentRecord(
          tx,
          withEstablishmentConfirmation(context, input.confirmed),
          id,
          input,
        );
        await employmentApprovalHooks.deleted(tx, context, id);
        return { status: 200, body };
      },
      // 重放与失败回查也按当前授权重过：不含唯一记录等业务计数，那些只在首次执行的锁内判（设计 §1.2）
      { guard: recordDeleteGuard(deps, ctx, id) },
    );
    return discloseRecordDeleteBlock(deps, ctx, write);
  });
}

/**
 * 员工自助单据上同值的职位、职务、职级、序列不算本次输入（DEC-950）：先定本次输入，字段写权校验只问扣完之后的这份。
 * 修改与其同键重放走这一个函数；导入编辑行在同一事务里先做策略校验，再单独调 requireDraftEditPermission（F-567）。
 */
async function requireDraftEditWrite(
  inTx: <T>(run: (tx: Tx) => Promise<T>) => Promise<T>,
  ctx: EmploymentContext,
  id: string,
  input: EmploymentBusinessPatch,
  options: { readonly commandOnly?: boolean },
) {
  await inTx((tx) =>
    requireEmployeeTransferBusiness(tx, ctx, id, input, (current) =>
      requireDraftEditPermission(ctx, input, current, options),
    ),
  );
}

/** 草稿编辑的字段写权校验（授权器自己的连接，不能放在事务里等）；`current` 是扣掉同值字段之后的本次输入。 */
async function requireDraftEditPermission(
  ctx: EmploymentContext,
  input: EmploymentBusinessPatch,
  current: Awaited<ReturnType<typeof requireEmployeeTransferBusiness>>,
  options: { readonly commandOnly?: boolean },
) {
  if (ctx.managerTransfer) rejectPlaceRegionInput(input.fields);
  await requireEmploymentWrite(ctx, 'update', current ?? input, 'Employment.Edit', undefined, {
    commandOnly: writeIsCommandOnly(options, input, current),
  });
}

/**
 * 扣掉同值字段之后一个业务字段都不剩（请求体只带了同值字段）：按没有变化的整版重提处理，
 * 不报“必须提供要写入的业务字段”（F-036 §5.2）。请求体本来就是空的，仍是 400。
 */
function writeIsCommandOnly(
  options: { readonly commandOnly?: boolean },
  original: EmploymentBusinessPatch,
  current: EmploymentBusinessPatch | undefined,
): boolean {
  if (options.commandOnly) return true;
  if (!current || current === original || !Object.keys(original.fields ?? {}).length) return false;
  const { fields, customFields, pendingTransferAck: _ack, confirmed: _confirmed, ...rest } = current;
  return !Object.keys({ ...rest, ...fields, ...customFields }).length;
}

async function importEmployment(c: Context<TenantEnv>, deps: TenantRouteDeps) {
  const id = uuidParam(c);
  const ctx = await readContext(c, deps, 'object.view', revision(c), id);
  const raw = await jsonBody(c);
  // DEC-199 / PR #75 第三轮 P2-3：格式与授权校验失败同样是导入任务失败，整批留任务级日志（单人导入，归属即该员工）；
  // 第五轮：逐行补任职业务编号与记录部门
  const task = {
    ...ctx,
    commandId: c.req.header('idempotency-key'),
    objectType: 'employment-record',
    total: rawImportRows(raw, 'items').length,
    scopeEmployeeId: id,
    resolveAnchors: (tx: Tx) => failedImportAnchors(tx, ctx, id, raw),
  };
  return withFailedImportLog(deps.db, task, async () => {
    const input = normalizeEmploymentImport(raw);
    const { targets, creates } = await authorizeImport(deps, ctx, id, input);
    return runWrite(
      c,
      deps,
      ctx,
      input,
      async (tx, context) => ({ status: 200, body: await importWithTransferAuthorization(tx, context, id, input) }),
      // F-202 编辑行、F-208 新建行：重放、失败回查也在命令内按当前授权与范围复核
      { guard: importWriteGuard(deps, ctx, id, targets, creates) },
    );
  });
}

async function requirePreviewButton(deps: TenantRouteDeps, ctx: EmploymentContext) {
  await requirePermission(deps.authorize, {
    ...ctx,
    action: 'object.button',
    resource: 'TenantBase.EmploymentRecord#Employment.Preview@detail',
  });
}

async function authorizeImport(
  deps: TenantRouteDeps,
  ctx: EmploymentContext,
  employeeId: string,
  input: ReturnType<typeof normalizeEmploymentImport>,
  preview = false,
): Promise<{ targets: EditTarget[]; creates: CreateTarget[] }> {
  const targets: EditTarget[] = [];
  const creates: CreateTarget[] = [];
  if (!preview)
    await requirePermission(deps.authorize, {
      ...ctx,
      action: 'object.button',
      resource: 'TenantBase.EmploymentRecord#Employment.Import@list',
    });
  if (!preview)
    await withTenant(deps.db, ctx.tenantId, (tx) => requireImportTransferAccess(tx, ctx, employeeId, input));
  for (const item of input.items) {
    if (item.operation === 'create') {
      const business = normalizeEmploymentInput(ctx, item.business);
      if (!preview) await requireEmploymentWrite(ctx, 'create', item.business as object, 'Employment.Create');
      if (business.fields.departmentId !== undefined)
        requireEmploymentScope(ctx, employeeId, business.fields.departmentId);
      creates.push({ business: item.business as object, departmentId: business.fields.departmentId });
    } else {
      const patch = normalizeBusinessPatch(item.patch);
      // 写范围复核与员工保存值策略（403 会披露草稿内容）读同一份事务快照，先范围后策略：分成两个事务时，
      // HR 可在两步之间改动目标，策略校验读到新版本，对已在范围外的草稿返回 403 而不是 404（F-567，同 F-564 P2-1）。
      let checked: Awaited<ReturnType<typeof requireEmployeeTransferBusiness>>;
      const current = await authorizeBusinessWrite(deps, ctx, item.id, employeeId, async (tx, value) => {
        // 导入编辑的对象是已生效的任职记录，按生效记录契约校验对象、范围与本次字段写权（同 PATCH /records/:id）；
        // 员工草稿的只读上限与保存值可信度只约束未生效的草稿，生效后员工的旧命令不能再卡 HR 的编辑（F-036 S4 P2-3）。
        if (value.status !== 'effective') checked = await requireEmployeeTransferBusiness(tx, ctx, item.id, patch);
      });
      targets.push({ id: item.id, employeeId, kind: current.kind, patch });
      if (!preview) {
        if (current.status === 'effective') await requireEmploymentWrite(ctx, 'update', patch, 'Employment.Edit');
        else await requireDraftEditPermission(ctx, patch, checked, {});
      }
      const departmentId = patch.fields?.departmentId;
      if (departmentId !== undefined)
        await withTenant(deps.db, ctx.tenantId, (tx) =>
          requireScopedEmploymentObject(tx, ctx, employeeId, departmentId, item.id),
        );
    }
  }
  return { targets, creates };
}

async function requireImportTransferAccess(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  input: ReturnType<typeof normalizeEmploymentImport>,
  preview = false,
) {
  const transfers = input.items
    .flatMap((item) => (item.operation === 'create' ? [normalizeEmploymentInput(ctx, item.business)] : []))
    .filter((business) => business.kind === 'transfer');
  if (!transfers.length) return;
  await requireTransferSource(tx, ctx, employeeId, 'hr');
  if (!preview && transfers.some((business) => business.mode === 'direct')) await requireDirectTransfer(tx, ctx);
}

async function importWithTransferAuthorization(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  input: ReturnType<typeof normalizeEmploymentImport>,
) {
  // 导入与单笔采用相同员工锁；批内先重验发起权限，再进入原来的整体提交端口。
  await lockImportParticipants(tx, ctx, employeeId, input);
  await lockEmploymentEmployee(tx, ctx, employeeId, ctx.expectedRevision);
  await requireImportTransferAccess(tx, ctx, employeeId, input);
  const result = await importEmploymentRecords(tx, ctx, employeeId, input);
  // R1-T16：导入整体提交，任务级日志与业务同事务
  await recordOperationLog(tx, {
    tenantId: ctx.tenantId,
    actorUserId: auditActor(ctx.userId),
    behavior: 'import',
    objectType: 'employment-record',
    objectId: employeeId,
    scopeEmployeeId: employeeId,
    successCount: input.items.length,
    failureCount: 0,
    // 逐行保存任职业务编号、员工与记录部门（PR #75 第五轮）
    items: importedItems(result.items),
    commandId: ctx.commandId,
    occurredAt: ctx.now,
  });
  return result;
}
