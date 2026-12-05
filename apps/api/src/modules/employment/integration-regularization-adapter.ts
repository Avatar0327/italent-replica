/**
 * F-617c：融入任务“转正申请”的业务适配器（DEC-1096）。只组合转正原入口已有的资格与写链，不新增授权编码、不改表：
 * 创建 = 对象新增 + Employment.Create + 员工范围；提交 = Employment.Submit + 业务写范围；撤回 = 原撤回资格（含原发起人）。
 * 试用结果固定取预置“正常转正”，发起人此后可经原业务入口修改（草稿 / 撤回 / 驳回单）。
 */
import { sql, type Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import { requirePermission } from '../../authorization.js';
import { activeInstanceOf } from '../approval/store.js';
import type { BusinessContext } from '../job/context.js';
import type { IntegrationProcessAdapter } from '../onboarding/integration-process-adapter.js';
import { authorizeInTransaction, resolveModuleScopeInTransaction } from '../permission/module-access.js';
import type { TenantRouteDeps } from '../../routes.js';
import { employmentApprovalHooks } from './approval-hooks.js';
import { EMPLOYMENT_OBJECT, requireEmployeeInScope, requireEmploymentWrite } from './context.js';
import { requireSavedValuesApplicable } from './field-origin-write.js';
import { assertProbationProcessesIdle } from './probation-guard.js';
import { requireEnabledProbationEntry } from './probation-results.js';
import { lockEmploymentEmployee, rowsOf } from './record-store.js';
import { createRegularizationBusiness } from './regularization.js';
import { requireBusinessWriteScope } from './replay-guard.js';
import { requireEmploymentTransitionWrite } from './transition-access.js';
import { transitionEmployment } from './transitions.js';
import { requireEmployeeTransferBusiness } from '../transfer/employee-policy.js';
import type { EmploymentContext } from './types.js';
import { employmentWithdrawalFailure } from './withdraw-eligibility.js';

/** DEC-1096：预置“正常转正”，与默认转正日（预计试用结束日次日）同为“按期转正”。 */
const PRESET_RESULT = 'normal';
const REQUEST_BODY = { kind: 'regularization', mode: 'application' } as const;
/** 业务单仍可由原入口继续办理的状态：草稿（含撤回）、被驳回、审批中。 */
const RESUMABLE = new Set(['draft', 'rejected', 'in_review']);
const CLOSED = new Set(['approved', 'disapproved', 'voided', 'effective', 'deleted']);

type Deps = Pick<TenantRouteDeps, 'authorize' | 'clock'>;

/** 事务内按当前授权与数据范围重建原入口的任职上下文：不沿用任何事务外的范围快照。 */
async function scopedContext(tx: Tx, deps: Deps, ctx: BusinessContext): Promise<EmploymentContext> {
  const authorize = authorizeInTransaction(deps.authorize, tx);
  const scope = await resolveModuleScopeInTransaction(deps, ctx, tx, EMPLOYMENT_OBJECT);
  const trustedScopeBypass = await authorize({ ...ctx, action: 'data.scope.all' });
  return { ...ctx, authorize, scope, objectCode: EMPLOYMENT_OBJECT, trustedScopeBypass };
}

async function businessRow(tx: Tx, tenantId: string, id: string, lock: boolean) {
  const [row] = rowsOf<{ revision: number; state: string | null }>(
    await tx.execute(sql`
      SELECT b.revision, s.state FROM employment_business_objects b
      LEFT JOIN LATERAL (SELECT s.state FROM employment_state_events s WHERE s.tenant_id=b.tenant_id
        AND s.business_id=b.id ORDER BY s.event_no DESC LIMIT 1) s ON true
      WHERE b.tenant_id=${tenantId} AND b.id=${id}::uuid ${lock ? sql`FOR NO KEY UPDATE OF b` : sql``}`),
  );
  if (!row) throw new AppError('NOT_FOUND', '任职业务不存在');
  return row;
}

async function requireResultEnabled(tx: Tx, tenantId: string) {
  try {
    await requireEnabledProbationEntry(tx, tenantId, PRESET_RESULT);
  } catch (error) {
    // 字典项停用 / 缺失属于租户配置状态，融入办理按冲突回滚而不是请求参数错误
    if (error instanceof AppError && error.code === 'VALIDATION_FAILED')
      throw new AppError('CONFLICT', '预置试用结果“正常转正”不可用，请先在试用结果字典启用', {
        reason: 'INTEGRATION_PROCESS_RESULT_UNAVAILABLE',
      });
    throw error;
  }
}

/** 首发：创建转正业务单并提交审批；任一步失败整笔回滚，由调用方事务保证。 */
async function launchRegularization(tx: Tx, deps: Deps, ctx: BusinessContext, employeeId: string) {
  const scoped = await scopedContext(tx, deps, ctx);
  await requireResultEnabled(tx, ctx.tenantId);
  // 融入任务的 revision 不是员工 revision：创建入口要的是员工当前版本，锁后读出即可
  const employee = await lockEmploymentEmployee(tx, scoped, employeeId);
  const created = await createRegularizationBusiness(
    tx,
    { ...scoped, expectedRevision: employee.revision },
    employeeId,
    {
      ...REQUEST_BODY,
      probationResult: PRESET_RESULT,
    },
  );
  await requireBusinessWriteScope(tx, scoped.authorize!, scoped, created.id);
  await requireEmployeeTransferBusiness(tx, scoped, created.id);
  await requireSavedValuesApplicable(tx, scoped, created.id);
  await transitionEmployment(
    tx,
    { ...scoped, expectedRevision: created.revision },
    { id: created.id, action: 'submit' },
  );
  await employmentApprovalHooks.submitted(tx, scoped, created.id);
  const instance = await activeInstanceOf(tx, ctx.tenantId, 'employment', created.id, false);
  if (!instance) throw new AppError('CONFLICT', '转正申请未进入审批', { reason: 'INTEGRATION_PROCESS_NOT_STARTED' });
  return { businessId: created.id, approvalInstanceId: instance.id };
}

async function closeRegularization(
  tx: Tx,
  deps: Deps,
  ctx: BusinessContext,
  businessId: string,
  reason: 'terminate' | 'exit',
) {
  if (reason === 'exit') {
    // 离职生效已由原联动作废在途转正申请：这里只读确认，不再写业务
    const { state } = await businessRow(tx, ctx.tenantId, businessId, false);
    return state === 'voided' || state === 'deleted' ? 'closed' : 'preserved';
  }
  const scoped = await scopedContext(tx, deps, ctx);
  const failure = await employmentWithdrawalFailure(tx, scoped, businessId);
  if (failure) throw failure;
  const { revision } = await businessRow(tx, ctx.tenantId, businessId, true);
  await transitionEmployment(tx, { ...scoped, expectedRevision: revision }, { id: businessId, action: 'withdraw' });
  await employmentApprovalHooks.withdrawn(tx, scoped, businessId);
  return 'closed' as const;
}

export function regularizationIntegrationAdapter(deps: Deps): IntegrationProcessAdapter {
  return {
    businessType: 'employment',
    async locate(tx, tenantId, businessId) {
      const [row] = rowsOf<{ employeeId: string; staffId: string | null; kind: string; mode: string }>(
        await tx.execute(sql`
          SELECT b.employee_id AS "employeeId", COALESCE(rg.staff_id, p.selected_staff_id) AS "staffId",
            p.kind, p.mode
          FROM employment_business_objects b
          JOIN LATERAL (SELECT p.* FROM employment_payload_versions p WHERE p.tenant_id=b.tenant_id
            AND p.business_id=b.id ORDER BY p.version_no DESC LIMIT 1) p ON true
          LEFT JOIN employment_records rg ON rg.tenant_id=b.tenant_id AND rg.id=b.id
          WHERE b.tenant_id=${tenantId} AND b.id=${businessId}::uuid FOR NO KEY UPDATE OF b`),
      );
      if (!row || row.kind !== 'regularization' || row.mode !== 'application' || !row.staffId) return null;
      return { employeeId: row.employeeId, staffId: row.staffId };
    },
    async authorizeLaunch(tx, ctx, subject) {
      const scoped = await scopedContext(tx, deps, ctx);
      await requirePermission(scoped.authorize!, {
        ...scoped,
        action: 'object.create',
        resource: EMPLOYMENT_OBJECT,
        fields: [],
      });
      await requireEmploymentWrite(scoped, 'create', REQUEST_BODY, 'Employment.Create');
      await requireEmployeeInScope(tx, scoped, subject.employeeId);
      await requireEmploymentTransitionWrite(scoped, 'submit');
    },
    async checkDuplicate(tx, ctx, subject) {
      await assertProbationProcessesIdle(tx, await scopedContext(tx, deps, ctx), {
        employeeId: subject.employeeId,
        action: 'apply',
      });
    },
    launch: (tx, ctx, subject) => launchRegularization(tx, deps, ctx, subject.employeeId),
    async authorizeReceipt(tx, ctx, reference) {
      // 回执以审批发起人的当前现权复核：与创建入口同一对象新增权、员工范围与业务写范围
      const scoped = await scopedContext(tx, deps, ctx);
      await requirePermission(scoped.authorize!, {
        ...scoped,
        action: 'object.create',
        resource: EMPLOYMENT_OBJECT,
        fields: [],
      });
      const business = await requireBusinessWriteScope(tx, scoped.authorize!, scoped, reference.businessId);
      await requireEmployeeInScope(tx, scoped, business.employeeId);
    },
    async canResubmit(tx, ctx, reference) {
      const { state } = await businessRow(tx, ctx.tenantId, reference.businessId, false);
      if (state && RESUMABLE.has(state)) return true;
      if (state && CLOSED.has(state)) return false;
      throw new AppError('SERVICE_UNAVAILABLE', '转正申请状态未知，不能确认已收口');
    },
    close: (tx, ctx, reference, reason) => closeRegularization(tx, deps, ctx, reference.businessId, reason),
  };
}
