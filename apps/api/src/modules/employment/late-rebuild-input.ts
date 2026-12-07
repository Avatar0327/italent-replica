import { and, employmentFieldOrigins, eq, inArray, sql, type Tx } from '@italent/db';
import {
  FIELD_ORIGIN_ANCHORS,
  FORM_DEPENDENCY_RESET,
  effectiveOrigin,
  foldFieldOrigins,
  planLateRebuild,
  rebuildDerivationKey,
  rebuildFactKey,
  type EmployType,
  type EmployeeStatusCode,
  type FieldOriginKind,
  type FieldOriginState,
  type OriginDerivationRule,
  type OriginRow,
  type RebuildDerivation,
  type RebuildDerivationResult,
  type RebuildCommand,
  type RebuildDerived,
  type RebuildFact,
  type RebuildFactResult,
  type RebuildPropagated,
  type RebuildStep,
} from '@italent/domain';
import { AppError } from '../../errors.js';
import { isEmployeeTransfer } from '../transfer/employee-position.js';
import { getCustomFieldsForInheritance } from './configuration.js';
import { auditEmployment, employmentRecordVisibleTo, requireEmploymentWrite } from './context.js';
import { loadReplayCommands, MANUAL_KINDS } from './late-rebuild-commands.js';
import type { RebuildActor } from './late-rebuild.js';
import {
  finalTimelineSql,
  liveOriginSql,
  loadDerivationAnchors,
  loadFieldOrigins,
  type FieldOriginDraft,
  type FinalOrder,
} from './field-origin-store.js';
import { resolveDerivation } from './field-derivations.js';
import { appendPayloadFieldOrigins } from './field-origin-write.js';
import { loadJobObject } from '../job/read-model.js';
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
import { LATE_WINDOW_LIMIT, REBUILD_REQUIRED, type LateWindow } from './late-transfer.js';
import { finalTimelineOrder, operationKey, plannedEffectiveDate, timelinePosition } from './timeline.js';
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
  /** 与插入一致的最终位置（L 与同日让位的记录）：作废判定、锚点与来源读取都按它判（§6.5.2）。 */
  readonly final: FinalOrder;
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

/** 人工覆盖、派生类来源、固定值（retain）与状态传播行都能重建；延迟 / 判定行仍须人工重建。 */
const REBUILDABLE_KINDS: ReadonlySet<string> = new Set([
  'copy',
  'inherit',
  'none',
  'employee-input',
  'hr-input',
  'system-input',
  'approval-edit',
  'hr-record',
  'forward-update',
  'retain',
  'status-propagate',
  ...FIELD_ORIGIN_ANCHORS,
]);

const DERIVATIONS = {
  'post-sequence': { field: 'preset:sequenceId', reference: 'preset:postId' },
  'position-sequence': { field: 'preset:sequenceId', reference: 'preset:positionId' },
  'department-manager': { field: 'preset:directManagerId', reference: 'preset:departmentId' },
  'position-manager': { field: 'preset:directManagerId', reference: 'preset:positionId' },
} as const;

/**
 * 目标各种类最新的有效来源行：按最终顺序做统一作废判定（`liveOriginSql`），作废行不参与折叠，
 * 字段回到仍有效的覆盖或最终前驱的值。`voided` 是有作废行的字段，重建从有效覆盖行重新取值。
 */
async function loadRebuildTargetOrigins(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  ids: string[],
  final: FinalOrder,
) {
  const table = employmentFieldOrigins;
  const live = liveOriginSql('"employment_field_origins"', final);
  const tenant = eq(table.tenantId, ctx.tenantId);
  const scoped = and(tenant, eq(table.employeeId, employeeId), inArray(table.businessId, ids));
  const origins = ids.length
    ? await tx
        .selectDistinctOn([table.businessId, table.fieldCode, table.originKind])
        .from(table)
        .where(and(scoped, live))
        .orderBy(table.businessId, table.fieldCode, table.originKind, sql`${table.seq} DESC`)
    : [];
  // 重置行（清掉一条覆盖，F-036 §6.5.2 第 2 步重放失效的传播结果时也用它）折叠后只是少了一条覆盖，可重建。
  const rebuildable = ({ originKind, reason }: (typeof origins)[number]) =>
    REBUILDABLE_KINDS.has(originKind) || (originKind === 'fallback' && reason === FORM_DEPENDENCY_RESET);
  if (!origins.every(rebuildable)) return undefined;
  const grouped = new Map<string, typeof origins>();
  for (const row of origins) {
    const group = grouped.get(row.businessId);
    if (group) group.push(row);
    else grouped.set(row.businessId, [row]);
  }
  const voided = ids.length
    ? await tx
        .selectDistinct({ id: table.businessId, fieldCode: table.fieldCode })
        .from(table)
        .where(and(scoped, sql`NOT ${live}`))
    : [];
  return { grouped, voided: new Set(voided.map(({ id, fieldCode }) => `${id}|${fieldCode}`)) };
}

/** §6.5.2 第 1 步：有作废行的字段，起点是作废判定后仍有效的覆盖行的值，不沿用被旧传播改写的载荷。 */
function keptValuesOf<Row extends OriginRow>(
  id: string,
  states: ReadonlyMap<string, FieldOriginState<Row>>,
  voided: ReadonlySet<string>,
) {
  return new Map(
    [...states].flatMap(([fieldCode, state]) => {
      const { lastWriter } = effectiveOrigin(state);
      return voided.has(`${id}|${fieldCode}`) && lastWriter && lastWriter === state.override
        ? [[fieldCode, lastWriter.value] as const]
        : [];
    }),
  );
}

/** §6.5.3：有效来源行是派生类的字段，规则和引用必须成对且对得上字段，否则无法判断依据，须人工重建。 */
function derivedFieldsOf<Row extends OriginRow & { derivationRule: string | null; referenceId: string | null }>(
  states: ReadonlyMap<string, FieldOriginState<Row>>,
): readonly RebuildDerived[] | undefined {
  const derived: RebuildDerived[] = [];
  for (const [fieldCode, state] of states) {
    const { override } = state;
    if (!override || effectiveOrigin(state).lastWriter !== override) continue;
    if (!(FIELD_ORIGIN_ANCHORS as readonly string[]).includes(override.originKind)) continue;
    const rule = override.derivationRule as OriginDerivationRule | null;
    if (!rule || !override.referenceId || DERIVATIONS[rule].field !== fieldCode) return undefined;
    derived.push({ fieldCode, rule, refField: DERIVATIONS[rule].reference, currentRef: override.referenceId });
  }
  return derived;
}

/** 当前有效的人工覆盖行（含 retain）的 seq：比命令新的人工值不被重放盖掉（§6.5.2 第 2 步）；传播结果行不算，底下的人工行算。 */
function pinnedOf<Row extends OriginRow>(
  states: ReadonlyMap<string, FieldOriginState<Row>>,
  propagated: ReadonlyMap<string, RebuildPropagated>,
) {
  return new Map([
    ...[...states].flatMap(([fieldCode, { override }]) =>
      override && override.originKind !== 'forward-update' && override.originKind !== 'status-propagate'
        ? [[fieldCode, override.seq] as const]
        : [],
    ),
    ...[...propagated].flatMap(([fieldCode, { base }]) => (base ? [[fieldCode, base.seq] as const] : [])),
  ]);
}

interface OriginLike extends OriginRow {
  readonly sourceBusinessId: string | null;
  readonly sourceVersionNo: number | null;
  readonly value: unknown;
}

/**
 * §6.5.2 第 2 步：当前有效来源行是 forward-update、且来源命令仍在重放集合里（来源、版本、字段都对得上）的字段，
 * 这条覆盖行是旧传播的结果而不是人工起点，重建要从底值重新匹配命令。底值是它之下仍有效的人工覆盖行，没有就复制前驱。
 * 对不上任何命令的 forward-update（如迟到落地自己登记的）仍按人工起点处理。
 */
function propagatedOf<Row extends OriginLike>(
  states: ReadonlyMap<string, FieldOriginState<Row>>,
  rows: readonly {
    readonly fieldCode: string;
    readonly originKind: string;
    readonly seq: bigint;
    readonly value: unknown;
  }[],
  commands: readonly RebuildCommand[],
) {
  const propagated = new Map<string, RebuildPropagated>();
  for (const [fieldCode, state] of states) {
    const row = state.override;
    if (!row || row.originKind !== 'forward-update' || effectiveOrigin(state).lastWriter !== row) continue;
    const { sourceBusinessId: sourceId, sourceVersionNo } = row;
    const explained = commands.some(
      (command) =>
        command.sourceId === sourceId &&
        command.sourceVersionNo === sourceVersionNo &&
        command.changes.some(({ field }) => field === fieldCode),
    );
    if (!explained) continue;
    const base = rows
      .filter((item) => item.fieldCode === fieldCode && MANUAL_KINDS.has(item.originKind) && item.seq < row.seq)
      .sort((a, b) => (a.seq < b.seq ? 1 : -1))[0];
    propagated.set(fieldCode, {
      seq: row.seq,
      sourceId,
      sourceVersionNo,
      value: row.value,
      ...(base ? { base: { kind: base.originKind as FieldOriginKind, value: base.value, seq: base.seq } } : {}),
    });
  }
  return propagated;
}

async function readFinalOrder(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  cycle: string,
  candidates: readonly TimelineRow[],
  a: string,
) {
  const final = await finalTimelineOrder(tx, ctx, business.employeeId, business.id, a);
  const [moved] = final;
  const finalPredecessor = await findPredecessor(tx, ctx.tenantId, business.employeeId, a, moved.order);
  if (!finalPredecessor || finalPredecessor.staffId !== cycle) return undefined;
  // 目标按最终位置排序：同日让出顺序号的记录取后移后的位置，与 L 的相对先后和插入后的时间轴一致。
  const at = new Map(final.map((point) => [point.id, point]));
  const sorted = [...candidates.map((row) => ({ ...row, ...at.get(row.id) })), { ...moved, kind: 'transfer' }].sort(
    (x, y) => x.date.localeCompare(y.date) || x.order - y.order,
  );
  const last = sorted.at(-1)!;
  const [nextCycle] = rowsOf<{ date: string }>(
    await tx.execute(sql`
    SELECT f.start_date::text AS date
    FROM ${finalTimelineSql(sql`${ctx.tenantId}::uuid`, sql`${business.employeeId}::uuid`, final)} AS f
    JOIN employment_timeline t ON t.tenant_id=${ctx.tenantId} AND t.employee_id=${business.employeeId}
      AND t.record_id=f.record_id AND t.staff_id<>${cycle}
    WHERE (f.start_date,f.sort_order)>(${last.date}::date,${last.order})
    ORDER BY f.start_date,f.sort_order LIMIT 1
  `),
  );
  return { sorted, final, nextCycle };
}

/** 继承 / 复制 / 延迟解析的字段进入折叠；人工覆盖与派生类有效来源行不参与（保持当前值或另算）。 */
function rebuildFieldsOf<Row extends OriginRow & { sourceRecordId: string | null }>(
  states: ReadonlyMap<string, FieldOriginState<Row>>,
  propagated: ReadonlyMap<string, RebuildPropagated>,
) {
  return [...states].flatMap(([fieldCode, state]) => {
    const { policy, policyRow, override, resolved } = state;
    const live = propagated.get(fieldCode);
    // 有人工底值的传播结果字段不复制前驱，起点就是底值（`kept`）。
    if (override && effectiveOrigin(state).lastWriter === override && (!live || live.base)) return [];
    const originKind = policy === 'deferred' ? 'resolved' : policy;
    if (originKind !== 'copy' && originKind !== 'inherit' && originKind !== 'resolved') return [];
    return [
      {
        fieldCode,
        originKind,
        sourceRecordId: (originKind === 'resolved' ? resolved : policyRow)?.sourceRecordId ?? null,
      } as const,
    ];
  });
}

type FoldedFields = Parameters<typeof derivedFieldsOf>[0];

/** L 自己人工覆盖且当前生效的字段：重建时在目标之上叠加。 */
function overlayOf(ownFields: FoldedFields) {
  return new Set(
    [...ownFields]
      .filter(([, state]) => state.override && effectiveOrigin(state).lastWriter === state.override)
      .map(([code]) => code),
  );
}

/** L 与各目标的派生字段按折叠后的引用重算（L 自己的派生字段如落地前被同步带入的序列，走与目标相同的锚点规则）。 */
function derivedMapsOf(ids: readonly string[], ownFields: FoldedFields, fieldsOf: (id: string) => FoldedFields) {
  const ownDerived = derivedFieldsOf(ownFields);
  if (!ownDerived) return undefined;
  const derivedOf = new Map<string, readonly RebuildDerived[]>();
  for (const id of ids) {
    const derived = derivedFieldsOf(fieldsOf(id));
    if (!derived) return undefined;
    derivedOf.set(id, derived);
  }
  return { ownDerived, derivedOf };
}

/** 需重建的回执：`activationFailure.reason = REBUILD_REQUIRED`，与迟到落地门禁的口径一致。 */
const rebuildRequired = (message: string, detail: Record<string, unknown>) =>
  new AppError('CONFLICT', message, {
    reason: REBUILD_REQUIRED,
    activationFailure: { reason: REBUILD_REQUIRED, detail },
  });

export async function readRebuildInput(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  record: EmploymentRecord | null,
  p: string,
  a: string,
  baseline: LateWindow,
): Promise<RebuildInput | undefined> {
  const start = await originalPoint(tx, ctx, business, p);
  const originalPredecessor = await findPredecessor(tx, ctx.tenantId, business.employeeId, p, start.order);
  const cycle = record?.staffId ?? business.payload.selectedStaffId ?? originalPredecessor?.staffId;
  if (!originalPredecessor || !cycle || originalPredecessor.staffId !== cycle) return undefined;

  const candidates = await followingRecords(tx, ctx, business, cycle, p, start.order);
  if (candidates.some(({ kind }) => kind !== 'org_adjustment')) return undefined;
  if (candidates.length > LATE_WINDOW_LIMIT)
    throw rebuildRequired('迟到重建目标超过上限', { plannedEffectiveDate: p, executionDate: a, truncated: true });
  if (await hasUncoveredBusiness(tx, ctx, business, cycle, p)) return undefined;

  const ids = candidates.map(({ id }) => id);
  const timeline = await readFinalOrder(tx, ctx, business, cycle, candidates, a);
  if (!timeline) return undefined;
  const { sorted, final, nextCycle } = timeline;
  const loaded = await loadRebuildTargetOrigins(tx, ctx, business.employeeId, ids, final);
  if (!loaded) return undefined;
  const { grouped, voided } = loaded;
  const inCycle = sorted.filter(({ id }) => id !== business.id);
  const replay = await loadReplayCommands(tx, ctx, business.employeeId, business.id, cycle, inCycle);
  // 来源在重建集合里、无法由最终前驱还原的命令（DEC-1125 A / B 类）：不自动重建。这里直接抛错而不是返回 undefined：
  // 返回 undefined 会交给旧窗口门禁，旧窗口为空时门禁放行，L 会照常落地（审查第 5 轮 P2-1）。改期之前抛出，零写入。
  if (!replay)
    throw rebuildRequired('迟到执行需重建，待 HR 处理', { plannedEffectiveDate: p, executionDate: a, ...baseline });
  const targets = new Map((await listEmploymentRecordsByIds(tx, ctx.tenantId, ids, a)).map((t) => [t.id, t]));
  const fieldsOf = (id: string) =>
    foldFieldOrigins((grouped.get(id) ?? []).map((row) => ({ ...row, originKind: row.originKind as FieldOriginKind })));
  const ownFields = await loadFieldOrigins(tx, ctx, business.id, undefined, final);
  const overlay = overlayOf(ownFields);
  const derivedMaps = derivedMapsOf(ids, ownFields, fieldsOf);
  if (!derivedMaps) return undefined;
  const { ownDerived, derivedOf } = derivedMaps;
  const records = sorted.map<Plan[0][number]>(({ id, date }, index) => {
    const own = id === business.id;
    const states = own ? ownFields : fieldsOf(id);
    const commands = replay.get(id);
    const propagated = own
      ? new Map<string, RebuildPropagated>()
      : propagatedOf(states, grouped.get(id) ?? [], commands?.forward ?? []);
    // 传播结果之下有人工底值的字段，起点取底值（§6.5.2 第 2 步），与作废行重取的起点同一路径。
    const base = new Map([...propagated].flatMap(([code, { base: row }]) => (row ? [[code, row.value] as const] : [])));
    return {
      id,
      date,
      to: sorted[index + 1]?.date ?? nextCycle?.date ?? null,
      values: values(own ? (record ?? business.payload) : targets.get(id)!),
      commands: commands?.forward,
      pinned: own ? undefined : pinnedOf(states, propagated),
      kept: own ? undefined : new Map([...keptValuesOf(id, states, voided), ...base]),
      propagated: own ? undefined : propagated,
      derived: own ? ownDerived : derivedOf.get(id),
      fields: rebuildFieldsOf(states, propagated),
      ...(own ? {} : { employeeStatus: targets.get(id)!.employeeStatus, statusCommands: commands?.status }),
    };
  });
  return {
    records,
    targets,
    cycle,
    pendingCycleEmployType: record
      ? undefined
      : (await loadEmploymentCycle(tx, ctx, business.employeeId, cycle)).employType,
    originalPredecessor,
    overlay,
    final,
    predecessor: {
      id: originalPredecessor.id,
      values: values(originalPredecessor),
      employeeStatus: originalPredecessor.employeeStatus,
    },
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

/**
 * 重建当刻 a 的配置读取。取不到有效版本（职位已停用 / 不存在）是“没有产出”，字段保持；
 * 读到有效版本而序列明确为空是“产出为空”，写空并记空值锚点（§6.5.3）。
 */
async function readConfig(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  { rule, referenceId }: RebuildDerivation,
  a: string,
): Promise<RebuildDerivationResult> {
  if (rule === 'position-sequence') {
    const position = await loadJobObject(tx, ctx.tenantId, 'positions', referenceId, a);
    if (!position) return null;
    return { value: typeof position.sequenceId === 'string' ? position.sequenceId : null };
  }
  const value = await resolveDerivation(tx, ctx.tenantId, employeeId, a, { rule, referenceId });
  return value === undefined ? null : { value };
}

/**
 * §6.5.3：先按 (字段, 规则, 引用) 定点取这条记录最近的锚点；没命中就读重建当刻 a 的配置。
 * §6.3：同一次重建里同一 (规则, 引用) 的配置只读一次（含没有产出），锚点按记录各查各的。
 */
async function readDerivation(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  derive: RebuildDerivation,
  a: string,
  configs: Map<string, RebuildDerivationResult>,
  final: FinalOrder,
): Promise<RebuildDerivationResult> {
  const { recordId, fieldCode, rule, referenceId } = derive;
  const [anchor] = await loadDerivationAnchors(tx, ctx, recordId, [{ fieldCode, rule, referenceId }], final);
  if (anchor) return { value: (anchor.value ?? null) as string | null };
  const key = JSON.stringify([rule, referenceId.toLowerCase()]);
  if (!configs.has(key)) configs.set(key, await readConfig(tx, ctx, employeeId, derive, a));
  return configs.get(key)!;
}

async function plan(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  input: RebuildInput,
  a: string,
  record: EmploymentRecord | null,
) {
  const facts = new Map<string, RebuildFactResult>();
  const derivations = new Map<string, RebuildDerivationResult>();
  const available = new Map<string, boolean>();
  const configs = new Map<string, RebuildDerivationResult>();
  async function stepsFor(records: Plan[0], predecessor: Plan[1]) {
    for (;;) {
      const result = planLateRebuild(
        records,
        predecessor,
        business.id,
        facts,
        input.pendingCycleEmployType,
        derivations,
      );
      if ('steps' in result) return result.steps;
      for (const fact of result.missing) {
        const key = rebuildFactKey(fact);
        if (!facts.has(key)) facts.set(key, await readFact(tx, ctx, business.employeeId, fact, available));
      }
      for (const derive of result.derive) {
        const key = rebuildDerivationKey(derive);
        if (!derivations.has(key))
          derivations.set(key, await readDerivation(tx, ctx, business.employeeId, derive, a, configs, input.final));
      }
    }
  }
  if (record || !(await isEmployeeTransfer(tx, ctx, business.id)))
    return { steps: await stepsFor(input.records, input.predecessor) };

  const index = input.records.findIndex(({ id }) => id === business.id);
  const own = input.records[index]!;
  const prefix = await stepsFor(input.records.slice(0, index), input.predecessor);
  const previous = prefix.at(-1) ?? input.predecessor;
  const base = (await stepsFor([{ ...own, derived: undefined }], previous))[0]!;
  const effective = {
    staffId: input.cycle,
    predecessor: { id: previous.id, staffId: input.cycle, ...snapshots(previous.values) },
  };
  // §6.3、§6.5.3：先折叠 L 的职位适用性，派生与后续复制都读取处置后的引用。
  let projectedLanding = await projectRecordLanding(tx, ctx, business, effective, rebuiltLanding(base));
  let landing = base;
  if (own.derived?.length) {
    const derived = (await stepsFor([{ ...own, values: values(projectedLanding), fields: [] }], previous))[0]!;
    if (derived.origins.length) {
      landing = { ...derived, origins: [...landing.origins, ...derived.origins] };
      projectedLanding = await projectRecordLanding(tx, ctx, business, effective, rebuiltLanding(landing));
    }
  }
  const following = await stepsFor(input.records.slice(index + 1), {
    id: landing.id,
    values: values(projectedLanding),
  });
  return { steps: [...prefix, landing, ...following], projectedLanding };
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
  // 人员状态与任职周期派生的 employType 属于系统字段；其余写入按实际写入的字段校验：值有变化的，
  // 以及登记了覆盖 / 重置行的字段（值与库中相同也算写入来源，§6.4）。复制类来源行只是改接前驱，不算。
  const written = step.origins.filter(({ originKind }) => !['copy', 'inherit', 'resolved'].includes(originKind));
  const fields = [...new Set([...step.changes, ...written.map(({ fieldCode }) => fieldCode)])].flatMap((code) => {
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
  const status =
    step.employeeStatus === undefined
      ? undefined
      : { employeeStatus: step.employeeStatus as EmployeeStatusCode, entryStatus: record.entryStatus };
  if (step.changes.length || status) {
    target.payload = await appendForwardPayload(tx, ctx, target.payload, next, source.id, true, [], origins, status);
    await bumpEmploymentBusiness(tx, ctx, target);
    // 目标快照已递增员工版次，外层接下来还可能递增 L 的版次。
    source.employee.revision = target.employee.revision;
    await personnelHooks.sync(tx, ctx, source.employeeId, record.id, record.kind, record.effectiveDate);
  } else {
    await appendPayloadFieldOrigins(tx, ctx, target.payload, record.id, origins);
  }
  const diff = (fields: ReadonlyMap<string, unknown>, employeeStatus?: number) => ({
    departmentId: fields.get('preset:departmentId'),
    ...(status ? { employeeStatus } : {}),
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
    diff(before, record.employeeStatus),
    { ...diff(step.values, step.employeeStatus), skipped: step.skipped },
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
  const { steps, projectedLanding } = await plan(tx, ctx, business, input, a, record);
  const authorizedTargets = new Map<string, EmploymentRecord>();
  // 按写入前的当前任职校验全部目标，避免 L 先落地后扩大操作人可见范围。只恢复人工值（仅有 changes）的目标同样要写快照，
  // 也同样先过操作人范围与字段写权检查（DEC-1016）。
  for (const step of steps) {
    if (step.id === business.id || (!step.changes.length && !step.origins.length && !step.skipped.length)) continue;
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
