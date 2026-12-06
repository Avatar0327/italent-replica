/**
 * F-617c：融入任务“转正申请”的业务适配器（DEC-1096）。只组合转正原入口已有的资格与写链，不新增授权编码、不改表：
 * 创建 = 对象新增 + Employment.Create + 员工范围；提交 = Employment.Submit + 业务写范围；撤回 = 原撤回资格（含原发起人）。
 * 试用结果固定取预置“正常转正”，发起人此后可经原业务入口修改（草稿 / 撤回 / 驳回单）。
 */
import { sql, type Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import { requirePermission } from '../../authorization.js';
import { holdFailClosed } from '../../commands.js';
import { latestInstanceOf } from '../approval/store.js';
import type { BusinessContext } from '../job/context.js';
import type { IntegrationProcessAdapter } from '../onboarding/integration-process-adapter.js';
import { authorizeInTransaction, resolveModuleScopeInTransaction } from '../permission/module-access.js';
import type { TenantRouteDeps } from '../../routes.js';
import { employmentApprovalHooks } from './approval-hooks.js';
import { EMPLOYMENT_OBJECT, requireEmployeeInScope, requireEmploymentWrite } from './context.js';
import { requireSavedValuesApplicable } from './field-origin-write.js';
import { assertProbationProcessesIdle, regularizationInReviewId } from './probation-guard.js';
import { requireDetailReadableInTransaction } from './read-decision.js';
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
/** 字段授权只看载荷键（object-write.ts）：转正日期的取值不参与判定，授权时不读试用信息。 */
const WRITE_PAYLOAD = { ...REQUEST_BODY, effectiveDate: null };
/** 业务单仍可由原入口继续办理的状态：草稿（含撤回）、被驳回、审批中。 */
const RESUMABLE = new Set(['draft', 'rejected', 'in_review']);
const CLOSED = new Set(['approved', 'disapproved', 'voided', 'effective', 'deleted']);
/**
 * 原单复核段的数据库等待上限（DEC-1119）：复核只做无锁读，正常不等锁；数据库维护持表级排他锁等异常等待到点即取消，
 * 按不能确认可读处理，时延与无原单的拒绝同一量级。只在复核段生效，确认可读后恢复事务原值，不改其他路径与原任职详情入口。
 */
const RECHECK_LOCK_WAIT = '200ms';
const RECHECK_STATEMENT_LIMIT = '2s';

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

const RESULT_UNAVAILABLE = new Set(['PROBATION_RESULT_DISABLED', 'PROBATION_RESULT_UNKNOWN']);

/** 实际建单校验抛出的字典项停用 / 缺失属于租户配置状态：融入办理按冲突回滚，其余校验保留原错误码。 */
async function createMapped(tx: Tx, scoped: EmploymentContext, employeeId: string) {
  try {
    return await createRegularizationBusiness(tx, scoped, employeeId, {
      ...REQUEST_BODY,
      probationResult: PRESET_RESULT,
    });
  } catch (error) {
    const reason = error instanceof AppError ? (error.details as { reason?: string } | undefined)?.reason : undefined;
    if (error instanceof AppError && error.code === 'VALIDATION_FAILED' && reason && RESULT_UNAVAILABLE.has(reason))
      throw new AppError('CONFLICT', '预置试用结果“正常转正”不可用，请先在试用结果字典启用', {
        reason: 'INTEGRATION_PROCESS_RESULT_UNAVAILABLE',
      });
    throw error;
  }
}

/**
 * 首发与回执共用的现权校验（DEC-1016），分两段：先验对象新增与员工范围，范围外一律同形 404；
 * 再验 Employment.Create 字段写权与 Employment.Submit。两段都不读试用信息：缺预计试用结束日的 400 留到建单时，
 * 拒权的人无论员工有没有结束日都只得到同一个 403。
 */
async function requireLaunchTarget(tx: Tx, scoped: EmploymentContext, employeeId: string) {
  await requirePermission(scoped.authorize!, {
    ...scoped,
    action: 'object.create',
    resource: EMPLOYMENT_OBJECT,
    fields: [],
  });
  await requireEmployeeInScope(tx, scoped, employeeId);
}

async function requireLaunchWrite(scoped: EmploymentContext) {
  await requireEmploymentWrite(scoped, 'create', WRITE_PAYLOAD, 'Employment.Create');
  await requireEmploymentTransitionWrite(scoped, 'submit');
}

/**
 * 互斥命中后的【原单复核】，失败即关（DEC-1016、DEC-1117）：按原任职详情入口确认可读（详情页面 / 数据源 / 实体范围，
 * 页面可覆盖实体；DEC-177、已办冻结份与任职查看权，与详情同一组函数）才交给互斥检查报 409 审批中。除此之外的一切结果——
 * 读不到、查看权拒绝、范围解析超限 413、办理份缺失 503 及任何未预期异常——一律按员工越范围处理，与
 * requireEmployeeInScope 同码同文 404，不披露原单；抛出即整单回滚，零业务写入。这里不按错误码白名单归类。
 * 命中即向命令执行器登记失败即关、复核正常返回才撤销（DEC-1118）：复核途中连接关闭、驱动直接拒绝外层事务时也同此 404。
 * 复核段设数据库等待上限，到点同此 404；登记在时执行器不再回查台账，同键别的请求的台账不覆盖此 404（DEC-1119）。
 */
async function requireConflictVisible(
  tx: Tx,
  deps: Deps,
  ctx: BusinessContext,
  scoped: EmploymentContext,
  employeeId: string,
) {
  const id = await regularizationInReviewId(tx, scoped, { employeeId, action: 'apply' });
  if (!id) return;
  const hidden = new AppError('NOT_FOUND', '任职数据不存在');
  const confirmed = holdFailClosed(hidden);
  try {
    const restore = await capRecheckWaits(tx);
    await requireDetailReadableInTransaction(tx, deps, ctx, id);
    await restore();
  } catch {
    throw hidden;
  }
  confirmed();
}

/** 复核段局部设等待上限（set_config 事务内语义，随事务结束失效），返回恢复事务原值的函数（DEC-1119）。 */
async function capRecheckWaits(tx: Tx) {
  const [previous] = rowsOf<{ lock: string; statement: string }>(
    await tx.execute(sql`SELECT current_setting('lock_timeout') AS lock,
      current_setting('statement_timeout') AS statement`),
  );
  const apply = (lock: string, statement: string) =>
    tx.execute(sql`SELECT set_config('lock_timeout', ${lock}, true),
      set_config('statement_timeout', ${statement}, true)`);
  await apply(RECHECK_LOCK_WAIT, RECHECK_STATEMENT_LIMIT);
  return () => apply(previous!.lock, previous!.statement);
}

/** 首发：创建转正业务单并提交审批；任一步失败整笔回滚，由调用方事务保证。 */
async function launchRegularization(tx: Tx, deps: Deps, ctx: BusinessContext, employeeId: string) {
  const scoped = await scopedContext(tx, deps, ctx);
  // 融入任务的 revision 不是员工 revision：创建入口要的是员工当前版本，锁后读出即可
  const employee = await lockEmploymentEmployee(tx, scoped, employeeId);
  const created = await createMapped(tx, { ...scoped, expectedRevision: employee.revision }, employeeId);
  await requireBusinessWriteScope(tx, scoped.authorize!, scoped, created.id);
  await requireEmployeeTransferBusiness(tx, scoped, created.id);
  await requireSavedValuesApplicable(tx, scoped, created.id);
  await transitionEmployment(
    tx,
    { ...scoped, expectedRevision: created.revision },
    { id: created.id, action: 'submit' },
  );
  await employmentApprovalHooks.submitted(tx, scoped, created.id);
  // 即时批准时引擎已在提交事务内把实例置为 approved，所以按刚建的业务单读含终态的最新实例
  const instance = await latestInstanceOf(tx, ctx.tenantId, 'employment', created.id);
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

type Ports = IntegrationProcessAdapter;

/** 只读定位与可恢复判断：起计划、批量、重启等 HR 命令只需要这些，不碰任何转正授权（F-039 声明按此划分）。 */
export function regularizationReadPorts(): Pick<Ports, 'businessType' | 'locate' | 'canResubmit'> {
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
    async canResubmit(tx, ctx, reference) {
      const { state } = await businessRow(tx, ctx.tenantId, reference.businessId, false);
      if (state && RESUMABLE.has(state)) return true;
      if (state && CLOSED.has(state)) return false;
      throw new AppError('SERVICE_UNAVAILABLE', '转正申请状态未知，不能确认已收口');
    },
  };
}

/** 办理入口与批准回执：创建 + 提交的现权复核都在这里（DEC-1096、DEC-1016）。 */
export function regularizationLaunchPorts(
  deps: Deps,
): Pick<Ports, 'authorizeLaunch' | 'checkDuplicate' | 'launch' | 'authorizeReceipt'> {
  return {
    async authorizeLaunch(tx, ctx, subject) {
      const scoped = await scopedContext(tx, deps, ctx);
      await requireLaunchTarget(tx, scoped, subject.employeeId);
      await requireLaunchWrite(scoped);
    },
    async checkDuplicate(tx, ctx, subject) {
      const scoped = await scopedContext(tx, deps, ctx);
      await requireConflictVisible(tx, deps, ctx, scoped, subject.employeeId);
      await assertProbationProcessesIdle(tx, scoped, { employeeId: subject.employeeId, action: 'apply' });
    },
    launch: (tx, ctx, subject) => launchRegularization(tx, deps, ctx, subject.employeeId),
    async authorizeReceipt(tx, ctx, subject, reference) {
      // 回执以审批发起人的当前现权复核（DEC-1016）：先用已核实的计划员工验员工范围，范围外同形 404，
      // 再读原单验写范围，最后验字段写权与按钮；都不读当前试用信息
      const scoped = await scopedContext(tx, deps, ctx);
      await requireLaunchTarget(tx, scoped, subject.employeeId);
      await requireBusinessWriteScope(tx, scoped.authorize!, scoped, reference.businessId, subject.employeeId);
      await requireLaunchWrite(scoped);
    },
  };
}

/** HR 终止时的撤回：资格即原撤回入口的资格（写权、按钮、业务范围与原发起人）。 */
export function regularizationClosePorts(deps: Deps): Pick<Ports, 'close'> {
  return { close: (tx, ctx, reference, reason) => closeRegularization(tx, deps, ctx, reference.businessId, reason) };
}
