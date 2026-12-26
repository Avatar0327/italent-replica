/** F-120 本人同租户；F-553（DEC-968）登记类型在当前事务执行条件授权和最小投影。 */
import type { Evidence, Obligation, RequiredTable } from './types.js';

const ROUTES = 'apps/api/src/modules/command-result/routes.ts';
const SERVICE = 'apps/api/src/modules/command-result/service.ts';
const SOURCE = 'apps/api/src/modules/esign/source-command-result.ts';
const TASK = 'apps/api/src/modules/esign/source-result-access.ts';
const POOL = 'apps/api/src/modules/onboarding/integration-pool-result.ts';
const PREPARATION = 'apps/api/src/modules/onboarding/preparation-work-result.ts';
const INTEGRATION_FORM = 'apps/api/src/modules/onboarding/integration-task-result.ts';
const POOL_ACCESS = 'apps/api/src/modules/onboarding/integration-pool-access.ts';
const WELCOME_RESULT = 'apps/api/src/modules/onboarding/welcome-result.ts';
const WELCOME_ACCESS = 'apps/api/src/modules/onboarding/welcome-access.ts';
const MATERIAL_RESULT = 'apps/api/src/modules/onboarding/material-work-result.ts';
const SCHEMES = 'apps/api/src/modules/onboarding/integration-schemes';
const SCHEME_RESULT_SCOPE: Evidence = {
  role: 'scope',
  unit: `${SCHEMES}-result.ts#INTEGRATION_SCHEME_COMMAND_RESULTS`,
  anchor: 'await requireSchemeResultScope(tx, ctx.tenantId, scope, body, httpStatus === 204)',
};
const EMPLOYMENT = 'apps/api/src/modules/employment';
const RETRY_RESULT: Evidence = {
  role: 'call',
  unit: `${ROUTES}#route:GET /api/tenant/commands/:commandId/result`,
  anchor: 'await authorizeActivationRetryResult(tx, deps, ctx, body)',
};
const OFFER_EDIT_RESULT = 'apps/api/src/modules/offer/command-result.ts#offerEditResultVisible';
const OFFER_EDIT_CALL: Evidence = {
  role: 'call',
  unit: `${ROUTES}#route:GET /api/tenant/commands/:commandId/result`,
  anchor: '(body) => offerEditResultVisible(tx, deps, ctx, body)',
};
const OFFER_EDIT_GATE: Evidence = {
  role: 'impl',
  unit: `${SERVICE}#readOwnCommandResult`,
  anchor: '!!(await offerEditVisible?.(entry.responseBody))',
};
const DISPATCH: Evidence = {
  role: 'call',
  unit: `${SERVICE}#readOwnCommandResult`,
  anchor: 'return readRegisteredCommandResult(tx, deps, ctx, registration, entry.responseBody, meta)',
};

const WELCOME_RESULT_SCOPE: Evidence = {
  role: 'scope',
  unit: `${WELCOME_RESULT}#WELCOME_COMMAND_RESULTS`,
  anchor: 'if (httpStatus !== 204) await resource.read(tx, ctx.tenantId, receipt(body).id)',
};

const POOL_RESULT_SCOPE: Evidence = {
  role: 'scope',
  unit: `${POOL}#INTEGRATION_POOL_COMMAND_RESULTS`,
  anchor: 'if (httpStatus !== 204) await readIntegrationPoolTask(tx, ctx.tenantId, receipt(body).id)',
};

export const COMMAND_RESULT: RequiredTable = {
  'GET /api/tenant/commands/:commandId/result': [
    {
      perm: 'own:command.result.initiator',
      at: [
        {
          role: 'call',
          unit: `${ROUTES}#route:GET /api/tenant/commands/:commandId/result`,
          anchor: 'readOwnCommandResult(tx, ctx, commandId, deps, async (commandType, body)',
        },
        { role: 'impl', unit: `${SERVICE}#readOwnCommandResult`, anchor: 'entry.actorUserId !== ctx.userId' },
        {
          role: 'impl',
          unit: `${SERVICE}#latestFailureGroup`,
          anchor: 'eq(f.actorUserId, ctx.userId)',
        },
      ],
    },
    {
      perm: 'guard:command.result.retryActivation',
      facts: ['guard:command.result.retryActivation'],
      note: '对迟到调动的敏感重试回执，按原失败尝试和当前离职可见性复核',
      at: [
        RETRY_RESULT,
        {
          role: 'impl',
          unit: `${SERVICE}#readOwnCommandResult`,
          anchor: 'await authorizeLedger?.(entry.commandType, entry.responseBody)',
        },
        {
          role: 'call',
          unit: `${ROUTES}#authorizeActivationRetryResult`,
          anchor: 'await assertRetryReceiptVisible(tx, ctx, body)',
        },
        {
          role: 'scope',
          unit: `${EMPLOYMENT}/late-termination-disclosure.ts#lateTerminationDisclosed`,
          anchor: 'employmentRecordVisibleTo(tx, ctx, attempt.employeeId, attempt.departmentId, attempt.id)',
        },
      ],
    },
    {
      perm: 'guard:command.result.offerEdit',
      facts: ['guard:command.result.offerEdit'],
      note: 'Offer 编辑成功回执的 entrySync / replacedOfferId 按回查时的当前编辑权与写范围投影，否则退回八键摘要',
      at: [OFFER_EDIT_CALL, OFFER_EDIT_GATE],
    },
    {
      perm: 'obj:TenantBase.Offer:update',
      purpose: 'when:command.result.offerEdit',
      facts: ['object:object.* 动作', 'objectOp:TenantBase.Offer:update'],
      need: { scope: 'guard', guard: 'command.result.offerEdit' },
      at: [
        OFFER_EDIT_CALL,
        OFFER_EDIT_GATE,
        {
          role: 'call',
          unit: OFFER_EDIT_RESULT,
          anchor:
            "await requirePermission(authorize, { ...ctx, action: 'object.update', " +
            'resource: OFFER_OBJECT, fields: [] })',
        },
        {
          role: 'scope',
          unit: OFFER_EDIT_RESULT,
          anchor: 'scopeAllows(scope, { orgId: row.departmentId, creatorId: row.createdBy })',
        },
      ],
    },
    {
      perm: 'obj:TenantBase.EmploymentRecord:update',
      purpose: 'when:command.result.retryActivation',
      need: { scope: 'guard', guard: 'command.result.retryActivation' },
      at: [
        RETRY_RESULT,
        {
          role: 'call',
          unit: `${ROUTES}#authorizeActivationRetryResult`,
          anchor: 'await updateContextInTransaction(tx, deps, tenant)',
        },
        {
          role: 'scope',
          unit: `${ROUTES}#authorizeActivationRetryResult`,
          anchor: 'await requireBusinessWriteScope(tx, ctx.authorize!, ctx, receipt.id)',
        },
      ],
    },
    {
      perm: 'btn:TenantBase.EmploymentRecord#Employment.RetryActivation@detail',
      purpose: 'when:command.result.retryActivation',
      at: [
        RETRY_RESULT,
        {
          role: 'call',
          unit: `${ROUTES}#authorizeActivationRetryResult`,
          anchor: "await requireEmploymentWrite(ctx, 'update', {}, 'Employment.RetryActivation')",
        },
      ],
    },
    {
      perm: 'guard:command.result.registered',
      facts: ['guard:command.result.registered'],
      note: '签署核来源、任务与历史变量；任务池与欢迎信、手册按当前任职设置权限复核，融入方案另核当前组织范围；准备与融入办理核当前受托关系',
      at: [
        DISPATCH,
        {
          role: 'impl',
          unit: `${SERVICE}#commandResultRegistry`,
          anchor:
            'createCommandResultRegistry([...ESIGN_COMMAND_RESULTS, ...INTEGRATION_POOL_COMMAND_RESULTS, ' +
            '...INTEGRATION_COMMAND_RESULTS, ' +
            '...INTEGRATION_SCHEME_COMMAND_RESULTS, INTEGRATION_FORM_RESULT, ' +
            '...PREPARATION_COMMAND_RESULTS, ...WELCOME_COMMAND_RESULTS, ' +
            '...MATERIAL_WORK_COMMAND_RESULTS, ...IMPORT_COMMAND_RESULTS,])',
        },
        {
          role: 'impl',
          unit: `${EMPLOYMENT}/import-command-result.ts#IMPORT_COMMAND_RESULTS`,
          anchor: "[registration('decisions'), registration('execute')]",
        },
        {
          role: 'scope',
          unit: `${EMPLOYMENT}/import-command-result.ts#registration`,
          anchor: 'await requireImportBatch(tx, viewer, ref, op)',
        },
        {
          role: 'impl',
          unit: `${EMPLOYMENT}/import-command-result.ts#registration`,
          anchor: 'return recheck(tx, deps, ctx, receipt.safeParse(body).data?.batchId)',
        },
        {
          role: 'impl',
          unit: `${EMPLOYMENT}/import-command-result.ts#registration`,
          anchor: 'authorizeVoided: recheck, voidedPayload: voidedSchema({ ref: voidedRef })',
        },
        {
          role: 'impl',
          unit: `${SERVICE}#readRegisteredCommandResult`,
          anchor: 'await registration.authorize(tx, deps, ctx, body, meta.commandId)',
        },
        {
          role: 'impl',
          unit: `${SERVICE}#readRegisteredCommandResult`,
          anchor: 'return await registration.project(body, meta, { tx, deps, ctx })',
        },
        {
          role: 'impl',
          unit: `${MATERIAL_RESULT}#MATERIAL_WORK_COMMAND_RESULTS`,
          anchor: 'await requireMaterialWorkAccess(tx, deps, ctx, action)',
        },
        {
          role: 'impl',
          unit: `${POOL}#INTEGRATION_POOL_COMMAND_RESULTS`,
          anchor: 'await requirePoolWrite(authorizeInTransaction(deps.authorize, tx), ctx, operation)',
        },
        {
          role: 'impl',
          unit: `${SCHEMES}-result.ts#INTEGRATION_SCHEME_COMMAND_RESULTS`,
          anchor: 'await requireSchemeWriteScope(tx, deps, ctx, operation)',
        },
        {
          role: 'impl',
          unit: `${PREPARATION}#requireVisible`,
          anchor: 'if (id) await requirePreparationReceiptVisible(tx, ctx, id);',
        },
        {
          role: 'impl',
          unit: `${INTEGRATION_FORM}#requireVisible`,
          anchor: 'await hideDeniedVoided(() => requireIntegrationFormReceipt(tx, deps, ctx, id, commandId))',
        },
        {
          role: 'impl',
          unit: `${SERVICE}#voidedVisible`,
          anchor: 'await registration.authorizeVoided?.(tx, deps, ctx, checks.ref, checks.orgIds)',
        },
        {
          role: 'impl',
          unit: `${WELCOME_RESULT}#WELCOME_COMMAND_RESULTS`,
          anchor: 'await resource.requireWrite(authorizeInTransaction(deps.authorize, tx), ctx, operation)',
        },
        {
          role: 'impl',
          unit: `${WELCOME_RESULT}#WELCOME_COMMAND_RESULTS`,
          anchor:
            'hideDeniedVoided(() => resource.requireWrite(authorizeInTransaction(deps.authorize, tx), ctx, operation))',
        },
        // F-599：三类作废回执在交出“未执行”摘要前复核当前授权，撤权按 404
        {
          role: 'impl',
          unit: `${POOL}#INTEGRATION_POOL_COMMAND_RESULTS`,
          anchor:
            'hideDeniedVoided(() => requirePoolWrite(authorizeInTransaction(deps.authorize, tx), ctx, operation))',
        },
        {
          role: 'impl',
          unit: `${SCHEMES}-result.ts#INTEGRATION_SCHEME_COMMAND_RESULTS`,
          anchor: 'await readScheme(tx, ctx.tenantId, scope, ref)',
        },
        {
          role: 'impl',
          unit: `${SOURCE}#ESIGN_COMMAND_RESULTS`,
          anchor: 'await requireSource(tx, deps, ctx, ref)',
        },
        {
          role: 'impl',
          unit: `${SOURCE}#ESIGN_COMMAND_RESULTS`,
          anchor: 'isActiveAccount(tx, ctx.tenantId, ctx.userId)',
        },
        {
          role: 'impl',
          unit: `${SOURCE}#ESIGN_COMMAND_RESULTS`,
          anchor: 'await requireSource(tx, deps, ctx, sourceId)',
        },
        {
          role: 'impl',
          unit: `${TASK}#authorizeSourceSignTask`,
          anchor: "eq(scene === 'offer' ? esignTasks.offerId : esignTasks.businessId, sourceId)",
        },
        {
          role: 'impl',
          unit: `${TASK}#authorizeSourceSignTask`,
          anchor: 'eq(esignTasks.initiatorUserId, ctx.userId)',
        },
        {
          role: 'impl',
          unit: `${SOURCE}#projectSourceSignReceipt`,
          anchor: 'return { sourceId, taskId }',
        },
      ],
    },
    {
      perm: 'admin:other_settings',
      purpose: 'when:command.result.registered',
      need: { scope: 'guard', guard: 'command.result.registered' },
      at: [
        DISPATCH,
        POOL_RESULT_SCOPE,
        SCHEME_RESULT_SCOPE,
        WELCOME_RESULT_SCOPE,
        {
          role: 'impl',
          unit: `${POOL_ACCESS}#requirePoolWrite`,
          anchor: 'await requirePermission(authorize, { ...ctx, action: POOL_WRITE_ALIAS, resource: POOL_SETTINGS })',
        },
        {
          role: 'impl',
          unit: `${WELCOME_ACCESS}#requireWrite`,
          anchor: 'action: WELCOME_WRITE_ALIAS, resource: WELCOME_SETTINGS',
        },
      ],
    },
    ...(['create', 'update'] as const).map((operation): Obligation => ({
      perm: `obj:TenantBase.EmploymentSettings:${operation}`,
      purpose: 'when:command.result.registered',
      need: { scope: 'guard', guard: 'command.result.registered' },
      at: [
        DISPATCH,
        POOL_RESULT_SCOPE,
        SCHEME_RESULT_SCOPE,
        WELCOME_RESULT_SCOPE,
        {
          role: 'const',
          unit: `${POOL}#POOL_RESULT_TYPES`,
          anchor: `operation: '${operation}'`,
        },
        {
          role: 'impl',
          unit: `${POOL_ACCESS}#requirePoolWrite`,
          anchor: 'objectCode: POOL_SETTINGS, operation, payload: { integrationTaskPool: true }',
        },
        {
          role: 'impl',
          unit: `${WELCOME_ACCESS}#requireWrite`,
          anchor: 'objectCode: WELCOME_SETTINGS,',
        },
      ],
    })),
    {
      perm: 'obj:TenantBase.Offer:update',
      purpose: 'when:command.result.registered',
      need: { scope: 'guard', guard: 'command.result.registered' },
      at: [
        DISPATCH,
        {
          role: 'const',
          unit: `${SOURCE}#OFFER_SIGN_COMMAND`,
          anchor: "'POST /api/tenant/offers/:id/esign-tasks'",
        },
        {
          role: 'call',
          unit: `${SOURCE}#requireOfferSignSource`,
          anchor: "requireObjectWrite(authorize, ctx, { objectCode: OFFER_OBJECT, operation: 'update', payload: {} })",
        },
        {
          role: 'scope',
          unit: `${SOURCE}#requireOfferSignSource`,
          anchor: 'scopeAllows(scope, { orgId: source.departmentId, creatorId: source.createdBy })',
        },
      ],
    },
    {
      perm: 'obj:TenantBase.EmploymentRecord:update',
      purpose: 'when:command.result.registered',
      need: { scope: 'guard', guard: 'command.result.registered' },
      at: [
        DISPATCH,
        {
          role: 'const',
          unit: `${SOURCE}#ENTRY_SIGN_COMMAND`,
          anchor: "'POST /api/tenant/employment/pending-entries/:id/esign-tasks'",
        },
        {
          role: 'call',
          unit: `${SOURCE}#requireEntrySignSource`,
          anchor: "requireEmploymentWrite(context, 'update', {}, 'Employment.Edit', undefined, { commandOnly: true })",
        },
        {
          role: 'scope',
          unit: `${EMPLOYMENT}/replay-guard.ts#requireBusinessWriteScope`,
          anchor: "ctx.transferTarget ? undefined : ctx.scope, 'write'",
        },
      ],
    },
    {
      perm: 'btn:TenantBase.EmploymentRecord#Employment.Edit@detail',
      purpose: 'when:command.result.registered',
      at: [
        DISPATCH,
        {
          role: 'call',
          unit: `${SOURCE}#requireEntrySignSource`,
          anchor: "await requireEmploymentWrite(context, 'update', {}, 'Employment.Edit'",
        },
        {
          role: 'impl',
          unit: `${EMPLOYMENT}/context.ts#requireEmploymentWrite`,
          anchor: 'resource: buttonResource(objectCode, button, definition.level)',
        },
      ],
    },
    {
      perm: 'obj:TenantBase.Employee:view',
      purpose: 'when:command.result.registered',
      need: { scope: 'guard', guard: 'command.result.registered' },
      note: '仅任务变量实际读取过人员字段时触发',
      at: [
        DISPATCH,
        {
          role: 'impl',
          unit: `${TASK}#authorizeSignVariables`,
          anchor: "action: 'object.view', resource: EMPLOYEE_OBJECT",
        },
        {
          role: 'scope',
          unit: `${TASK}#authorizeSignVariables`,
          anchor: 'await requireEmployeeInScope(tx, { ...ctx, scope }, employeeId)',
        },
        {
          role: 'impl',
          unit: `${TASK}#authorizeSignVariables`,
          anchor: 'if (viewable && fields.some((field) => !viewable.has(field))) throw forbidden()',
        },
      ],
    },
  ],
};
