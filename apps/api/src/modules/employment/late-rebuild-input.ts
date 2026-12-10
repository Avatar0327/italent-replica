import { and, employmentFieldOrigins, eq, inArray, sql, type Tx } from '@italent/db';
import {
  FIELD_ORIGIN_ANCHORS,
  FORM_DEPENDENCY_RESET,
  INFLIGHT_WITHDRAWAL,
  SAME_VALUE_CONFIRMATION,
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
import { auditEmployment } from './context.js';
import { loadReplayCommands, MANUAL_KINDS } from './late-rebuild-commands.js';
import {
  rebuildRequired,
  rebuildTargetVisible,
  requirePairsIntact,
  requireRebuildScope,
  type PairTarget,
} from './late-rebuild-guard.js';
import {
  attachLateCommands,
  loadLateView,
  inflightReplaysOf,
  linkedPropagationOrigins,
  loadWithdrawals,
  replayAuditsOf,
  replayedCommandsOf,
  viewBeforeOf,
  type ViewOrdinary,
  type ReplayedCommand,
  type LateView,
} from './late-view.js';
import type { RebuildActor } from './late-rebuild.js';
import {
  finalTimelineSql,
  liveOriginSql,
  loadDerivationAnchors,
  loadFieldOrigins,
  sameValue,
  type FieldOriginDraft,
  type FinalOrder,
} from './field-origin-store.js';
import { resolveDerivation } from './field-derivations.js';
import { appendPayloadFieldOrigins } from './field-origin-write.js';
import { loadJobObject } from '../job/read-model.js';
import { FORWARD_PRESET_FIELDS, matchingForwardChanges, type ForwardValues } from './forward-rules.js';
import { availableForwardChanges } from './forward-references.js';
import { appendForwardPayload, forwardFieldCode, loadForwardSource } from './forward-store.js';
import {
  auditCapacityWarning,
  hiddenLandedSkips,
  INFLIGHT_SCAN_LIMIT,
  hiddenInflightSkips,
  lateInflightPage,
  lateAuditMeta,
  lateForwardOf,
  LATE_VERSION_PLACEHOLDER,
  auditSkippedTarget,
  type SkippedTarget,
  hasLateInflightMatch,
  planLateInflight,
  remindWholeRecordSkip,
  wouldWarnCapacity,
  writeLateInflight,
  type CapacityProbe,
  type LateForward,
  type LateInflightSkip,
  type LateAuditContext,
  type LateInflight,
  type LateSkip,
  type WithdrawalLoader,
} from './late-forward.js';
import { TARGET_LIMIT } from './forward-update.js';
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
import { LATE_WINDOW_LIMIT, type LateWindow } from './late-transfer.js';
import { LATE_AFTER_TERMINATION } from './activation-store.js';
import type { TerminationRef } from './late-termination-disclosure.js';
import { finalTimelineOrder, operationKey, timelinePosition } from './timeline.js';
import type { CustomFields, EmploymentContext, EmploymentRecord, PresetFields } from './types.js';
import { loadEmploymentCycle, materializeEmploymentRecord, projectRecordLanding } from './write-service.js';

interface TimelineRow {
  readonly id: string;
  readonly date: string;
  readonly order: number;
  readonly kind: string;
  /** 操作序号（没有审批事件的记录按 0 排）：如期视图里同日记录的先后。 */
  readonly opKey: string;
}

type Plan = Parameters<typeof planLateRebuild>;
export interface RebuildInput {
  readonly records: Plan[0];
  /**
   * 没有已落地的前序记录、但有在途申请时的另一种规划起点：L 的同值确认按 DEC-975 重继承。是否采用由
   * `applyRebuildPlan` 按实际规划出的迟到命令与实际被接受的在途目标决定（F-640 第 2 轮 P2-3），不在读取阶段近似试算。
   */
  readonly reinheritRecords?: Plan[0];
  readonly predecessor: Plan[1];
  readonly targets: ReadonlyMap<string, EmploymentRecord>;
  readonly withdrawals: Awaited<ReturnType<typeof loadWithdrawals>>;
  readonly cycle: string;
  readonly pendingCycleEmployType?: EmployType;
  readonly overlay: ReadonlySet<string>;
  /** 与插入一致的最终位置（L 与同日让位的记录）：作废判定、锚点与来源读取都按它判（§6.5.2）。 */
  readonly final: FinalOrder;
  /** 值匹配候选：L 以外、不是组织调整的已生效记录（DEC-943 U2）；迟到命令只挂在它们上。 */
  readonly forwardIds: ReadonlySet<string>;
  /** 如期视图（§6.8）：已落地的迟到调动回到计划位置后，排在 L 之前 / 之后的各几笔。 */
  readonly view: LateView;
  /** 视图里的普通候选（含位置）：迟到命令的直接前驱可以是其中一条（§6.8）。 */
  readonly ordinary: readonly ViewOrdinary[];
  /** L 在如期视图里的“变动前”：原前驱叠上视图里排在原前驱之后、L 之前的迟到命令结果。 */
  readonly viewBefore: ForwardValues;
  /** 目标上当前仍由人工值占着的字段：被值匹配替换时审计列入 `overrodeManualIntent`。 */
  readonly manual: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * 操作人范围内的窗口候选超过上限：照常规划与授权，在全部授权之后才以需重建回执处理（DEC-1016）。
   * 超限只看操作人范围内的候选，范围外的已落地独立业务不计数（DEC-1165，F-640 第 3 轮 P2-1）。
   */
  readonly windowOverflow: boolean;
  /**
   * 操作人范围外的已落地独立业务（只留轻量行）：不是目标、不参与匹配与计数（DEC-1165）；它们在规划里只以只读的“真实前驱”
   * 出现（`hiddenPassThrough`），值匹配的提醒由 `hiddenLandedSkips` 分批重读后单算（F-640 第 4 轮 P2-1 / P2-2）。
   */
  readonly hiddenLanded: readonly TimelineRow[];
  /** 操作人范围内 / 外的在途草稿 ID：匹配与规划只读范围内的；范围外的只用于提醒。 */
  readonly inflightIds: readonly string[];
  readonly hiddenInflightIds: readonly string[];
}

function values({ fields, customFields }: ForwardValues) {
  return new Map([
    ...Object.entries(fields).map(([key, value]) => [`preset:${key}`, value] as const),
    ...Object.entries(customFields).map(([key, value]) => [`custom:${key}`, value] as const),
  ]);
}

const predecessorOf = (row: ForwardValues & Pick<RebuildInput['predecessor'], 'id' | 'employeeStatus'>) => ({
  id: row.id,
  values: values(row),
  employeeStatus: row.employeeStatus,
});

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

/** 窗口候选的一页：（生效日，顺序号）从 `from` 起，`strict` 为真时不含 `from` 本身（上一页的最后一行）。 */
async function followingPage(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  cycle: string,
  from: { readonly date: string; readonly order: number; readonly strict: boolean },
  limit: number,
) {
  return rowsOf<TimelineRow>(
    await tx.execute(sql`
    SELECT t.record_id AS id, t.start_date::text AS date, t.sort_order AS "order", r.kind,
      COALESCE(${operationKey(ctx.tenantId, sql`t.record_id`)}, 0)::text AS "opKey"
    FROM employment_timeline t JOIN employment_records r
      ON r.tenant_id=t.tenant_id AND r.employee_id=t.employee_id AND r.id=t.record_id
    WHERE t.tenant_id=${ctx.tenantId} AND t.employee_id=${business.employeeId} AND t.staff_id=${cycle}
      AND t.record_id<>${business.id}
      AND (t.start_date,t.sort_order) ${from.strict ? sql`>` : sql`>=`} (${from.date}::date,${from.order})
    ORDER BY t.start_date,t.sort_order LIMIT ${limit}
  `),
  );
}

/** 任职记录的部门（与 `recordsQuery` 同口径：有记录快照取快照，没有取记录行）：判可见性只要它，不必载入整条记录。 */
async function landedDepartments(tx: Tx, ctx: EmploymentContext, ids: readonly string[]) {
  if (!ids.length) return new Map<string, string | null>();
  const rows = rowsOf<{ id: string; departmentId: string | null }>(
    await tx.execute(sql`
    SELECT r.id,
      CASE WHEN cp.body IS NULL THEN r.department_id::text ELSE cp.body->>'department_id' END AS "departmentId"
    FROM employment_records r
    LEFT JOIN LATERAL (
      SELECT to_jsonb(p) AS body FROM employment_payload_versions p
      WHERE p.tenant_id=r.tenant_id AND p.employee_id=r.employee_id AND p.business_id=r.id AND p.is_record_snapshot
      ORDER BY p.version_no DESC LIMIT 1
    ) cp ON true
    WHERE r.tenant_id=${ctx.tenantId} AND r.id=ANY(${`{${ids.join(',')}}`}::uuid[])
  `),
  );
  return new Map(rows.map(({ id, departmentId }) => [id, departmentId]));
}

const REBUILDABLE_FALLBACKS: ReadonlySet<string> = new Set([FORM_DEPENDENCY_RESET, INFLIGHT_WITHDRAWAL]);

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
  // 重置行（清掉一条覆盖，F-036 §6.5.2 第 2 步重放失效的传播结果时也用它）折叠后只是少了一条覆盖，可重建；
  // 在途撤回的挂起行（§6.8）是永久判定，折叠后字段回到策略行，同样可重建（review r3 P2-4）。
  const rebuildable = ({ originKind, reason }: (typeof origins)[number]) =>
    REBUILDABLE_KINDS.has(originKind) || (originKind === 'fallback' && REBUILDABLE_FALLBACKS.has(reason ?? ''));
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
  /** L 自己且区间内有记录要重建：同值确认不是人工意图，字段在新位置重新继承（DEC-975），确认行仍留在台账里；
   区间为空的顺延仍按 S3 carry-only 沿用已物化值。 */
  own = false,
) {
  return [...states].flatMap(([fieldCode, state]) => {
    const { policy, policyRow, override, resolved } = state;
    const live = propagated.get(fieldCode);
    // 重继承：旧同值确认不再决定当前值，记重置行结束它的取值效力（历史保留），来源接口才不会把新值归给它。
    const reinherit = own && confirmedOnly(state);
    // 有人工底值的传播结果字段不复制前驱，起点就是底值（`kept`）。
    if (override && effectiveOrigin(state).lastWriter === override && (!live || live.base) && !reinherit) return [];
    const originKind = policy === 'deferred' ? 'resolved' : policy;
    if (originKind !== 'copy' && originKind !== 'inherit' && originKind !== 'resolved') return [];
    return [
      {
        fieldCode,
        originKind,
        sourceRecordId: (originKind === 'resolved' ? resolved : policyRow)?.sourceRecordId ?? null,
        ...(reinherit && override && effectiveOrigin(state).lastWriter === override ? { suspend: override.seq } : {}),
      } as const,
    ];
  });
}

type FoldedFields = Awaited<ReturnType<typeof loadFieldOrigins>>;

/** 当前覆盖只是 HR 的同值确认（DEC-974）：值没改，不构成要保留的人工意图。 */
const confirmedOnly = (state: { readonly override?: { readonly reason?: string | null } | null }) =>
  state.override?.reason === SAME_VALUE_CONFIRMATION;

/** L 自己人工覆盖且当前生效的字段：重建时在目标之上叠加。 */
function overlayOf(ownFields: FoldedFields) {
  return new Set(
    [...ownFields]
      .filter(
        ([, state]) => state.override && effectiveOrigin(state).lastWriter === state.override && !confirmedOnly(state),
      )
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

/**
 * §6.9：L 的最终位置在已生效的离职 / 退休之后。失败记录带着离职业务与所在部门（只供读者裁剪，DEC-1164），
 * 回执本身只含计划日与执行日；对外原因码按读者对该离职是否有权裁剪（late-termination-disclosure.ts）。
 */
const lateAfterTermination = (p: string, a: string, termination: TerminationRef) =>
  new AppError('CONFLICT', '迟到调动排在已生效的离职之后，待 HR 处理', {
    reason: LATE_AFTER_TERMINATION,
    activationFailure: {
      reason: LATE_AFTER_TERMINATION,
      detail: { plannedEffectiveDate: p, executionDate: a, ...termination },
    },
  });

type FieldStates = ReturnType<typeof foldFieldOrigins>;

/** 每条记录上“最近写手是人工覆盖”的字段：迟到命令值匹配时要列入 overrodeManualIntent（§6.10）。 */
const manualFieldsByRecord = (ids: readonly string[], fieldsOf: (id: string) => FieldStates) =>
  new Map(
    ids.map((id) => [
      id,
      new Set(
        [...fieldsOf(id)].flatMap(([code, state]) =>
          state.override &&
          MANUAL_KINDS.has(state.override.originKind) &&
          effectiveOrigin(state).lastWriter === state.override
            ? [code]
            : [],
        ),
      ),
    ]),
  );

/**
 * 重建要写的字段（写权校验用）：L 自己有效的人工覆盖字段里真正参与向后传播的那些。备注等排除在传播清单之外的字段、
 * 人员状态与任职周期派生的 employType 都不会写到目标上，不能拿来判字段写权（F-640 第 2 轮 P2-2）。
 */
async function rebuildWriteFields(tx: Tx, ctx: EmploymentContext, business: LockedEmploymentBusiness) {
  const propagated = new Set([
    ...FORWARD_PRESET_FIELDS.map(forwardFieldCode),
    ...(await inheritedCustomIds(tx, ctx)).map((id) => `custom:${id}`),
  ]);
  const codes = [...overlayOf(await loadFieldOrigins(tx, ctx, business.id))].filter((code) => propagated.has(code));
  return codes.flatMap((code) => {
    if (code.startsWith('custom:')) return [code];
    return code.startsWith('preset:') && code !== 'preset:employType' ? [code.slice('preset:'.length)] : [];
  });
}

/** 操作人范围内 / 外的窗口候选（已落地 + 在途），以及范围内已落地候选的当前记录。 */
interface ScopedCandidates {
  readonly landed: readonly TimelineRow[];
  readonly hidden: readonly TimelineRow[];
  readonly records: ReadonlyMap<string, EmploymentRecord>;
  readonly inflight: readonly { readonly id: string; readonly departmentId: string | null }[];
  readonly hiddenInflight: readonly string[];
  /** 范围内候选超过内部扫描上限，扫描在上限处停止（只数范围内的，范围外的候选不计）。 */
  readonly overflow: boolean;
}

const SCAN_PAGE = 2_000;

/**
 * 候选集的唯一出口（F-640 第 4 轮 P2-1）：窗口候选按页读取、逐页按操作人范围筛选，范围外的候选既不计数也不进匹配 / 规划，
 * 数量不设上限（只付读取成本），所以它们的有无、多少都不改变回执（DEC-1158 / DEC-1165 / DEC-1016）。范围内候选超过
 * 扫描上限（1 万）时在上限处停止，保留的集合只取决于范围内的候选。已落地的组织调整记录仍整单拒绝（随迟到重建整体重放，
 * 不是值匹配的目标），始终在范围内。系统（定时任务）不受操作人范围约束。
 */
async function scopeCandidates(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  cycle: string,
  [p, a, order]: readonly [string, string, number],
  actor: RebuildActor,
): Promise<ScopedCandidates> {
  const everyone = actor.kind === 'system';
  // 可见性只取决于（部门、创建人）；范围里没有“使用用户”维度时同一部门判一次即可。
  const perBusiness = !everyone && actor.scope?.terms?.some((term) => term.dimension === 'using_user');
  const seen = new Map<string, boolean>();
  const visible = async (id: string, departmentId: string | null) => {
    if (everyone) return true;
    const key = perBusiness ? id : String(departmentId);
    if (!seen.has(key)) {
      const departments = { before: departmentId, after: departmentId };
      const subject = { employeeId: business.employeeId, businessId: id };
      seen.set(key, await rebuildTargetVisible(tx, ctx, actor, subject, departments));
    }
    return seen.get(key)!;
  };
  const landed: TimelineRow[] = [];
  const hidden: TimelineRow[] = [];
  const records = new Map<string, EmploymentRecord>();
  for (let from = { date: p, order, strict: false }; landed.length <= INFLIGHT_SCAN_LIMIT;) {
    const page = await followingPage(tx, ctx, business, cycle, from, SCAN_PAGE);
    const departments = everyone
      ? new Map()
      : await landedDepartments(
          tx,
          ctx,
          page.map(({ id }) => id),
        );
    const shown: TimelineRow[] = [];
    for (const row of page) {
      const inScope = row.kind === 'org_adjustment' || (await visible(row.id, departments.get(row.id) ?? null));
      (inScope ? shown : hidden).push(row);
    }
    for (let offset = 0; offset < shown.length; offset += TARGET_LIMIT) {
      const ids = shown.slice(offset, offset + TARGET_LIMIT).map(({ id }) => id);
      for (const record of await listEmploymentRecordsByIds(tx, ctx.tenantId, ids, a)) records.set(record.id, record);
    }
    landed.push(...shown);
    const last = page.at(-1);
    if (!last || page.length < SCAN_PAGE) break;
    from = { date: last.date, order: last.order, strict: true };
  }
  const inflight: { id: string; departmentId: string | null }[] = [];
  const hiddenInflight: string[] = [];
  for (let after: string | null = null; inflight.length <= INFLIGHT_SCAN_LIMIT;) {
    const page = await lateInflightPage(tx, ctx, business, cycle, a, after, SCAN_PAGE);
    for (const draft of page) {
      if (await visible(draft.id, draft.departmentId)) inflight.push(draft);
      else hiddenInflight.push(draft.id);
    }
    if (page.length < SCAN_PAGE) break;
    after = page.at(-1)!.id;
  }
  const overflow = landed.length > INFLIGHT_SCAN_LIMIT || inflight.length > INFLIGHT_SCAN_LIMIT;
  // 超限时只保留范围内的前 limit + 1 条：页边界随范围外候选的位置而变，不能让多读到的范围内候选影响授权。
  return {
    landed: landed.slice(0, INFLIGHT_SCAN_LIMIT + 1),
    hidden,
    records,
    inflight: inflight.slice(0, INFLIGHT_SCAN_LIMIT + 1),
    hiddenInflight,
    overflow,
  };
}

/**
 * 候选多到物理保险和扫描上限都放不下时的保守授权（DEC-1016、F-640 ①）：覆盖整个范围内候选集——候选部门都要对操作人可见，
 * 并且要写的字段有写权，否则整单拒绝。这时没有规划结果可用，写后部门只能按写前部门近似、写入字段按 L 的覆盖字段近似；
 * 这是扫描上限（1 万）之外唯一的近似，正常的超限回执都在规划与授权之后（F-640 第 3 轮 P2-2）。
 */
async function authorizeScoped(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  scoped: ScopedCandidates,
  actor: RebuildActor,
) {
  if (actor.kind === 'system') return;
  const target = (id: string) => ({ employeeId: business.employeeId, businessId: id });
  const candidates = [
    ...scoped.landed.map(({ id }) => ({ id, departmentId: scoped.records.get(id)!.fields.departmentId ?? null })),
    ...scoped.inflight,
  ];
  const perBusiness = actor.scope?.terms?.some((term) => term.dimension === 'using_user');
  const seen = new Set<string>();
  for (const { id, departmentId } of candidates) {
    const key = perBusiness ? id : String(departmentId);
    if (seen.has(key)) continue;
    seen.add(key);
    await requireRebuildScope(tx, ctx, actor, target(id), { before: departmentId, after: departmentId }, []);
  }
  const first = candidates[0];
  if (!first) return;
  const departments = { before: first.departmentId, after: first.departmentId };
  await requireRebuildScope(tx, ctx, actor, target(first.id), departments, await rebuildWriteFields(tx, ctx, business));
}

/** 参与向后传播的自定义字段。 */
const inheritedCustomIds = async (tx: Tx, ctx: EmploymentContext) =>
  (await getCustomFieldsForInheritance(tx, ctx.tenantId)).filter(({ inherit }) => inherit).map(({ id }) => id);

/** F-641 第 7 轮 P2-10：失败明细只传样本与截断标记。 */
const replayRejected = (p: string, a: string, baseline: LateWindow) =>
  rebuildRequired('迟到执行需重建，待 HR 处理', {
    plannedEffectiveDate: p,
    executionDate: a,
    blockers: baseline.blockers,
    truncated: baseline.truncated,
  });

/**
 * 来源在重建集合里、无法由最终前驱还原的命令（DEC-1125 A / B 类）：不自动重建。这里直接抛错而不是返回 undefined：
 * 返回 undefined 会交给旧窗口门禁，旧窗口为空时门禁放行，L 会照常落地（审查第 5 轮 P2-1）。改期之前抛出，零写入。
 */
async function requireReplay(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  cycle: string,
  inCycle: Parameters<typeof loadReplayCommands>[5],
  [p, a, baseline]: readonly [string, string, LateWindow],
) {
  const replay = await loadReplayCommands(tx, ctx, business.employeeId, business.id, cycle, inCycle);
  if (!replay) throw replayRejected(p, a, baseline);
  return replay;
}

/** 离职 / 退休排在 L 之前：人已经离开，调动不能落在它之后，仍须人工处理。 */
async function rejectAfterTermination(
  tx: Tx,
  ctx: EmploymentContext,
  sorted: readonly { id: string; kind: string }[],
  landed: number,
  p: string,
  a: string,
) {
  const terminated = sorted.slice(0, landed).find(({ kind }) => kind === 'leave' || kind === 'retirement');
  if (!terminated) return;
  const [record] = rowsOf<{ departmentId: string | null }>(
    await tx.execute(sql`SELECT department_id AS "departmentId" FROM employment_records
      WHERE tenant_id=${ctx.tenantId} AND id=${terminated.id}`),
  );
  throw lateAfterTermination(p, a, {
    terminationId: terminated.id,
    terminationDepartmentId: record?.departmentId ?? null,
  });
}

/** 周期、原前驱与范围内候选；范围内候选读不下（扫描上限）时先授权再抛超限回执。 */
async function readScopedWindow(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  record: EmploymentRecord | null,
  [p, a]: readonly [string, string],
  actor: RebuildActor,
) {
  const start = await originalPoint(tx, ctx, business, p);
  const originalPredecessor = await findPredecessor(tx, ctx.tenantId, business.employeeId, p, start.order);
  const cycle = record?.staffId ?? business.payload.selectedStaffId ?? originalPredecessor?.staffId;
  if (!originalPredecessor || !cycle || originalPredecessor.staffId !== cycle) return undefined;
  const scoped = await scopeCandidates(tx, ctx, business, cycle, [p, a, start.order], actor);
  // 范围外的候选不计数、不进规划（DEC-1158 / DEC-1165）；范围内超 1000 的回执留到规划与授权之后（F-640 第 3 轮 P2-1/2）。
  if (scoped.overflow) {
    await authorizeScoped(tx, ctx, business, scoped, actor);
    throw rebuildRequired('迟到重建目标超过上限', { plannedEffectiveDate: p, executionDate: a, truncated: true });
  }
  return { cycle, originalPredecessor, scoped };
}

/**
 * 规划用的完整时间轴：连续的范围外独立业务合成一条只读行（值取其中最后一条：它才是后面那条记录的真实前驱；日期取第一条：
 * 前一条的“到”落在它上面）。合成行不是目标：不进 `forwardIds`、不授权、不写入（F-640 第 4 轮 P2-2）。
 */
async function withPassThrough(
  tx: Tx,
  ctx: EmploymentContext,
  sorted: readonly Omit<TimelineRow, 'opKey'>[],
  hidden: ReadonlySet<string>,
  a: string,
) {
  const rows: (Omit<TimelineRow, 'opKey'> & { readonly hidden: boolean })[] = [];
  for (const row of sorted) {
    const last = rows.at(-1);
    if (hidden.has(row.id) && last?.hidden) rows[rows.length - 1] = { ...last, id: row.id };
    else rows.push({ ...row, hidden: hidden.has(row.id) });
  }
  const lastIds = rows.filter((row) => row.hidden).map(({ id }) => id);
  const loaded = new Map<string, EmploymentRecord>();
  for (let offset = 0; offset < lastIds.length; offset += TARGET_LIMIT) {
    const ids = lastIds.slice(offset, offset + TARGET_LIMIT);
    for (const record of await listEmploymentRecordsByIds(tx, ctx.tenantId, ids, a)) loaded.set(record.id, record);
  }
  return rows.map(({ hidden: isHidden, ...row }) => ({
    ...row,
    passThrough: isHidden ? loaded.get(row.id) : undefined,
  }));
}

/**
 * 最终顺序按完整时间轴排：范围外的独立业务只读地占着位置，范围内记录的真实前驱才对（F-640 第 4 轮 P2-2）；
 * `sorted` 只含范围内的候选与 L（目标、回放、授权看它），`rows` 是规划用的完整行（含只读的合成行）。
 */
async function readPlanTimeline(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  cycle: string,
  scoped: ScopedCandidates,
  p: string,
  a: string,
) {
  const timeline = await readFinalOrder(tx, ctx, business, cycle, [...scoped.landed, ...scoped.hidden], a);
  if (!timeline) return undefined;
  const hidden = new Set(scoped.hidden.map(({ id }) => id));
  const sorted = timeline.sorted.filter(({ id }) => !hidden.has(id));
  // 离职阻断读取真实时间轴（DEC-1164），与可参与传播的候选范围分开。
  await rejectAfterTermination(
    tx,
    ctx,
    timeline.sorted,
    timeline.sorted.findIndex(({ id }) => id === business.id),
    p,
    a,
  );
  const rows = await withPassThrough(tx, ctx, timeline.sorted, hidden, a);
  const position = rows.findIndex(({ id }) => id === business.id);
  return { sorted, rows, position, final: timeline.final, nextCycle: timeline.nextCycle };
}

type TargetStates = ReturnType<typeof foldTargetOrigins>;

function foldTargetOrigins(grouped: PlanRecordsDeps['grouped'], id: string) {
  return foldFieldOrigins(
    (grouped.get(id) ?? []).map((row) => ({
      ...row,
      originKind: row.originKind as FieldOriginKind,
      derivationRule: row.derivationRule as OriginDerivationRule | null,
    })),
  );
}

interface PlanRecordsDeps {
  readonly rows: Awaited<ReturnType<typeof withPassThrough>>;
  readonly nextCycle: { readonly date: string } | undefined;
  readonly business: LockedEmploymentBusiness;
  readonly record: EmploymentRecord | null;
  readonly replay: Awaited<ReturnType<typeof requireReplay>>;
  readonly grouped: NonNullable<Awaited<ReturnType<typeof loadRebuildTargetOrigins>>>['grouped'];
  readonly voided: ReadonlySet<string>;
  readonly targets: ReadonlyMap<string, EmploymentRecord>;
  readonly fieldsOf: (id: string) => TargetStates;
  readonly ownFields: Awaited<ReturnType<typeof loadFieldOrigins>>;
  readonly ownDerived: readonly RebuildDerived[];
  readonly derivedOf: ReadonlyMap<string, readonly RebuildDerived[]>;
}

/** 规划输入：范围内的记录各自带命令与来源，范围外的独立业务是只读的合成行（F-640 第 4 轮 P2-2）。 */
function planRecords(deps: PlanRecordsDeps, reinherit: boolean) {
  const { rows, nextCycle, business, record, replay, grouped, voided, targets } = deps;
  const { fieldsOf, ownFields, ownDerived, derivedOf } = deps;
  return rows.map<Plan[0][number]>(({ id, date, kind, passThrough }, index) => {
    const to = rows[index + 1]?.date ?? nextCycle?.date ?? null;
    // 范围外的独立业务：只读地留在时间轴上，值与状态原样保留，不挂命令、不重新折叠（F-640 第 4 轮 P2-2）。
    if (passThrough)
      return { id, date, to, values: values(passThrough), fields: [], employeeStatus: passThrough.employeeStatus };
    const own = id === business.id;
    const states = own ? ownFields : fieldsOf(id);
    // 独立业务从保存的快照出发，只接收本次迟到值匹配（§6.3）：重放旧传播命令会撤掉它有效的来源（review r3 P2-2）。
    const independent = !own && kind !== 'org_adjustment';
    const commands = replay.get(id);
    const propagated =
      own || independent
        ? new Map<string, RebuildPropagated>()
        : propagatedOf(states, grouped.get(id) ?? [], commands?.forward ?? []);
    // 传播结果之下有人工底值的字段，起点取底值（§6.5.2 第 2 步），与作废行重取的起点同一路径。
    const base = new Map([...propagated].flatMap(([code, { base: row }]) => (row ? [[code, row.value] as const] : [])));
    return {
      id,
      date,
      to,
      values: values(own ? (record ?? business.payload) : targets.get(id)!),
      commands: independent ? undefined : commands?.forward,
      pinned: own ? undefined : pinnedOf(states, propagated),
      kept: own ? undefined : new Map([...keptValuesOf(id, states, voided), ...base]),
      propagated: own ? undefined : propagated,
      // 独立业务只按值匹配、不做派生解析（§6.5.3 口径表第 2 行）；派生解析只作用于 L 与组织调整。
      derived: own ? ownDerived : kind === 'org_adjustment' ? derivedOf.get(id) : undefined,
      // 独立业务不重新折叠（§6.3、§6.6）：只拿自己保存的快照做值匹配，字段不进起点复制（review r2 P2-2）。
      fields: own || kind === 'org_adjustment' ? rebuildFieldsOf(states, propagated, own && reinherit) : [],
      ...(own ? {} : { employeeStatus: targets.get(id)!.employeeStatus, statusCommands: commands?.status }),
    };
  });
}

/** §6.8：可见的已落地业务才参与如期视图和撤回。不能还原的迟到继续交 HR。 */
async function scopedLateView(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  {
    cycle,
    p,
    a,
    scoped,
    originalPredecessor,
    baseline,
  }: {
    cycle: string;
    p: string;
    a: string;
    scoped: ScopedCandidates;
    originalPredecessor: EmploymentRecord;
    baseline: LateWindow;
  },
) {
  const candidates = scoped.landed;
  const view = await loadLateView(
    tx,
    ctx,
    business,
    cycle,
    p,
    candidates.map(({ id }) => id),
    originalPredecessor,
  );
  if (view === 'unsupported') return undefined;
  if (view === 'unrecorded') throw replayRejected(p, a, baseline);
  const earlier = new Set(view.earlier.map(({ id }) => id));
  const forward = candidates
    .filter(({ id, kind }) => kind !== 'org_adjustment' && !earlier.has(id))
    .map(({ id }) => id);
  return {
    view,
    forwardIds: new Set(forward),
    withdrawals: await loadWithdrawals(tx, ctx, business.employeeId, forward, view.later),
    ordinary: candidates.map(({ id, date, opKey }) => ({ id, date, opKey: BigInt(opKey) })),
    viewBefore: viewBeforeOf(originalPredecessor, view.earlier),
  };
}

export async function readRebuildInput(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  record: EmploymentRecord | null,
  p: string,
  a: string,
  baseline: LateWindow,
  actor: RebuildActor,
): Promise<RebuildInput | undefined> {
  const window = await readScopedWindow(tx, ctx, business, record, [p, a], actor);
  if (!window) return undefined;
  const { cycle, originalPredecessor, scoped } = window;
  const candidates = scoped.landed;
  const ids = candidates.map(({ id }) => id);
  const view = await scopedLateView(tx, ctx, business, { cycle, p, a, scoped, originalPredecessor, baseline });
  if (!view) return undefined;
  const timeline = await readPlanTimeline(tx, ctx, business, cycle, scoped, p, a);
  if (!timeline) return undefined;
  const { sorted, rows, position, final, nextCycle } = timeline;
  const loaded = await loadRebuildTargetOrigins(tx, ctx, business.employeeId, ids, final);
  if (!loaded) return undefined;
  const { grouped, voided } = loaded;
  const replay = await requireReplay(
    tx,
    ctx,
    business,
    cycle,
    sorted.filter(({ id }) => id !== business.id),
    [p, a, baseline],
  );
  const targets = new Map(ids.map((id) => [id, scoped.records.get(id)!]));
  const fieldsOf = (id: string) => foldTargetOrigins(grouped, id);
  const ownFields = await loadFieldOrigins(tx, ctx, business.id, undefined, final);
  const overlay = overlayOf(ownFields);
  // DEC-975 重继承只看阶段② 是否真要重建：新位置之前有记录，或有真正被值匹配处理的在途申请；后者由 applyRebuildPlan
  // 在规划后决定，不近似试算（试算与实际落地投影会分歧，F-640 第 2 轮 P2-3）。
  const hasInflight = position <= 0 && scoped.inflight.length > 0;
  const derivedMaps = derivedMapsOf(ids, ownFields, fieldsOf);
  if (!derivedMaps) return undefined;
  const { ownDerived, derivedOf } = derivedMaps;
  const recordsOf = (reinherit: boolean) =>
    planRecords(
      {
        rows,
        nextCycle,
        business,
        record,
        replay,
        grouped,
        voided,
        targets,
        fieldsOf,
        ownFields,
        ownDerived,
        derivedOf,
      },
      reinherit,
    );
  return {
    records: recordsOf(position > 0),
    ...(hasInflight ? { reinheritRecords: recordsOf(true) } : {}),
    targets,
    ...view,
    cycle,
    pendingCycleEmployType: record
      ? undefined
      : (await loadEmploymentCycle(tx, ctx, business.employeeId, cycle)).employType,
    overlay,
    final,
    manual: manualFieldsByRecord(ids, fieldsOf),
    predecessor: predecessorOf(originalPredecessor),
    windowOverflow: candidates.length > LATE_WINDOW_LIMIT,
    hiddenLanded: scoped.hidden,
    inflightIds: scoped.inflight.map(({ id }) => id),
    hiddenInflightIds: scoped.hiddenInflight,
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

interface PlanCaches {
  readonly facts: Map<string, RebuildFactResult>;
  readonly derivations: Map<string, RebuildDerivationResult>;
  readonly available: Map<string, boolean>;
  readonly configs: Map<string, RebuildDerivationResult>;
}

const planCaches = (): PlanCaches => ({
  facts: new Map(),
  derivations: new Map(),
  available: new Map(),
  configs: new Map(),
});

async function plan(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  input: RebuildInput,
  records: RebuildInput['records'],
  a: string,
  { facts, derivations, available, configs }: PlanCaches,
  record: EmploymentRecord | null,
) {
  async function stepsFor(rows: Plan[0], predecessor: Plan[1]) {
    for (;;) {
      const result = planLateRebuild(rows, predecessor, business.id, facts, input.pendingCycleEmployType, derivations);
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
    return { steps: await stepsFor(records, input.predecessor), projectedLanding: undefined };

  // F-029：本人调动的 L 先按实际插入点折叠落地值，其后各条再以折叠后的值为前驱规划（§6.3、§6.5.3）。
  const index = records.findIndex(({ id }) => id === business.id);
  const own = records[index]!;
  const prefix = await stepsFor(records.slice(0, index), input.predecessor);
  const previous = prefix.at(-1) ?? input.predecessor;
  const base = (await stepsFor([{ ...own, derived: undefined }], previous))[0]!;
  const effective = {
    staffId: input.cycle,
    predecessor: { id: previous.id, staffId: input.cycle, ...snapshots(previous.values) },
  };
  // 先折叠 L 的职位适用性，派生与后续复制都读取处置后的引用。
  let projectedLanding = await projectRecordLanding(tx, ctx, business, effective, rebuiltLanding(base));
  let landing = base;
  if (own.derived?.length) {
    const derived = (await stepsFor([{ ...own, values: values(projectedLanding), fields: [] }], previous))[0]!;
    if (derived.origins.length) {
      landing = { ...derived, origins: [...landing.origins, ...derived.origins] };
      projectedLanding = await projectRecordLanding(tx, ctx, business, effective, rebuiltLanding(landing));
    }
  }
  const following = await stepsFor(records.slice(index + 1), { id: landing.id, values: values(projectedLanding) });
  return { steps: [...prefix, landing, ...following], projectedLanding };
}

/** 迟到命令命中的字段登记在来源行里时，版本号先用占位，L 落地后换成它当时的最新载荷版本（§4.4.2 #6）。 */
interface LateWrite {
  version?: number;
  readonly audit: LateAuditContext;
  /** §6.8：重放的后落地迟到命令（Q）按来源业务 ID 分的审计口径；它们写下的来源行沿用原来源与真实版本。 */
  readonly replayed: ReadonlyMap<string, LateAuditContext>;
  readonly warnings: ReadonlyMap<string, CapacityProbe>;
  readonly withdrawals: RebuildInput['withdrawals'];
}
type AppliedStep = RebuildStep & { readonly late?: LateWrite; readonly manual?: ReadonlySet<string> };

const isLateOrigin = (origin: RebuildStep['origins'][number], sourceId: string) =>
  origin.originKind === 'forward-update' &&
  origin.sourceRecordId === sourceId &&
  origin.sourceVersionNo === LATE_VERSION_PLACEHOLDER;

/** §6.8：重放的后落地迟到命令写下的 forward-update（来源是视图里排在 L 之后的迟到调动）。 */
const replayedOrigin = (origin: RebuildStep['origins'][number], step: AppliedStep) =>
  origin.originKind === 'forward-update' && !!origin.sourceRecordId && !!step.late?.replayed.has(origin.sourceRecordId);

function originRows(step: AppliedStep): FieldOriginDraft[] {
  const convert = (origin: RebuildStep['origins'][number]): FieldOriginDraft => ({
    ...origin,
    sourceBusinessId: origin.sourceRecordId,
    ...(origin.sourceVersionNo === LATE_VERSION_PLACEHOLDER ? { sourceVersionNo: step.late?.version } : {}),
  });
  return step.origins.flatMap((origin) => {
    const { fieldCode, originKind, refSeq } = origin;
    const withdrawn = step.late?.withdrawals.get(step.id)?.get(fieldCode);
    if (originKind === 'fallback' && withdrawn && refSeq === withdrawn.live.seq)
      return [withdrawn.previous ?? { ...convert(origin), reason: INFLIGHT_WITHDRAWAL }];
    const hits = originKind === 'forward-update' ? step.propagation?.get(fieldCode) : undefined;
    if (!hits) return [convert(origin)];
    return linkedPropagationOrigins(
      fieldCode,
      hits.map(({ sourceVersionNo, ...hit }) => [
        convert({
          ...hit,
          fieldCode,
          originKind,
          sourceVersionNo: sourceVersionNo ?? undefined,
        }),
      ]),
      withdrawn?.boundarySeq,
    );
  });
}

function rebuiltLanding(step: RebuildStep) {
  return {
    ...snapshots(step.values),
    origins: originRows(step).filter(({ originKind }) => originKind !== 'resolved'),
  };
}

async function requireRebuildTarget(
  tx: Tx,
  ctx: EmploymentContext,
  actor: RebuildActor,
  target: EmploymentRecord,
  step: RebuildStep,
) {
  if (actor.kind === 'system') return;
  const before = target.fields.departmentId;
  const after = snapshots(step.values).fields.departmentId;
  // 人员状态与任职周期派生的 employType 属于系统字段；其余写入按实际写入的字段校验：值有变化的，
  // 以及登记了覆盖 / 重置行的字段（值与库中相同也算写入来源，§6.4）。复制类来源行只是改接前驱，不算。
  const written = step.origins.filter(({ originKind }) => !['copy', 'inherit', 'resolved'].includes(originKind));
  const fields = [...new Set([...step.changes, ...written.map(({ fieldCode }) => fieldCode)])].flatMap((code) => {
    if (code.startsWith('custom:')) return [code];
    if (code.startsWith('preset:') && code !== 'preset:employType') return [code.slice('preset:'.length)];
    return [];
  });
  await requireRebuildScope(
    tx,
    ctx,
    actor,
    { employeeId: target.employeeId, businessId: target.id },
    { before, after },
    fields,
  );
}

/** 重建审计的前后值：部门恒记，其余只列有变化的预置 / 自定义字段。 */
const rebuildDiff = (fields: ReadonlyMap<string, unknown>, codes: readonly string[], extra: object) => ({
  departmentId: fields.get('preset:departmentId'),
  ...extra,
  ...Object.fromEntries(
    codes.filter((code) => code.startsWith('preset:')).map((code) => [code.slice('preset:'.length), fields.get(code)]),
  ),
  customFields: Object.fromEntries(
    codes.filter((code) => code.startsWith('custom:')).map((code) => [code.slice('custom:'.length), fields.get(code)]),
  ),
});

/** 每个来源一条 forward-update 审计：L 的字段全记；重放的后落地迟到命令只记值有变化的字段（§6.8）。 */
async function auditLateGroups(
  tx: Tx,
  ctx: EmploymentContext,
  source: LockedEmploymentBusiness,
  record: EmploymentRecord,
  payloadVersionId: string,
  step: AppliedStep,
  before: ReadonlyMap<string, unknown>,
  lateFields: RebuildStep['origins'],
  replayedFields: RebuildStep['origins'],
) {
  const late = step.late!;
  const groups = new Map<string, { audit: LateAuditContext; version: number | undefined; codes: string[] }>();
  for (const { fieldCode } of lateFields)
    groups.set(source.id, {
      audit: late.audit,
      version: late.version,
      codes: [...(groups.get(source.id)?.codes ?? []), fieldCode],
    });
  for (const { fieldCode, sourceRecordId, sourceVersionNo } of replayedFields) {
    if (sameValue(before.get(fieldCode), step.values.get(fieldCode))) continue;
    const group = groups.get(sourceRecordId!);
    groups.set(sourceRecordId!, {
      audit: late.replayed.get(sourceRecordId!)!,
      version: sourceVersionNo ?? undefined,
      codes: [...(group?.codes ?? []), fieldCode],
    });
  }
  for (const { audit, version, codes } of groups.values()) {
    const fields = codes.map((code) => code.replace(/^preset:/, ''));
    await auditEmployment(
      tx,
      ctx,
      'employment.forward-update',
      'employment-record',
      record.id,
      Object.fromEntries(fields.map((field, index) => [field, before.get(codes[index]!)])),
      Object.fromEntries(fields.map((field, index) => [field, step.values.get(codes[index]!)])),
      payloadVersionId,
      {
        sourceVersionNo: version,
        ...lateAuditMeta(
          audit,
          fields,
          fields.filter((_, index) => step.manual?.has(codes[index]!)),
        ),
      },
    );
  }
}

async function applyTarget(
  tx: Tx,
  ctx: EmploymentContext,
  source: LockedEmploymentBusiness,
  record: EmploymentRecord,
  step: AppliedStep,
) {
  const target = await lockEmploymentBusiness(tx, { ...ctx, expectedRevision: record.revision }, record.id);
  const next = snapshots(step.values);
  const origins = originRows(step);
  const before: ReadonlyMap<string, unknown> = values(record);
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
  // 迟到命令值匹配替换的字段单记一条 forward-update（DEC-269）；其余（复制、重放旧命令）仍是重算。
  const lateFields = step.origins.filter((origin) => isLateOrigin(origin, source.id));
  const replayedFields = step.origins.filter((origin) => replayedOrigin(origin, step));
  const lateCodes = new Set([...lateFields, ...replayedFields].map(({ fieldCode }) => fieldCode));
  const rebased = step.changes.filter((code) => !lateCodes.has(code));
  const diff = (fields: ReadonlyMap<string, unknown>, codes: readonly string[], employeeStatus?: number) =>
    rebuildDiff(fields, codes, status ? { employeeStatus } : {});
  // 组织调整只在这一轮真改了值（或状态 / 被拒字段）时记重建审计：第二次重建把同样的值再算一遍，不重复记（AC-ORG-38）。
  const changed = rebased.length > 0 || status !== undefined || step.skipped.length > 0;
  if (changed)
    await auditEmployment(
      tx,
      ctx,
      'employment.org-adjustment.rebased',
      'employment-record',
      record.id,
      diff(before, rebased, record.employeeStatus),
      { ...diff(step.values, rebased, step.employeeStatus), skipped: step.skipped },
      target.payload.id,
      { sourceBusinessId: source.id },
    );
  const { late } = step;
  if (!(lateFields.length + replayedFields.length) || !late) return;
  await auditLateGroups(tx, ctx, source, record, target.payload.id, step, before, lateFields, replayedFields);
  const probe = late.warnings.get(record.id);
  if (probe)
    await auditCapacityWarning(tx, ctx, { ...probe, payloadVersionId: target.payload.id, sourceBusinessId: source.id });
}

/**
 * 按写入前的当前任职校验全部目标，避免 L 先落地后扩大操作人可见范围。只恢复人工值（仅有 changes）的目标同样要写快照，
 * 也同样先过操作人范围与字段写权检查（DEC-1016）。
 */
async function authorizeTargets(
  tx: Tx,
  ctx: EmploymentContext,
  actor: RebuildActor,
  businessId: string,
  input: RebuildInput,
  steps: readonly AppliedStep[],
) {
  const authorized = new Map<string, EmploymentRecord>();
  for (const step of steps) {
    if (step.id === businessId || (!step.changes.length && !step.origins.length && !step.skipped.length)) continue;
    const target = input.targets.get(step.id)!;
    await requireRebuildTarget(tx, ctx, actor, target, step);
    authorized.set(step.id, target);
  }
  return authorized;
}

/** 识别 L 命中、Q 重放和纯撤回；三个出口走同一目标范围与成对校验。 */
function lateTargetFields(step: RebuildStep, input: RebuildInput, businessId: string) {
  if (!input.forwardIds.has(step.id)) return [];
  const withdrawn = input.withdrawals.get(step.id);
  return step.origins.flatMap((origin) => {
    const { fieldCode, originKind, sourceRecordId, refSeq } = origin;
    if (
      isLateOrigin(origin, businessId) ||
      (originKind === 'forward-update' && input.view.later.some(({ id }) => id === sourceRecordId)) ||
      (originKind === 'fallback' && withdrawn?.get(fieldCode)?.live.seq === refSeq && refSeq !== undefined)
    )
      return [fieldCode];
    return [];
  });
}

/** 已生效独立业务里被迟到命令替换了字段的目标：部门 / 职位成对判定的输入（DEC-1146）。 */
function landedPairTargets(businessId: string, input: RebuildInput, steps: readonly AppliedStep[]): PairTarget[] {
  return steps.flatMap((step) => {
    const replaced = lateTargetFields(step, input, businessId);
    if (!replaced.length) return [];
    const target = input.targets.get(step.id)!;
    const after = snapshots(step.values).fields;
    return [
      {
        businessId: step.id,
        effectiveDate: target.effectiveDate,
        beforeDepartmentId: target.fields.departmentId,
        afterDepartmentId: after.departmentId,
        positionId: after.positionId,
        replaced: new Set(replaced),
      },
    ];
  });
}

/** 部门 / 职位成对（DEC-1146）：放在全部目标授权之后，范围外与无写权的候选先被拒绝，不影响回执（DEC-1016）。 */
const requireLatePairs = (
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  input: RebuildInput,
  steps: readonly AppliedStep[],
  inflight: readonly LateInflight[],
  audit: LateAuditContext,
) =>
  requirePairsIntact(
    tx,
    ctx,
    business.employeeId,
    [...landedPairTargets(business.id, input, steps), ...inflightPairTargets(inflight)],
    { plannedEffectiveDate: audit.plannedEffectiveDate, executionDate: audit.actualEffectiveDate },
  );

/** 在途申请里被迟到命令替换了字段的目标：同一判定的输入（DEC-1146）。 */
const inflightPairTargets = (targets: readonly LateInflight[]): PairTarget[] =>
  targets.map(({ payload, next, accepted }) => ({
    businessId: payload.businessId,
    effectiveDate: payload.effectiveDate,
    beforeDepartmentId: payload.fields.departmentId,
    afterDepartmentId: next.fields.departmentId,
    positionId: next.fields.positionId,
    replaced: new Set(accepted.map(({ field }) => forwardFieldCode(field))),
  }));

/** 超编只记警告、不拦截（DEC-269）：写入前按替换后的值判定，写入后各记一条。已生效目标填入 warnings，返回在途申请的。 */
async function capacityProbes(
  tx: Tx,
  ctx: EmploymentContext,
  businessId: string,
  input: RebuildInput,
  steps: readonly AppliedStep[],
  inflight: readonly LateInflight[],
  warnings: Map<string, CapacityProbe>,
) {
  for (const step of steps) {
    if (!step.origins.some((origin) => isLateOrigin(origin, businessId) || replayedOrigin(origin, step))) continue;
    const target = input.targets.get(step.id)!;
    const probe = {
      businessId: target.id,
      employeeId: target.employeeId,
      kind: target.kind,
      effectiveDate: target.effectiveDate,
      before: target.fields,
      after: snapshots(step.values).fields,
    };
    if (await wouldWarnCapacity(tx, ctx, probe)) warnings.set(target.id, probe);
  }
  const inflightWarnings = new Map<string, CapacityProbe>();
  for (const { payload, next } of inflight) {
    const probe = {
      businessId: payload.businessId,
      employeeId: payload.employeeId,
      kind: payload.kind,
      effectiveDate: payload.effectiveDate,
      before: payload.fields,
      after: next.fields,
    };
    if (await wouldWarnCapacity(tx, ctx, probe)) inflightWarnings.set(payload.businessId, probe);
  }
  return inflightWarnings;
}

interface StageDeps {
  readonly tx: Tx;
  readonly ctx: EmploymentContext;
  readonly business: LockedEmploymentBusiness;
  readonly input: RebuildInput;
  readonly a: string;
  readonly run: (records: RebuildInput['records']) => ReturnType<typeof plan>;
  readonly custom: Awaited<ReturnType<typeof inheritedCustomIds>>;
  readonly actor: RebuildActor;
}

/** 选出实际采用的规划阶段：重继承与否取决于实际被值匹配处理的在途目标（F-640 第 2 轮 P2-3）。 */
async function chooseStage({ tx, ctx, business, input, a, run, custom, actor }: StageDeps) {
  // 参与字段按落地折叠后的有效来源取（§6.6）：职位等覆盖因适用性回落后不再是有效来源，不能继续驱动传播；
  // 目标规划与传播台账共用这一份集合，避免回落的旧覆盖让范围外草稿的命中与否泄露出来（DEC-1016）。
  // 值匹配向后更新（§6.6）：L 的最终值先由不带迟到命令的一遍规划得出，命令再挂到独立业务记录上重新规划。
  const stage = async (records: RebuildInput['records']) => {
    const { steps, projectedLanding } = await run(withWithdrawals(records, input.withdrawals, input.forwardIds));
    const participating = new Set([...input.overlay].filter((code) => !projectedLanding?.inactive?.has(code)));
    const late = lateForwardOf(
      input.viewBefore,
      projectedLanding ?? snapshots(steps.find(({ id }) => id === business.id)!.values),
      participating,
      custom,
      business.id,
    );
    const replayed = replayedCommandsOf(input.view, input.viewBefore, late.command, input.ordinary);
    const landed = await planLandedStage(
      { tx, ctx, business, input, run, actor },
      { records, first: steps, firstLanding: projectedLanding, late },
      replayed,
    );
    return {
      first: steps,
      participating,
      late,
      landed,
      replays: inflightReplaysOf(input.view, replayed, landed.planned),
    };
  };
  // DEC-975：只在确有可见在途目标接受迟到命令时采用重继承。
  if (input.reinheritRecords) {
    const trial = await stage(input.reinheritRecords);
    if (
      await hasLateInflightMatch(
        tx,
        ctx,
        business,
        input.cycle,
        a,
        trial.late,
        actor,
        input.inflightIds,
        trial.replays,
        inflightWithdrawals(tx, ctx, business, input.view),
      )
    )
      return trial;
  }
  return stage(input.records);
}

/** 只有参与规划的独立业务能撤回旧传播；范围复核剔除的业务保持原快照与来源。 */
function withWithdrawals(records: Plan[0], withdrawals: RebuildInput['withdrawals'], ids: ReadonlySet<string>) {
  return records.map((record) => {
    const fields = ids.has(record.id) ? withdrawals.get(record.id) : undefined;
    if (!fields?.size) return record;
    return {
      ...record,
      kept: new Map([...(record.kept ?? []), ...[...fields].map(([code, { value }]) => [code, value] as const)]),
      propagated: new Map([
        ...(record.propagated ?? []),
        ...[...fields].map(([code, { live }]) => [code, live] as const),
      ]),
    };
  });
}

const inflightWithdrawals = (
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  view: LateView,
): WithdrawalLoader | undefined =>
  view.later.length ? (ids) => loadWithdrawals(tx, ctx, business.employeeId, ids, view.later) : undefined;

async function planLandedStage(
  { tx, ctx, business, input, run, actor }: Pick<StageDeps, 'tx' | 'ctx' | 'business' | 'input' | 'run' | 'actor'>,
  chosen: {
    records: Plan[0];
    first: Awaited<ReturnType<typeof plan>>['steps'];
    firstLanding: Awaited<ReturnType<typeof plan>>['projectedLanding'];
    late: LateForward;
  },
  replayed: readonly ReplayedCommand[],
) {
  if (!chosen.late.command && !replayed.length && !input.withdrawals.size)
    return { planned: chosen.first, projectedLanding: chosen.firstLanding, forwardIds: input.forwardIds, hidden: [] };
  const { second, forwardIds, hidden } = await planLandedTargets(tx, ctx, business, input, actor, (ids) =>
    run(
      attachLateCommands(withWithdrawals(chosen.records, input.withdrawals, ids), chosen.late.command, replayed, ids),
    ),
  );
  return { planned: second.steps, projectedLanding: second.projectedLanding, forwardIds, hidden };
}

/**
 * 迟到命令作用在已落地的独立业务上的规划（DEC-1165）：先按全部候选规划一遍，操作人范围外的独立业务不是目标——
 * 把它们从命令的作用集合里去掉后重新规划，目标不改写，留给有权者“需补处理”提醒。
 * 范围外的组织调整记录不在此列：它随迟到重建整体重放，仍按目标授权整单拒绝。系统（定时任务）不受操作人范围约束。
 */
async function planLandedTargets(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  input: RebuildInput,
  actor: RebuildActor,
  planWith: (forwardIds: ReadonlySet<string>) => ReturnType<typeof plan>,
) {
  const second = await planWith(input.forwardIds);
  if (actor.kind === 'system') return { second, forwardIds: input.forwardIds, hidden: [] };
  const hidden: SkippedTarget[] = [];
  for (const step of second.steps) {
    const replaced = lateTargetFields(step, input, business.id);
    if (step.id === business.id || !input.forwardIds.has(step.id) || !replaced.length) continue;
    const target = input.targets.get(step.id)!;
    const departments = { before: target.fields.departmentId, after: snapshots(step.values).fields.departmentId };
    const subject = { employeeId: target.employeeId, businessId: target.id };
    if (await rebuildTargetVisible(tx, ctx, actor, subject, departments)) continue;
    hidden.push({
      businessId: step.id,
      departmentId: departments.before ?? null,
      fields: replaced.map((field) => field.replace(/^preset:/, '')),
    });
  }
  if (!hidden.length) return { second, forwardIds: input.forwardIds, hidden };
  const skipped = new Set(hidden.map(({ businessId }) => businessId));
  const forwardIds = new Set([...input.forwardIds].filter((id) => !skipped.has(id)));
  return { second: await planWith(forwardIds), forwardIds, hidden };
}

/** 已落地目标整条跳过（部门 / 职位组合不适用）的提醒：只对操作人可见的目标出（DEC-177）。 */
async function wholeRecordSkips(
  {
    tx,
    ctx,
    business,
    actor,
  }: { tx: Tx; ctx: EmploymentContext; business: LockedEmploymentBusiness; actor: RebuildActor },
  input: RebuildInput,
  late: LateForward,
  first: readonly RebuildStep[],
  forwardIds: Iterable<string>,
) {
  const skips: LateSkip[] = [];
  const cache = new Map<string, boolean>();
  const pre = new Map(first.map((step) => [step.id, snapshots(step.values)]));
  for (const id of forwardIds) {
    const target = input.targets.get(id)!;
    const row = { ...target, businessId: target.id };
    await remindWholeRecordSkip(tx, ctx, business.employeeId, late, row, actor, cache, skips, pre.get(id));
  }
  return skips;
}

/** 范围外跳过的目标（已落地 + 在途），统一成“需补处理”提醒的入参（DEC-1158 / DEC-1165）。 */
const skippedTargetsOf = (hidden: readonly SkippedTarget[], inflight: readonly LateInflightSkip[]): SkippedTarget[] => [
  ...hidden,
  ...inflight.map(({ payload, accepted }) => ({
    businessId: payload.businessId,
    departmentId: payload.fields.departmentId,
    fields: accepted.map(({ field }) => field),
  })),
];

/** 在途目标逐个写入（载荷新版本 + 来源），并记各自的容量提示。 */
async function writeInflightTargets(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  args: {
    readonly audit: LateAuditContext;
    readonly targets: readonly LateInflight[];
    readonly warnings: ReadonlyMap<string, CapacityProbe>;
  },
) {
  for (const target of args.targets) {
    const written = await writeLateInflight(tx, ctx, target, args.audit);
    const probe = args.warnings.get(target.payload.businessId);
    if (probe)
      await auditCapacityWarning(tx, ctx, { ...probe, payloadVersionId: written.id, sourceBusinessId: business.id });
  }
}

/** 只读取范围内在途目标的撤回和重放，公开提醒使用与最终规划相同的候选。 */
async function prepareRebuildTargets(deps: StageDeps) {
  const { tx, ctx, business, input, a, actor } = deps;
  const { first, participating, late, landed, replays } = await chooseStage(deps);
  const { forwardIds } = landed;
  const skips = await wholeRecordSkips(
    { tx, ctx, business, actor },
    input,
    late,
    first,
    late.command ? forwardIds : [],
  );
  // AC-TRF-71：如期视图中可见且排在 L 之前的已落地迟到，占用已落地窗口名额，但不接收传播。
  const capacity = TARGET_LIMIT - forwardIds.size - input.view.earlier.length;
  const inflight = await planLateInflight(
    tx,
    ctx,
    business,
    input.cycle,
    a,
    late,
    actor,
    input.inflightIds,
    capacity,
    replays,
    inflightWithdrawals(tx, ctx, business, input.view),
  );
  skips.push(...inflight.skips);
  return { participating, late, landed, inflight, skips };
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
  const caches = planCaches();
  const run = (records: RebuildInput['records']) => plan(tx, ctx, business, input, records, a, caches, record);
  const custom = await inheritedCustomIds(tx, ctx);
  const { participating, late, landed, inflight, skips } = await prepareRebuildTargets({
    tx,
    ctx,
    business,
    input,
    a,
    run,
    custom,
    actor,
  });
  const { planned, projectedLanding } = landed;
  const audit: LateAuditContext = {
    sourceBusinessId: business.id,
    plannedEffectiveDate: business.payload.plannedEffectiveDate ?? business.payload.effectiveDate,
    actualEffectiveDate: a,
    skips,
  };
  const warnings = new Map<string, CapacityProbe>();
  const lateWrite: LateWrite = {
    audit,
    warnings,
    withdrawals: input.withdrawals,
    replayed: replayAuditsOf(input.view),
  };
  const steps: AppliedStep[] = planned.map((step) => ({ ...step, late: lateWrite, manual: input.manual.get(step.id) }));
  const authorizedTargets = await authorizeTargets(tx, ctx, actor, business.id, input, steps);
  // 上限按实际被值匹配的目标计，且在全部授权之后判（DEC-1016）：不命中的候选既不占名额也不进授权。
  if (inflight.overflow || input.windowOverflow)
    throw rebuildRequired('迟到重建目标超过上限', {
      plannedEffectiveDate: business.payload.plannedEffectiveDate ?? business.payload.effectiveDate,
      executionDate: a,
      truncated: true,
    });
  await requireLatePairs(tx, ctx, business, input, steps, inflight.targets, audit);
  const inflightWarnings = await capacityProbes(tx, ctx, business.id, input, steps, inflight.targets, warnings);
  // L 先写：迟到命令登记在 L 的最新载荷版本上，其余目标的来源行都指向它。
  const own = steps.find(({ id }) => id === business.id)!;
  await applyLanding(tx, ctx, business, record, input, a, own, projectedLanding);
  const after = (await loadEmploymentRecord(tx, ctx.tenantId, business.id, a))!;
  if (after.staffId !== input.cycle) throw new AppError('CONFLICT', '重建的任职周期已变化');
  const commit = await registerLateCommand(tx, ctx, business, input, { after, a, participating, custom });
  lateWrite.version = (await loadForwardSource(tx, ctx, business.id, input.viewBefore.fields, after.fields)).versionNo;
  for (const step of steps) {
    if (step.id !== business.id && authorizedTargets.has(step.id))
      await applyTarget(tx, ctx, business, authorizedTargets.get(step.id)!, step);
  }
  await writeInflightTargets(tx, ctx, business, { audit, targets: inflight.targets, warnings: inflightWarnings });
  const reminders = await hiddenReminders(tx, ctx, business, { input, late, a }, inflight.outOfScope);
  for (const skipped of skippedTargetsOf([...reminders.landed, ...landed.hidden], reminders.inflight))
    await auditSkippedTarget(tx, ctx, business, skipped);
  const effective = steps.filter((step) => step.origins.some((origin) => isLateOrigin(origin, business.id)));
  await commit(effective.length + inflight.targets.length);
}

interface LateCommandArgs {
  readonly after: EmploymentRecord;
  readonly a: string;
  readonly participating: ReadonlySet<string>;
  readonly custom: StageDeps['custom'];
}

/** 范围外已落地独立业务的“需补处理”提醒：只带 ID 的轻量行，分批重读记录再按它们自己保存的快照做值匹配。 */
async function hiddenLandedReminders(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  late: Parameters<typeof hiddenLandedSkips>[3],
  hidden: readonly TimelineRow[],
  a: string,
) {
  const skipped: Awaited<ReturnType<typeof hiddenLandedSkips>> = [];
  if (!late.changes.length) return skipped;
  for (let offset = 0; offset < hidden.length; offset += TARGET_LIMIT) {
    const ids = hidden.slice(offset, offset + TARGET_LIMIT).map(({ id }) => id);
    const records = await listEmploymentRecordsByIds(tx, ctx.tenantId, ids, a);
    skipped.push(...(await hiddenLandedSkips(tx, ctx, employeeId, late, records)));
  }
  return skipped;
}

/** 操作人范围外候选（已落地 + 在途）命中迟到命令的提醒，留给有权者；它们不参与匹配、规划与计数。 */
async function hiddenReminders(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  {
    input,
    late,
    a,
  }: { readonly input: RebuildInput; readonly late: Parameters<typeof hiddenLandedSkips>[3]; readonly a: string },
  scopedOut: Awaited<ReturnType<typeof planLateInflight>>['outOfScope'],
) {
  const landed = await hiddenLandedReminders(tx, ctx, business.employeeId, late, input.hiddenLanded, a);
  const hidden = await hiddenInflightSkips(tx, ctx, business, input.cycle, a, late, input.hiddenInflightIds);
  return { landed, inflight: [...scopedOut, ...hidden] };
}

/** 传播台账记 L 的变更集：只含参与传播的字段（§6.6）。 */
const propagationChanges = (
  before: ForwardValues,
  after: ForwardValues,
  custom: readonly string[],
  participating: ReadonlySet<string>,
) =>
  matchingForwardChanges(before, after, before, custom).flatMap(({ field, ...change }) => {
    const code = forwardFieldCode(field);
    return participating.has(code) ? [{ field: code, ...change }] : [];
  });

/** 迟到命令登记在 L 的最新载荷版本上：只记参与传播的字段变化（§6.6）。 */
async function registerLateCommand(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  input: RebuildInput,
  { after, a, participating, custom }: LateCommandArgs,
) {
  const before = input.viewBefore;
  return await beginPropagationCommand(
    tx,
    ctx,
    { ...business, businessId: business.id, effectiveDate: a },
    {
      kind: 'forward-update',
      trigger: 'late-execution',
      changes: propagationChanges(before, after, custom, participating),
      config: [...FORWARD_PRESET_FIELDS.map(forwardFieldCode), ...custom.map((id) => `custom:${id}`)],
    },
  );
}

/** L 自己的重建：已落地的记录追加新版本，未落地的申请先落成任职记录（设计 §6.3 段 ④）。 */
async function applyLanding(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  record: EmploymentRecord | null,
  input: RebuildInput,
  a: string,
  step: AppliedStep,
  projectedLanding: Awaited<ReturnType<typeof projectRecordLanding>> | undefined,
) {
  const next = snapshots(step.values);
  const origins = originRows(step);
  if (record) {
    const end = input.records.find(({ id }) => id === step.id)!.to;
    if (step.changes.length)
      await validateNewEmploymentReferences(
        tx,
        ctx,
        next.fields,
        a,
        { employeeId: business.employeeId, window: end === a ? null : { from: a, to: end } },
        false,
        false,
      );
    if (step.changes.length)
      business.payload = await appendForwardPayload(tx, ctx, business.payload, next, business.id, true, [], origins);
    else await appendPayloadFieldOrigins(tx, ctx, business.payload, business.id, origins);
    if (step.changes.length) await personnelHooks.sync(tx, ctx, business.employeeId, business.id, 'transfer', a);
    return;
  }
  await materializeEmploymentRecord(tx, ctx, business, {
    forwardUpdate: false,
    ...(projectedLanding ? { projectedLanding } : { rebuilt: rebuiltLanding(step) }),
  });
}
