import { and, employmentFieldOrigins, eq, inArray, sql, type Tx } from '@italent/db';
import {
  effectiveOrigin,
  foldFieldOrigins,
  planLateRebuild,
  rebuildFactKey,
  type EmployType,
  type FieldOriginKind,
  type RebuildFact,
  type RebuildFactResult,
  type RebuildStep,
} from '@italent/domain';
import { AppError } from '../../errors.js';
import { isEmployeeTransfer, POSITION_FIELD } from '../transfer/employee-position.js';
import { getCustomFieldsForInheritance } from './configuration.js';
import { auditEmployment, employmentRecordVisibleTo, requireEmploymentWrite } from './context.js';
import type { RebuildActor } from './late-rebuild.js';
import { loadFieldOrigins, type FieldOriginDraft } from './field-origin-store.js';
import { appendPayloadFieldOrigins } from './field-origin-write.js';
import { availableForwardChanges } from './forward-references.js';
import { FORWARD_PRESET_FIELDS, matchingForwardChanges, type ForwardValues } from './forward-rules.js';
import { appendForwardPayload, forwardFieldCode } from './forward-store.js';
import { personnelHooks } from './personnel-hooks.js';
import { beginPropagationCommand } from './propagation-command-store.js';
import { findPredecessor, listEmploymentRecordsByIds, loadEmploymentRecord } from './read-model.js';
import {
  bumpEmploymentBusiness,
  lockEmploymentBusiness,
  rowsOf,
  type LockedEmploymentBusiness,
} from './record-store.js';
import { validateNewEmploymentReferences } from './references.js';
import { findReportingCycle } from './reporting-cycle.js';
import { LATE_WINDOW_LIMIT, REBUILD_REQUIRED } from './late-transfer.js';
import { operationKey, plannedEffectiveDate, timelinePosition } from './timeline.js';
import type { CustomFields, EmploymentContext, EmploymentRecord, PresetFields } from './types.js';
import { loadEmploymentCycle, materializeEmploymentRecord, projectRecordLanding } from './write-service.js';

const BLOCKING_STATES = sql`('draft','in_review','approved','rejected')`;

interface TimelineRow {
  readonly id: string;
  readonly date: string;
  readonly order: number;
  readonly kind: string;
}

type Plan = Parameters<typeof planLateRebuild>;
export interface RebuildInput {
  readonly records: Plan[0];
  readonly predecessor: Plan[1];
  readonly originalPredecessor: EmploymentRecord;
  readonly targets: ReadonlyMap<string, EmploymentRecord>;
  readonly cycle: string;
  readonly pendingCycleEmployType?: EmployType;
  readonly overlay: ReadonlySet<string>;
}

function values({ fields, customFields }: ForwardValues) {
  return new Map([
    ...Object.entries(fields).map(([key, value]) => [`preset:${key}`, value] as const),
    ...Object.entries(customFields).map(([key, value]) => [`custom:${key}`, value] as const),
  ]);
}

function snapshots(values: RebuildStep['values']): ForwardValues {
  const fields = Object.fromEntries(
    [...values]
      .filter(([key]) => key.startsWith('preset:'))
      .map(([code, value]) => [code.slice('preset:'.length), value]),
  );
  const customFields = Object.fromEntries(
    [...values]
      .filter(([key]) => key.startsWith('custom:'))
      .map(([code, value]) => [code.slice('custom:'.length), value]),
  );
  return { fields: fields as unknown as PresetFields, customFields: customFields as CustomFields };
}

async function originalPoint(tx: Tx, ctx: EmploymentContext, business: LockedEmploymentBusiness, p: string) {
  const [existing] = rowsOf<{ order: number }>(
    await tx.execute(sql`
    SELECT sort_order AS "order" FROM employment_timeline
    WHERE tenant_id=${ctx.tenantId} AND employee_id=${business.employeeId} AND record_id=${business.id}
  `),
  );
  return existing ?? timelinePosition(tx, ctx, business.employeeId, p, business.id);
}

async function followingRecords(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  cycle: string,
  p: string,
  order: number,
) {
  return rowsOf<TimelineRow>(
    await tx.execute(sql`
    SELECT t.record_id AS id, t.start_date::text AS date, t.sort_order AS "order", r.kind
    FROM employment_timeline t JOIN employment_records r
      ON r.tenant_id=t.tenant_id AND r.employee_id=t.employee_id AND r.id=t.record_id
    WHERE t.tenant_id=${ctx.tenantId} AND t.employee_id=${business.employeeId} AND t.staff_id=${cycle}
      AND t.record_id<>${business.id} AND (t.start_date,t.sort_order)>=(${p}::date,${order})
    ORDER BY t.start_date,t.sort_order LIMIT ${LATE_WINDOW_LIMIT + 1}
  `),
  );
}

/** 条件 b、g。已摘下的记录不进入时间轴，也不再按在途申请投影。 */
async function hasUncoveredBusiness(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  cycle: string,
  p: string,
) {
  const [row] = rowsOf<{ blocked: boolean }>(
    await tx.execute(sql`
    SELECT EXISTS (
      SELECT 1 FROM employment_timeline t
      WHERE t.tenant_id=${ctx.tenantId} AND t.employee_id=${business.employeeId} AND t.staff_id=${cycle}
        AND t.record_id<>${business.id}
        AND t.start_date>${plannedEffectiveDate(ctx.tenantId, sql`t.record_id`, sql`t.start_date`)}
    ) OR EXISTS (
      SELECT 1 FROM employment_business_objects b
      CROSS JOIN LATERAL (
        SELECT selected_staff_id, effective_date, planned_effective_date FROM employment_payload_versions
        WHERE tenant_id=b.tenant_id AND employee_id=b.employee_id AND business_id=b.id
        ORDER BY version_no DESC LIMIT 1
      ) p
      CROSS JOIN LATERAL (
        SELECT state FROM employment_state_events WHERE tenant_id=b.tenant_id AND employee_id=b.employee_id
          AND business_id=b.id ORDER BY event_no DESC LIMIT 1
      ) s
      WHERE b.tenant_id=${ctx.tenantId} AND b.employee_id=${business.employeeId} AND b.id<>${business.id}
        AND p.selected_staff_id=${cycle} AND s.state IN ${BLOCKING_STATES}
        AND (p.effective_date>${p}::date OR (p.effective_date=${p}::date
          AND (p.planned_effective_date, ${operationKey(ctx.tenantId, sql`b.id`)})
            > (${p}::date, ${operationKey(ctx.tenantId, sql`${business.id}::uuid`)})))
        AND NOT EXISTS (SELECT 1 FROM employment_records r
          WHERE r.tenant_id=b.tenant_id AND r.employee_id=b.employee_id AND r.id=b.id)
    ) AS blocked
  `),
  );
  return row?.blocked ?? true;
}

async function hasReplayCommand(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  cycle: string,
  targets: readonly string[],
) {
  if (!targets.length) return false;
  const [row] = rowsOf<{ blocked: boolean }>(
    await tx.execute(sql`
    SELECT EXISTS (
      SELECT 1 FROM employment_propagation_commands c
      JOIN employment_timeline source ON source.tenant_id=c.tenant_id AND source.employee_id=c.employee_id
        AND source.record_id=c.source_record_id AND source.staff_id=${cycle}
        AND (source.start_date,source.sort_order)=(c.source_point_date,c.source_point_order)
      JOIN employment_timeline target ON target.tenant_id=c.tenant_id AND target.employee_id=c.employee_id
        AND target.record_id=ANY(${`{${targets.join(',')}}`}::uuid[])
        AND (source.start_date,source.sort_order)<(target.start_date,target.sort_order)
      WHERE c.tenant_id=${ctx.tenantId} AND c.employee_id=${business.employeeId}
        AND c.source_business_id<>${business.id} AND c.trigger<>'late-execution'
        AND (c.until_date IS NULL OR (target.start_date,target.sort_order)<(c.until_date,c.until_order))
        AND c.seq > (SELECT min(o.seq) FROM employment_field_origins o
          WHERE o.tenant_id=c.tenant_id AND o.employee_id=c.employee_id AND o.business_id=target.record_id)
    ) AS blocked
  `),
  );
  return row?.blocked ?? true;
}

async function loadRebuildTargetOrigins(tx: Tx, ctx: EmploymentContext, employeeId: string, ids: string[]) {
  const table = employmentFieldOrigins;
  const policies = ['copy', 'inherit', 'none'];
  const origins = ids.length
    ? await tx
        .selectDistinctOn([table.businessId, table.fieldCode, table.originKind])
        .from(table)
        .where(and(eq(table.tenantId, ctx.tenantId), eq(table.employeeId, employeeId), inArray(table.businessId, ids)))
        .orderBy(table.businessId, table.fieldCode, table.originKind, sql`${table.seq} DESC`)
    : [];
  if (origins.some(({ originKind }) => !policies.includes(originKind))) return undefined;
  const grouped = new Map<string, typeof origins>();
  for (const row of origins) {
    const group = grouped.get(row.businessId);
    if (group) group.push(row);
    else grouped.set(row.businessId, [row]);
  }
  return grouped;
}

async function readFinalOrder(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  cycle: string,
  candidates: readonly TimelineRow[],
  a: string,
) {
  const position = await timelinePosition(tx, ctx, business.employeeId, a, business.id);
  const finalPredecessor = await findPredecessor(tx, ctx.tenantId, business.employeeId, a, position.order);
  if (!finalPredecessor || finalPredecessor.staffId !== cycle) return undefined;
  const split = candidates.findIndex(({ date, order }) => date > a || (date === a && order >= position.order));
  const sorted = [...candidates];
  sorted.splice(split < 0 ? sorted.length : split, 0, {
    id: business.id,
    kind: 'transfer',
    date: a,
    order: position.order,
  });
  const last = sorted.at(-1)!;
  const [nextCycle] = rowsOf<{ date: string }>(
    await tx.execute(sql`
    SELECT start_date::text AS date FROM employment_timeline
    WHERE tenant_id=${ctx.tenantId} AND employee_id=${business.employeeId} AND staff_id<>${cycle}
      AND (start_date,sort_order)>(${last.date}::date,${last.order})
    ORDER BY start_date,sort_order LIMIT 1
  `),
  );
  return { sorted, nextCycle };
}

export async function readRebuildInput(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  record: EmploymentRecord | null,
  p: string,
  a: string,
): Promise<RebuildInput | undefined> {
  const start = await originalPoint(tx, ctx, business, p);
  const originalPredecessor = await findPredecessor(tx, ctx.tenantId, business.employeeId, p, start.order);
  const cycle = record?.staffId ?? business.payload.selectedStaffId ?? originalPredecessor?.staffId;
  if (!originalPredecessor || !cycle || originalPredecessor.staffId !== cycle) return undefined;

  const candidates = await followingRecords(tx, ctx, business, cycle, p, start.order);
  if (candidates.some(({ kind }) => kind !== 'org_adjustment')) return undefined;
  if (candidates.length > LATE_WINDOW_LIMIT)
    throw new AppError('CONFLICT', '迟到重建目标超过上限', {
      activationFailure: {
        reason: REBUILD_REQUIRED,
        detail: { plannedEffectiveDate: p, executionDate: a, truncated: true },
      },
    });
  if (await hasUncoveredBusiness(tx, ctx, business, cycle, p)) return undefined;

  const ids = candidates.map(({ id }) => id);
  const grouped = await loadRebuildTargetOrigins(tx, ctx, business.employeeId, ids);
  if (!grouped) return undefined;
  if (await hasReplayCommand(tx, ctx, business, cycle, ids)) return undefined;

  const timeline = await readFinalOrder(tx, ctx, business, cycle, candidates, a);
  if (!timeline) return undefined;
  const { sorted, nextCycle } = timeline;
  const targets = new Map(
    (await listEmploymentRecordsByIds(tx, ctx.tenantId, ids, a)).map((target) => [target.id, target]),
  );
  const fieldsOf = (id: string) =>
    foldFieldOrigins(
      (grouped.get(id) ?? []).map((row) => ({
        ...row,
        originKind: row.originKind as FieldOriginKind,
      })),
    );
  const ownFields = await loadFieldOrigins(tx, ctx, business.id);
  const overlay = new Set(
    [...ownFields]
      .filter(([, state]) => state.override && effectiveOrigin(state).lastWriter === state.override)
      .map(([code]) => code),
  );
  const records = sorted.map<Plan[0][number]>(({ id, date }, index) => ({
    id,
    date,
    to: sorted[index + 1]?.date ?? nextCycle?.date ?? null,
    values: values(id === business.id ? (record ?? business.payload) : targets.get(id)!),
    fields: [...(id === business.id ? ownFields : fieldsOf(id))].flatMap(([fieldCode, state]) => {
      const { policy, policyRow, override, resolved } = state;
      const lastWriter = effectiveOrigin(state).lastWriter;
      if (override && lastWriter === override) return [];
      const originKind = policy === 'deferred' ? 'resolved' : policy;
      if (originKind !== 'copy' && originKind !== 'inherit' && originKind !== 'resolved') return [];
      return [
        {
          fieldCode,
          originKind,
          sourceRecordId: (originKind === 'resolved' ? resolved : policyRow)?.sourceRecordId ?? null,
        } as const,
      ];
    }),
  }));
  return {
    records,
    targets,
    cycle,
    pendingCycleEmployType: record
      ? undefined
      : (await loadEmploymentCycle(tx, ctx, business.employeeId, cycle)).employType,
    originalPredecessor,
    overlay,
    predecessor: { id: originalPredecessor.id, values: values(originalPredecessor) },
  };
}

async function readFact(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  fact: RebuildFact,
  cache: Map<string, boolean>,
) {
  const field = fact.fieldCode.slice('preset:'.length);
  const { skipped } = await availableForwardChanges(
    tx,
    ctx,
    [{ field, before: null, after: fact.value }],
    fact.date,
    cache,
  );
  if (skipped.length) return 'REFERENCE_UNAVAILABLE';
  if (fact.window && (await findReportingCycle(tx, ctx.tenantId, employeeId, fact.value, fact.window)))
    return 'REPORTING_CYCLE';
  return true;
}

async function plan(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  input: RebuildInput,
  record: EmploymentRecord | null,
) {
  const facts = new Map<string, RebuildFactResult>();
  const available = new Map<string, boolean>();
  async function stepsFor(records: Plan[0], predecessor: Plan[1]) {
    for (;;) {
      const result = planLateRebuild(records, predecessor, business.id, facts, input.pendingCycleEmployType);
      if ('steps' in result) return result.steps;
      for (const fact of result.missing) {
        const key = rebuildFactKey(fact);
        if (!facts.has(key)) facts.set(key, await readFact(tx, ctx, business.employeeId, fact, available));
      }
    }
  }
  if (record || !(await isEmployeeTransfer(tx, ctx, business.id)))
    return { steps: await stepsFor(input.records, input.predecessor) };

  const index = input.records.findIndex(({ id }) => id === business.id);
  const prefix = await stepsFor(input.records.slice(0, index + 1), input.predecessor);
  const landing = prefix[index]!;
  const previous = prefix[index - 1] ?? input.predecessor;
  // F-036 §6.3：这里取已规划的前驱值，后续复制才能看见本人调动适用性折叠后的职位。
  const projectedLanding = await projectRecordLanding(
    tx,
    ctx,
    business,
    {
      staffId: input.cycle,
      predecessor: { id: previous.id, staffId: input.cycle, ...snapshots(previous.values) },
    },
    rebuiltLanding(landing),
  );
  const following = await stepsFor(input.records.slice(index + 1), {
    id: landing.id,
    values: new Map(landing.values).set(POSITION_FIELD, projectedLanding.fields.positionId),
  });
  return { steps: [...prefix, ...following], projectedLanding };
}

function originRows(step: RebuildStep): FieldOriginDraft[] {
  return step.origins.map((origin) => ({ ...origin, sourceBusinessId: origin.sourceRecordId }));
}

function rebuiltLanding(step: RebuildStep) {
  return {
    ...snapshots(step.values),
    origins: originRows(step).filter(({ originKind }) => originKind !== 'resolved'),
  };
}

/** F-036 §6.4：只转换重建目标的拒绝。审批及落地其他权限错误仍沿用各自的语义。 */
function rejectRebuildTarget(code: 'LINKED_RECORD_OUT_OF_SCOPE' | 'REBUILD_FIELD_WRITE_DENIED'): never {
  throw new AppError('CONFLICT', '迟到重建目标不在操作权限内', {
    activationFailure: { reason: 'RULE_REJECTED', detail: { code, affected: 1 } },
  });
}

async function requireRebuildTarget(
  tx: Tx,
  ctx: EmploymentContext,
  actor: RebuildActor,
  target: EmploymentRecord,
  step: RebuildStep,
) {
  if (actor.kind === 'system') return;
  const scoped = { ...ctx, scope: actor.scope };
  const before = target.fields.departmentId;
  const after = snapshots(step.values).fields.departmentId;
  if (
    !(await employmentRecordVisibleTo(tx, scoped, target.employeeId, before, target.id)) ||
    (after !== before && !(await employmentRecordVisibleTo(tx, scoped, target.employeeId, after, target.id)))
  ) {
    rejectRebuildTarget('LINKED_RECORD_OUT_OF_SCOPE');
  }
  // 人员状态与任职周期派生的 employType 属于系统字段；其余写入按实际改写字段校验。
  const fields = step.changes.flatMap((code) => {
    if (code.startsWith('custom:')) return [code];
    if (code.startsWith('preset:') && code !== 'preset:employType') return [code.slice('preset:'.length)];
    return [];
  });
  const payload = Object.fromEntries(fields.map((field) => [field, null]));
  try {
    if (fields.length) await requireEmploymentWrite({ ...scoped, authorize: actor.authorize }, 'update', payload);
  } catch (error) {
    if (error instanceof AppError && error.code === 'FORBIDDEN') rejectRebuildTarget('REBUILD_FIELD_WRITE_DENIED');
    throw error;
  }
}

async function applyTarget(
  tx: Tx,
  ctx: EmploymentContext,
  source: LockedEmploymentBusiness,
  record: EmploymentRecord,
  step: RebuildStep,
) {
  const target = await lockEmploymentBusiness(tx, { ...ctx, expectedRevision: record.revision }, record.id);
  const next = snapshots(step.values);
  const origins = originRows(step);
  const before = values(record);
  if (step.changes.length) {
    target.payload = await appendForwardPayload(tx, ctx, target.payload, next, source.id, true, [], origins);
    await bumpEmploymentBusiness(tx, ctx, target);
    // 目标快照已递增员工版次，外层接下来还可能递增 L 的版次。
    source.employee.revision = target.employee.revision;
    await personnelHooks.sync(tx, ctx, source.employeeId, record.id, record.kind, record.effectiveDate);
  } else {
    await appendPayloadFieldOrigins(tx, ctx, target.payload, record.id, origins);
  }
  const diff = (fields: ReadonlyMap<string, unknown>) => ({
    departmentId: fields.get('preset:departmentId'),
    ...Object.fromEntries(
      step.changes
        .filter((code) => code.startsWith('preset:'))
        .map((code) => [code.slice('preset:'.length), fields.get(code)]),
    ),
    customFields: Object.fromEntries(
      step.changes
        .filter((code) => code.startsWith('custom:'))
        .map((code) => [code.slice('custom:'.length), fields.get(code)]),
    ),
  });
  await auditEmployment(
    tx,
    ctx,
    'employment.org-adjustment.rebased',
    'employment-record',
    record.id,
    diff(before),
    { ...diff(step.values), skipped: step.skipped },
    target.payload.id,
    { sourceBusinessId: source.id },
  );
}

export async function applyRebuildPlan(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  record: EmploymentRecord | null,
  input: RebuildInput,
  a: string,
  actor: RebuildActor,
) {
  const { steps, projectedLanding } = await plan(tx, ctx, business, input, record);
  const authorizedTargets = new Map<string, EmploymentRecord>();
  // 按写入前的当前任职校验全部目标，避免 L 先落地后扩大操作人可见范围。
  for (const step of steps) {
    if (step.id === business.id || (!step.origins.length && !step.skipped.length)) continue;
    const target = input.targets.get(step.id)!;
    await requireRebuildTarget(tx, ctx, actor, target, step);
    authorizedTargets.set(step.id, target);
  }
  for (const step of steps) {
    if (step.id !== business.id) {
      if (authorizedTargets.has(step.id)) await applyTarget(tx, ctx, business, authorizedTargets.get(step.id)!, step);
      continue;
    }
    if (record) {
      const next = snapshots(step.values);
      const origins = originRows(step);
      const end = input.records.find(({ id }) => id === step.id)!.to;
      if (step.changes.length)
        await validateNewEmploymentReferences(
          tx,
          ctx,
          next.fields,
          a,
          {
            employeeId: business.employeeId,
            window: end === a ? null : { from: a, to: end },
          },
          false,
          false,
        );
      if (step.changes.length)
        business.payload = await appendForwardPayload(tx, ctx, business.payload, next, business.id, true, [], origins);
      else await appendPayloadFieldOrigins(tx, ctx, business.payload, business.id, origins);
      if (step.changes.length) await personnelHooks.sync(tx, ctx, business.employeeId, business.id, 'transfer', a);
    } else {
      await materializeEmploymentRecord(tx, ctx, business, {
        forwardUpdate: false,
        ...(projectedLanding ? { projectedLanding } : { rebuilt: rebuiltLanding(step) }),
      });
    }

    const after = await loadEmploymentRecord(tx, ctx.tenantId, business.id, a);
    if (!after || after.staffId !== input.cycle) throw new AppError('CONFLICT', '重建的任职周期已变化');
    const custom = (await getCustomFieldsForInheritance(tx, ctx.tenantId))
      .filter(({ inherit }) => inherit)
      .map(({ id }) => id);
    const before = input.originalPredecessor;
    const commit = await beginPropagationCommand(
      tx,
      ctx,
      { ...business, businessId: business.id, effectiveDate: a },
      {
        kind: 'forward-update',
        trigger: 'late-execution',
        changes: matchingForwardChanges(before, after, before, custom).flatMap(({ field, ...change }) => {
          const code = forwardFieldCode(field);
          return input.overlay.has(code) ? [{ field: code, ...change }] : [];
        }),
        config: [...FORWARD_PRESET_FIELDS.map(forwardFieldCode), ...custom.map((id) => `custom:${id}`)],
      },
    );
    await commit(0);
  }
}
