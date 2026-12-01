import { affectsEstablishmentOccupancy } from '../establishment/employment-check.js';
import { assertEstablishmentCapacity, type EstablishmentWarning } from './activation-checks.js';
import { sql, type Tx } from '@italent/db';
import { PART_TIME_KIND, tenantLocalDate } from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import { employmentRecordVisibleTo, requireEmploymentWrite, requireLinkedEmploymentRecord } from './context.js';
import { AppError } from '../../errors.js';
import { getCustomFieldsForInheritance } from './configuration.js';
import { currentEmploymentCycle } from './cycles.js';
import { loadEmploymentRecord } from './read-model.js';
import { camelRow, rowsOf, snapshotFields, type EmploymentPayloadRow } from './record-store.js';
import {
  matchingForwardChanges,
  applyForwardChanges,
  skipsWholeRecord,
  wholeRecordSkipReminder,
  FORWARD_PRESET_FIELDS,
  type ForwardValues,
  type ForwardFieldChange,
} from './forward-rules.js';
import { availableForwardChanges, referenceCheckDate } from './forward-references.js';
import {
  appendForwardPayload,
  auditForwardTarget,
  forwardFieldCode,
  forwardTargetOrigins,
  loadForwardSource,
} from './forward-store.js';
import { beginPropagationCommand, type PropagationTrigger } from './propagation-command-store.js';
import { finalExecutionDateSql, QUEUE_SHIFTED_KINDS } from './activation-store.js';
import { operationKey, plannedEffectiveDate } from './timeline.js';
import type { EmploymentContext, EmploymentState } from './types.js';

export interface ForwardSource {
  readonly establishmentWarnings?: EstablishmentWarning[];
  readonly employeeId: string;
  readonly businessId?: string;
  readonly staffId: string;
  readonly effectiveDate: string;
  readonly evaluationDate?: string;
  readonly before: ForwardValues;
  readonly after: ForwardValues;
}
type ForwardWriteSource = ForwardSource & {
  readonly businessId: string;
  readonly trigger: Extract<PropagationTrigger, 'record-edit' | 'materialize' | 'import' | 'rehire-seniority'>;
};
interface ForwardTarget {
  readonly payload: EmploymentPayloadRow;
  readonly status: EmploymentState;
  readonly values: ForwardValues;
}
export interface ForwardChange {
  readonly businessId: string;
  readonly staffId: string;
  readonly status: EmploymentState;
  readonly fields: readonly ForwardFieldChange[];
}
/** DEC-120：因规则②整条跳过的后续记录；fields 为本可按值匹配同步的字段，提醒 HR 核对、需要时手工处理。 */
export interface WholeRecordSkip extends ForwardChange {
  readonly effectiveDate: string;
  readonly reason: 'DEPARTMENT_POSITION_MISMATCH';
}
export interface ForwardPlan {
  readonly changes: ForwardChange[];
  readonly skipped: { readonly businessId?: string; readonly reason: string; readonly fields?: string[] }[];
  readonly wholeRecordSkips: WholeRecordSkip[];
}
const TARGET_LIMIT = 1000;

/** 已落地的源记录（生效、编辑）按其时间轴位置比较；尚未落地（预览新增）视为生效日当天最后一条。 */
async function sourceOrder(tx: Tx, ctx: EmploymentContext, source: ForwardSource): Promise<number | null> {
  if (!source.businessId) return null;
  const [point] = rowsOf<{ sortOrder: number }>(
    await tx.execute(sql`
    SELECT sort_order AS "sortOrder" FROM employment_timeline
    WHERE tenant_id=${ctx.tenantId} AND employee_id=${source.employeeId}::uuid
      AND record_id=${source.businessId}::uuid AND start_date=${source.effectiveDate}::date
  `),
  );
  return point?.sortOrder ?? null;
}

/**
 * 候选查询只访问已锁定员工的周期；超预算整体拒绝，绝不静默截断。
 * 已生效记录取时间轴上排在源记录之后的（DEC-108、AC-FWD-13）；未落地申请按 DEC-195 投影比较实际执行日、
 * 原计划日与操作序号，避免重复迟到改期丢失后续申请（07 A2）。
 * TODO(需取证 #44)：编辑同日在前的记录时，原站是否也更新同日在后的生效记录未实测（新增业务总在当日最后，不受影响）。
 */
/**
 * DEC-195：未落地调动与离职（设计 §5.0 D-9）投影到最终执行日期，重复改期始终取原计划日，再按操作序号比较。
 * 最终执行日期只用 activation-store.ts `finalExecutionDateSql`（domain execution-order.ts 的镜像）。
 */
function pendingAfterSource(ctx: EmploymentContext, source: ForwardSource): SQL {
  const planned = plannedEffectiveDate(ctx.tenantId, sql`b.id`, sql`p.effective_date`);
  const today = tenantLocalDate(ctx.now, ctx.timezone);
  const executionDate = finalExecutionDateSql(sql`p.kind`, planned, today, QUEUE_SHIFTED_KINDS);
  const sourcePlanned = source.businessId
    ? plannedEffectiveDate(ctx.tenantId, sql`${source.businessId}::uuid`, sql`${source.effectiveDate}::date`)
    : sql`${source.effectiveDate}::date`;
  // 正在保存的直接业务 / 预览尚无操作事件，仍视为同日最新操作，不能改写在前的申请。
  const sourceKey = source.businessId ? operationKey(ctx.tenantId, sql`${source.businessId}::uuid`) : sql`NULL`;
  return sql`(${executionDate},${planned},${operationKey(ctx.tenantId, sql`b.id`)})
    > (${source.effectiveDate}::date,${sourcePlanned},${sourceKey})`;
}

async function candidates(tx: Tx, ctx: EmploymentContext, source: ForwardSource): Promise<ForwardTarget[]> {
  const order = await sourceOrder(tx, ctx, source);
  const laterEffective =
    order === null
      ? sql`t.start_date>${source.effectiveDate}::date`
      : sql`(t.start_date,t.sort_order)>(${source.effectiveDate}::date,${order})`;
  const rows = rowsOf<Record<string, unknown>>(
    await tx.execute(sql`
    SELECT p.*,s.state FROM employment_business_objects b
    JOIN LATERAL (SELECT * FROM employment_payload_versions p
      WHERE p.tenant_id=b.tenant_id AND p.employee_id=b.employee_id AND p.business_id=b.id
      ORDER BY p.version_no DESC LIMIT 1) p ON true
    JOIN LATERAL (SELECT state FROM employment_state_events s
      WHERE s.tenant_id=b.tenant_id AND s.employee_id=b.employee_id AND s.business_id=b.id
      ORDER BY s.event_no DESC LIMIT 1) s ON true
    LEFT JOIN employment_records r ON r.tenant_id=b.tenant_id AND r.employee_id=b.employee_id AND r.id=b.id
    LEFT JOIN employment_timeline t ON t.tenant_id=r.tenant_id AND t.employee_id=r.employee_id AND t.record_id=r.id
    WHERE b.tenant_id=${ctx.tenantId} AND b.employee_id=${source.employeeId}::uuid
      ${source.businessId ? sql`AND b.id<>${source.businessId}::uuid` : sql``}
      AND p.kind<>${PART_TIME_KIND}
      AND (r.staff_id=${source.staffId}::uuid OR (r.id IS NULL AND p.selected_staff_id=${source.staffId}::uuid))
      AND ((s.state='effective' AND ${laterEffective})
        OR (s.state IN ('draft','in_review','approved','rejected')
          AND ${pendingAfterSource(ctx, source)}))
    ORDER BY p.effective_date,t.sort_order NULLS LAST,b.created_at,b.id LIMIT ${TARGET_LIMIT + 1}
  `),
  );
  if (rows.length > TARGET_LIMIT) throw new AppError('PAYLOAD_TOO_LARGE', '向后更新目标超过单次处理上限');
  const result: ForwardTarget[] = [];
  for (const raw of rows) {
    const { state, ...row } = camelRow(raw);
    const payload = { ...row, fields: snapshotFields(row) } as unknown as EmploymentPayloadRow;
    const effective =
      state === 'effective'
        ? await loadEmploymentRecord(tx, ctx.tenantId, payload.businessId, payload.effectiveDate)
        : null;
    if (state === 'effective' && !effective) continue;
    result.push({ payload, status: state as EmploymentState, values: effective ?? payload });
  }
  return result;
}

/** 调用方先锁员工；预览与写入都调用此服务，使用同一候选与替换规则。 */
function beginForwardCommand(tx: Tx, ctx: EmploymentContext, source: ForwardWriteSource, custom: readonly string[]) {
  return beginPropagationCommand(tx, ctx, source, {
    kind: 'forward-update',
    trigger: source.trigger,
    changes: matchingForwardChanges(source.before, source.after, source.before, custom).map(({ field, ...change }) => ({
      field: forwardFieldCode(field),
      ...change,
    })),
    config: [...FORWARD_PRESET_FIELDS.map(forwardFieldCode), ...custom.map((id) => `custom:${id}`)],
  });
}

export async function forwardUpdateEmployment(
  tx: Tx,
  ctx: EmploymentContext,
  ...args: [source: ForwardWriteSource] | [source: ForwardSource, dryRun: true]
): Promise<ForwardPlan> {
  const [source, dryRun = false] = args;
  const plan: ForwardPlan = { changes: [], skipped: [], wholeRecordSkips: [] };
  const evaluationDate = source.evaluationDate ?? tenantLocalDate(ctx.now, ctx.timezone);
  const current = await currentEmploymentCycle(tx, ctx, source.employeeId, evaluationDate);
  if (dryRun && current?.id !== source.staffId) {
    // 07 A2：只在当前任职周期内向后更新；旧周期补录已由 DEC-111 拒绝，这里只剩未来周期（Q-M0-26 待取证）。
    plan.skipped.push({ reason: 'NOT_CURRENT_EMPLOYMENT_CYCLE' });
    return plan;
  }
  const custom = (await getCustomFieldsForInheritance(tx, ctx.tenantId))
    .filter((field) => field.inherit)
    .map((field) => field.id);
  const recordCommand = !dryRun && 'trigger' in source ? await beginForwardCommand(tx, ctx, source, custom) : undefined;
  if (current?.id !== source.staffId) {
    plan.skipped.push({ reason: 'NOT_CURRENT_EMPLOYMENT_CYCLE' });
    await recordCommand?.(0);
    return plan;
  }
  const targets = await candidates(tx, ctx, source);
  const cache = new Map<string, boolean>();
  let sourceVersion: Awaited<ReturnType<typeof loadForwardSource>> | undefined;
  for (const target of targets) {
    if (skipsWholeRecord(source.before, source.after, target.values)) {
      await remindWholeRecordSkip(tx, ctx, source, target, custom, cache, plan);
      continue;
    }
    const changes = matchingForwardChanges(source.before, source.after, target.values, custom);
    // DEC-178：后续记录按 DEC-177 对操作人可见即改写，不可见整单拒绝（改写前后各判一次）。
    const linked = (departmentId: string | null) =>
      requireLinkedEmploymentRecord(tx, ctx, source.employeeId, departmentId, target.payload.businessId);
    if (changes.length) await linked(target.values.fields.departmentId);
    const checkDate = referenceCheckDate(target.payload);
    const available = await availableForwardChanges(tx, ctx, changes, checkDate, cache, {
      employeeId: source.employeeId,
      businessId: target.payload.businessId,
      effectiveDate: target.payload.effectiveDate,
      effective: target.status === 'effective',
    });
    if (available.skipped.length)
      plan.skipped.push({
        businessId: target.payload.businessId,
        reason: 'REFERENCE_UNAVAILABLE',
        fields: available.skipped,
      });
    // `19` §3.1 Q-M0-58：后续记录改成新经理会形成循环汇报时只跳过该字段，主记录照常保存（同引用不可用的处理）。
    if (available.cyclic.length)
      plan.skipped.push({ businessId: target.payload.businessId, reason: 'REPORTING_CYCLE', fields: available.cyclic });
    if (!available.accepted.length) continue;
    const nextValues = applyForwardChanges(target.values, available.accepted);
    await linked(nextValues.fields.departmentId);
    if (!dryRun)
      await requireEmploymentWrite(
        ctx,
        'update',
        Object.fromEntries(available.accepted.map((change) => [change.field.replace(/^preset:/, ''), change.after])),
      );
    plan.changes.push({
      businessId: target.payload.businessId,
      staffId: source.staffId,
      status: target.status,
      fields: available.accepted,
    });
    if (!dryRun) {
      if (!source.businessId) throw new TypeError('向后更新必须关联触发业务');
      sourceVersion ??= await loadForwardSource(tx, ctx, source.businessId, source.before.fields, source.after.fields);
      await writeForwardTarget(tx, ctx, sourceVersion, source, target, nextValues, available.accepted);
    }
  }
  await recordCommand?.(plan.changes.length);
  return plan;
}

/** 不写入任何数据；只提醒对操作人可见（DEC-177）的记录，不可见的与无改动时一样静默跳过，不暴露其字段值。 */
async function remindWholeRecordSkip(
  tx: Tx,
  ctx: EmploymentContext,
  source: ForwardSource,
  target: ForwardTarget,
  custom: readonly string[],
  cache: Map<string, boolean>,
  plan: ForwardPlan,
): Promise<void> {
  const { businessId, effectiveDate } = target.payload;
  if (!(await employmentRecordVisibleTo(tx, ctx, source.employeeId, target.values.fields.departmentId, businessId)))
    return;
  const reminders = wholeRecordSkipReminder(source.before, source.after, target.values, custom);
  const available = await availableForwardChanges(tx, ctx, reminders, referenceCheckDate(target.payload), cache);
  plan.wholeRecordSkips.push({
    businessId,
    staffId: source.staffId,
    status: target.status,
    effectiveDate,
    reason: 'DEPARTMENT_POSITION_MISMATCH',
    fields: available.accepted,
  });
}

async function writeForwardTarget(
  tx: Tx,
  ctx: EmploymentContext,
  sourceVersion: Awaited<ReturnType<typeof loadForwardSource>>,
  source: ForwardSource,
  target: ForwardTarget,
  nextValues: ForwardValues,
  accepted: readonly ForwardFieldChange[],
) {
  if (
    await affectsEstablishmentOccupancy(tx, ctx, target.values.fields, nextValues.fields, target.payload.effectiveDate)
  )
    await assertEstablishmentCapacity(
      tx,
      ctx,
      {
        businessId: target.payload.businessId,
        employeeId: source.employeeId,
        kind: 'transfer',
        effectiveDate: target.payload.effectiveDate,
        fields: nextValues.fields,
        departmentId: nextValues.fields.departmentId,
        positionId: nextValues.fields.positionId,
      },
      source.establishmentWarnings,
    );
  const next = await appendForwardPayload(
    tx,
    ctx,
    target.payload,
    nextValues,
    sourceVersion.businessId,
    target.status === 'effective',
    accepted,
    forwardTargetOrigins(sourceVersion, accepted),
  );
  await auditForwardTarget(tx, ctx, next, accepted, sourceVersion.versionNo);
}
