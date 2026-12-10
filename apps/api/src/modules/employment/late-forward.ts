import { effectiveOrigin, PART_TIME_KIND, type RebuildCommand, type RebuildRecord } from '@italent/domain';
import { sql, type Tx } from '@italent/db';
import { affectsEstablishmentOccupancy } from '../establishment/employment-check.js';
import { recordAudit } from '../../audit/record.js';
import { auditActor } from '../../system-actor.js';
import { establishmentAssessment } from './activation-checks.js';
import { auditEmployment, employmentRecordVisibleTo } from './context.js';
import { loadFieldOrigins } from './field-origin-store.js';
import { TARGET_LIMIT } from './forward-update.js';

/**
 * 在途候选的扫描上限。向后更新的目标上限按“实际被值匹配并通过授权的目标”计（F-640 第 2 轮 P2-1）：不命中的候选
 * 不是目标，不占名额也不进授权，所以扫描要覆盖整个候选集；候选多到超过这个扫描上限时判不了，才按保守口径需重建。
 */
export const INFLIGHT_SCAN_LIMIT = 10_000;
import {
  applyForwardChanges,
  matchingForwardChanges,
  skipsWholeRecord,
  wholeRecordSkipReminder,
  type ForwardFieldChange,
  type ForwardValues,
} from './forward-rules.js';
import { availableForwardChanges, referenceCheckDate } from './forward-references.js';
import {
  appendForwardPayload,
  auditForwardTarget,
  forwardFieldCode,
  forwardTargetOrigins,
  loadForwardSource,
} from './forward-store.js';
import { MANUAL_KINDS } from './late-rebuild-commands.js';
import { rebuildTargetVisible, requireRebuildScope } from './late-rebuild-guard.js';
import type { RebuildActor } from './late-rebuild.js';
import { camelRow, rowsOf, snapshotFields, type EmploymentPayloadRow } from './record-store.js';
import { operationKey, plannedEffectiveDate } from './timeline.js';
import type { EmploymentContext, EmploymentState } from './types.js';

/**
 * 迟到命令在重放链里的序号：比任何人工覆盖行的序号都大，值匹配不豁免人工值（§6.6）；
 * 命中后在来源行里写的版本号先用占位，L 落地后换成 L 当时的最新载荷版本（§4.4.2 #6）。
 */
export const LATE_COMMAND_SEQ = 2n ** 62n;
export const LATE_VERSION_PLACEHOLDER = -1;

export interface LateForward {
  readonly before: ForwardValues;
  /** 只保留 L 自己有覆盖层的字段，其余字段与 before 相同（§6.6“参与字段”）。 */
  readonly after: ForwardValues;
  readonly changes: readonly ForwardFieldChange[];
  readonly command: RebuildCommand | undefined;
  readonly custom: readonly string[];
}

export function lateForwardOf(
  before: ForwardValues,
  landed: ForwardValues,
  overlay: ReadonlySet<string>,
  custom: readonly string[],
  landingId: string,
): LateForward {
  const pick = <T extends object>(prefix: string, base: T, next: T) =>
    Object.fromEntries(
      Object.entries(next).map(([key, value]) => [key, overlay.has(`${prefix}${key}`) ? value : base[key as keyof T]]),
    );
  const after = {
    fields: pick('preset:', before.fields, landed.fields),
    customFields: pick('custom:', before.customFields, landed.customFields),
  } as unknown as ForwardValues;
  const changes = matchingForwardChanges(before, after, before, custom);
  const command: RebuildCommand | undefined = changes.length
    ? {
        seq: LATE_COMMAND_SEQ,
        sourceId: landingId,
        sourceVersionNo: LATE_VERSION_PLACEHOLDER,
        changes: changes.map(({ field, before: from, after: to }) => ({
          field: forwardFieldCode(field),
          before: from,
          after: to,
        })),
        config: [...Object.keys(before.fields).map((key) => `preset:${key}`), ...custom.map((id) => `custom:${id}`)],
      }
    : undefined;
  return { before, after, changes, command, custom };
}

/** 把迟到命令挂到独立业务记录上（组织调整不是候选，DEC-943 U2）。 */
export function withLateCommand(
  records: readonly RebuildRecord[],
  command: RebuildCommand | undefined,
  candidates: ReadonlySet<string>,
): RebuildRecord[] {
  return records.map((record) =>
    command && candidates.has(record.id) ? { ...record, commands: [...(record.commands ?? []), command] } : record,
  );
}

export interface LateInflight {
  readonly payload: EmploymentPayloadRow;
  readonly status: EmploymentState;
  readonly accepted: readonly ForwardFieldChange[];
  readonly next: ForwardValues;
  readonly overrodeManualIntent: readonly string[];
}

export interface LateSkip {
  readonly businessId: string;
  readonly effectiveDate: string;
  readonly fields: readonly string[];
}

const PENDING_STATES = sql`('draft','in_review','approved','rejected')`;

/**
 * 候选下界取 L 的原计划位置（DEC-943 U1 选 A，按值替换；不做成开关）：（计划日，操作序号）排在 L 之后的在途申请。
 * 不能用实际执行日投影比较：转正等不顺延的单据计划日 10-08 早于 L 的实际执行日 10-10，却仍排在 L（计划日 10-05）之后
 * （review r2 P2-1）；投影只用于执行排序（pending-execution-order.ts）。
 */
function afterLatePlanned(ctx: EmploymentContext, lateId: string, a: string) {
  const late = sql`${lateId}::uuid`;
  const own = sql`b.id`;
  return sql`(${plannedEffectiveDate(ctx.tenantId, own, sql`p.effective_date`)},${operationKey(ctx.tenantId, own)})
    > (${plannedEffectiveDate(ctx.tenantId, late, sql`${a}::date`)},${operationKey(ctx.tenantId, late)})`;
}

/** 在途申请候选的筛选：同一任职周期、尚未落地、原计划位置排在 L 之后（设计 §6.6、§6.9）。 */
function inflightFilter(
  ctx: EmploymentContext,
  business: { readonly id: string; readonly employeeId: string },
  cycle: string,
  a: string,
) {
  return sql`FROM employment_business_objects b
    JOIN LATERAL (SELECT * FROM employment_payload_versions p
      WHERE p.tenant_id=b.tenant_id AND p.employee_id=b.employee_id AND p.business_id=b.id
      ORDER BY p.version_no DESC LIMIT 1) p ON true
    JOIN LATERAL (SELECT state FROM employment_state_events s
      WHERE s.tenant_id=b.tenant_id AND s.employee_id=b.employee_id AND s.business_id=b.id
      ORDER BY s.event_no DESC LIMIT 1) s ON true
    WHERE b.tenant_id=${ctx.tenantId} AND b.employee_id=${business.employeeId}::uuid AND b.id<>${business.id}::uuid
      AND p.kind<>${PART_TIME_KIND} AND p.selected_staff_id=${cycle}::uuid AND s.state IN ${PENDING_STATES}
      AND NOT EXISTS (SELECT 1 FROM employment_records r
        WHERE r.tenant_id=b.tenant_id AND r.employee_id=b.employee_id AND r.id=b.id)
      AND ${afterLatePlanned(ctx, business.id, a)}`;
}

/**
 * 在途候选数，最多数到 `limit + 1`（够判断是否超限即可）。落地与候选合计的上限由调用方判（P2-4）：
 * 超限在改期之前以需重建回执处理，不能等到写入阶段才抛出（review r2 P2-4）。
 */
export async function countLateInflight(
  tx: Tx,
  ctx: EmploymentContext,
  business: { readonly id: string; readonly employeeId: string },
  cycle: string,
  a: string,
  limit = INFLIGHT_SCAN_LIMIT,
) {
  const [row] = rowsOf<{ total: number }>(
    await tx.execute(sql`SELECT count(*)::int AS total FROM
      (SELECT 1 ${inflightFilter(ctx, business, cycle, a)} LIMIT ${limit + 1}) AS found`),
  );
  return row?.total ?? 0;
}

/**
 * 在途候选的（业务、部门）按业务 ID 分页读取（`after` 为上一页最后一个 ID）。调用方逐页按操作人范围筛选，
 * 只数范围内的候选：范围外候选的多少不设上限、也不改变回执（DEC-1016、F-640 第 4 轮 P2-1）。
 */
export async function lateInflightPage(
  tx: Tx,
  ctx: EmploymentContext,
  business: { readonly id: string; readonly employeeId: string },
  cycle: string,
  a: string,
  after: string | null,
  limit: number,
) {
  return rowsOf<{ id: string; departmentId: string | null }>(
    await tx.execute(sql`SELECT b.id, p.department_id AS "departmentId" ${inflightFilter(ctx, business, cycle, a)}
      ${after ? sql`AND b.id>${after}::uuid` : sql``} ORDER BY b.id LIMIT ${limit}`),
  );
}

/**
 * 按业务 ID 分批读取在途申请（候选集由调用方按范围确定，这里不再扫全表，也没有物理熔断）。分批读完才排序：
 * 与原来一次读取的顺序一致（计划日、创建时间、ID）。
 */
async function* inflightBatches(
  tx: Tx,
  ctx: EmploymentContext,
  business: { readonly id: string; readonly employeeId: string },
  cycle: string,
  a: string,
  ids: readonly string[],
) {
  for (let offset = 0; offset < ids.length; offset += TARGET_LIMIT) {
    const batch = `{${ids.slice(offset, offset + TARGET_LIMIT).join(',')}}`;
    const rows = rowsOf<Record<string, unknown>>(
      await tx.execute(sql`
      SELECT p.*,s.state,b.created_at::text AS "orderKey" ${inflightFilter(ctx, business, cycle, a)}
        AND b.id=ANY(${batch}::uuid[])
    `),
    );
    yield rows.map((raw) => {
      const { state, orderKey, ...row } = camelRow(raw);
      return {
        payload: { ...row, fields: snapshotFields(row) } as unknown as EmploymentPayloadRow,
        status: state as EmploymentState,
        orderKey: `${row.effectiveDate}|${orderKey}|${row.businessId}`,
      };
    });
  }
}

async function inflightRows(
  tx: Tx,
  ctx: EmploymentContext,
  business: { readonly id: string; readonly employeeId: string },
  cycle: string,
  a: string,
  ids: readonly string[],
) {
  const rows = [];
  for await (const batch of inflightBatches(tx, ctx, business, cycle, a, ids)) rows.push(...batch);
  return rows.sort((x, y) => (x.orderKey < y.orderKey ? -1 : x.orderKey > y.orderKey ? 1 : 0));
}

/** 人工填过的字段被迟到命令按值替换：审计里列出，保留“有意设回旧值也被替换”这一已知局限的可追溯性（§6.6）。 */
export async function manualFieldsOf(tx: Tx, ctx: EmploymentContext, businessId: string, codes: readonly string[]) {
  const states = await loadFieldOrigins(tx, ctx, businessId, codes);
  return codes.filter((code) => {
    const state = states.get(code);
    const override = state?.override;
    return (
      !!state && !!override && effectiveOrigin(state).lastWriter === override && MANUAL_KINDS.has(override.originKind)
    );
  });
}

const fieldNamesOf = (changes: readonly ForwardFieldChange[]) => changes.map(({ field }) => field);

/**
 * 职位与部门同时变化、目标的部门职位对不匹配：整条跳过（DEC-120，记录级）。只提醒对操作人可见的记录，
 * 不可见的静默跳过，不暴露其字段值（DEC-177）。返回是否整条跳过。
 */
export async function remindWholeRecordSkip(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  late: LateForward,
  target: { readonly businessId: string; readonly effectiveDate: string } & ForwardValues,
  actor: RebuildActor,
  cache: Map<string, boolean>,
  skips: LateSkip[],
  /** 目标在值匹配之前的值（本次重建重算后）。库中值可能还带着“L 排在原计划位置”时继承来的值，不能拿来判整条跳过。 */
  pre: ForwardValues = target,
): Promise<boolean> {
  if (!skipsWholeRecord(late.before, late.after, pre)) return false;
  const visible =
    actor.kind === 'system' ||
    (await employmentRecordVisibleTo(
      tx,
      { ...ctx, scope: actor.scope },
      employeeId,
      target.fields.departmentId,
      target.businessId,
    ));
  if (!visible) return true;
  const reminders = wholeRecordSkipReminder(late.before, late.after, pre, late.custom);
  const { accepted } = await availableForwardChanges(tx, ctx, reminders, referenceCheckDate(target), cache);
  skips.push({ businessId: target.businessId, effectiveDate: target.effectiveDate, fields: fieldNamesOf(accepted) });
  return true;
}

/** 一条目标（在途申请或已落地的独立业务）上，迟到命令值匹配后可接受的替换（含引用可用性）；整条跳过或没有命中返回空。 */
async function acceptedInflightChanges(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  late: LateForward,
  payload: { readonly businessId: string; readonly effectiveDate: string } & ForwardValues,
  cache: Map<string, boolean>,
) {
  if (skipsWholeRecord(late.before, late.after, payload)) return [];
  const changes = matchingForwardChanges(late.before, late.after, payload, late.custom);
  const { accepted } = await availableForwardChanges(tx, ctx, changes, referenceCheckDate(payload), cache, {
    employeeId,
    businessId: payload.businessId,
    effectiveDate: payload.effectiveDate,
    effective: false,
  });
  return accepted;
}

/**
 * 在途申请对操作人是否在范围内（改写前后的部门都可见）。同一组合只判一次：可见性只取决于（写前部门、写后部门），
 * 范围里有“使用用户”维度时还取决于业务本身。系统（定时任务）恒为可见。
 */
function inflightVisibility(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  actor: RebuildActor,
): (payload: EmploymentPayloadRow, next: ForwardValues) => Promise<boolean> {
  const perBusiness = actor.kind !== 'system' && !!actor.scope?.terms?.some((term) => term.dimension === 'using_user');
  const seen = new Map<string, boolean>();
  return async (payload, next) => {
    const departments = { before: payload.fields.departmentId, after: next.fields.departmentId };
    const key = perBusiness ? payload.businessId : `${departments.before}|${departments.after}`;
    if (!seen.has(key))
      seen.set(
        key,
        await rebuildTargetVisible(tx, ctx, actor, { employeeId, businessId: payload.businessId }, departments),
      );
    return seen.get(key)!;
  };
}

/**
 * 有没有在途申请会被这次迟到命令值匹配处理，并且对操作人可见（F-640 ②，DEC-1158）。只读试算，不做字段写权校验、
 * 不收集提醒：操作人范围外的命中草稿按“不是目标”跳过，所以它既不改变结果，也不会让回执提前变化（DEC-1016）；
 * 授权仍由 `planLateInflight` 在规划之后做。
 */
export async function hasLateInflightMatch(
  tx: Tx,
  ctx: EmploymentContext,
  business: { readonly id: string; readonly employeeId: string },
  cycle: string,
  a: string,
  late: LateForward,
  actor: RebuildActor,
  ids: readonly string[],
) {
  if (!late.changes.length) return false;
  const cache = new Map<string, boolean>();
  const visible = inflightVisibility(tx, ctx, business.employeeId, actor);
  for (const { payload } of await inflightRows(tx, ctx, business, cycle, a, ids)) {
    const accepted = await acceptedInflightChanges(tx, ctx, business.employeeId, late, payload, cache);
    if (accepted.length && (await visible(payload, applyForwardChanges(payload, accepted)))) return true;
  }
  return false;
}

/**
 * 操作人范围外、已落地的独立业务（DEC-1165）里会被这次迟到命令值匹配的字段。它们不进规划（时间轴上当它不存在，
 * 否则 L 会继承它的值，公开结果随之改变，F-640 第 3 轮 P2-3），只在这里按它自己保存的快照做值匹配，留给有权者“需补处理”提醒。
 */
export async function hiddenLandedSkips(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  late: LateForward,
  records: readonly (ForwardValues & { readonly id: string; readonly effectiveDate: string })[],
) {
  const skipped: SkippedTarget[] = [];
  if (!late.changes.length) return skipped;
  const cache = new Map<string, boolean>();
  for (const record of records) {
    const accepted = await acceptedInflightChanges(
      tx,
      ctx,
      employeeId,
      late,
      { ...record, businessId: record.id },
      cache,
    );
    if (accepted.length)
      skipped.push({
        businessId: record.id,
        departmentId: record.fields.departmentId ?? null,
        fields: fieldNamesOf(accepted),
      });
  }
  return skipped;
}

/**
 * 操作人范围外的在途草稿里会被这次迟到命令值匹配的：与 `hiddenLandedSkips` 同口径，只留给有权者“需补处理”提醒，
 * 不参与匹配、规划与计数（F-640 第 4 轮 P2-1）。逐批读取、不整表载入。
 */
export async function hiddenInflightSkips(
  tx: Tx,
  ctx: EmploymentContext,
  business: { readonly id: string; readonly employeeId: string },
  cycle: string,
  a: string,
  late: LateForward,
  ids: readonly string[],
) {
  const skipped: LateInflightSkip[] = [];
  if (!late.changes.length) return skipped;
  const cache = new Map<string, boolean>();
  for await (const batch of inflightBatches(tx, ctx, business, cycle, a, ids))
    for (const { payload } of batch) {
      const accepted = await acceptedInflightChanges(tx, ctx, business.employeeId, late, payload, cache);
      if (accepted.length) skipped.push({ payload, accepted });
    }
  return skipped;
}

/** 受限操作人无权、因此没有随迟到命令传播的命中草稿（DEC-1158）：只留给有权者的“需补处理”提醒。 */
export interface LateInflightSkip {
  readonly payload: EmploymentPayloadRow;
  readonly accepted: readonly ForwardFieldChange[];
}

/**
 * 只读：算出每条在途申请要被替换的字段与替换后的值，同时收集整条跳过的提醒（只含对操作人可见的记录，DEC-177）。
 * 操作人范围外的命中草稿不是目标（DEC-1158）：不占名额、不进授权、不进成对判定，只记入 `outOfScope` 留作提醒。
 */
export async function planLateInflight(
  tx: Tx,
  ctx: EmploymentContext,
  business: { readonly id: string; readonly employeeId: string },
  cycle: string,
  a: string,
  late: LateForward,
  actor: RebuildActor,
  /** 操作人范围内的在途候选（候选集的唯一出口 `readScopedWindow`）：这里不读范围外的草稿。 */
  ids: readonly string[],
  /** 在途目标还能占的名额（上限 − 已落地值匹配候选）；超出时 `overflow` 为真，由调用方在全部授权之后以需重建回执处理。 */
  capacity = TARGET_LIMIT,
) {
  const targets: LateInflight[] = [];
  const skips: LateSkip[] = [];
  const outOfScope: LateInflightSkip[] = [];
  if (!late.changes.length) return { targets, skips, outOfScope, overflow: false };
  const cache = new Map<string, boolean>();
  const authorized = new Set<string>();
  const visible = inflightVisibility(tx, ctx, business.employeeId, actor);
  const perBusiness = actor.kind !== 'system' && !!actor.scope?.terms?.some((term) => term.dimension === 'using_user');
  for (const { payload, status } of await inflightRows(tx, ctx, business, cycle, a, ids)) {
    if (await remindWholeRecordSkip(tx, ctx, business.employeeId, late, payload, actor, cache, skips)) continue;
    const accepted = await acceptedInflightChanges(tx, ctx, business.employeeId, late, payload, cache);
    if (!accepted.length) continue;
    const next = applyForwardChanges(payload, accepted);
    if (!(await visible(payload, next))) {
      outOfScope.push({ payload, accepted });
      continue;
    }
    // 字段写权：与已生效目标同一口径与措辞（DEC-178、DEC-1016），不满足整单拒绝（范围外的草稿已在上面跳过）。
    // 同一组合只判一次（范围里有“使用用户”维度时还有业务本身）。
    const fields = accepted.map(({ field }) => field);
    const departments = { before: payload.fields.departmentId, after: next.fields.departmentId };
    const key = perBusiness ? payload.businessId : `${departments.before}|${departments.after}|${fields.join(',')}`;
    if (!authorized.has(key)) {
      await requireRebuildScope(
        tx,
        ctx,
        actor,
        { employeeId: business.employeeId, businessId: payload.businessId },
        departments,
        fields,
      );
      authorized.add(key);
    }
    // 超出名额的目标不会写入，不必再查人工意图（只服务审计）。
    const manual =
      targets.length >= capacity
        ? []
        : await manualFieldsOf(
            tx,
            ctx,
            payload.businessId,
            accepted.map(({ field }) => forwardFieldCode(field)),
          );
    targets.push({ payload, status, accepted, next, overrodeManualIntent: manual });
  }
  return { targets, skips, outOfScope, overflow: targets.length > capacity };
}

export interface LateAuditContext {
  readonly sourceBusinessId: string;
  readonly plannedEffectiveDate: string;
  readonly actualEffectiveDate: string;
  readonly skips: readonly LateSkip[];
}

/** DEC-269：标明迟到执行触发的向后更新；每条被值匹配替换的记录一条（已生效与在途申请同一口径）。 */
export const lateAuditMeta = (
  late: LateAuditContext,
  fields: readonly string[],
  overrodeManualIntent: readonly string[],
) => ({
  trigger: 'late-execution',
  sourceBusinessId: late.sourceBusinessId,
  plannedEffectiveDate: late.plannedEffectiveDate,
  actualEffectiveDate: late.actualEffectiveDate,
  fields,
  overrodeManualIntent,
  wholeRecordSkips: late.skips,
});

export async function writeLateInflight(
  tx: Tx,
  ctx: EmploymentContext,
  source: { readonly id: string },
  late: LateForward,
  target: LateInflight,
  audit: LateAuditContext,
) {
  const sourceVersion = await loadForwardSource(tx, ctx, source.id, late.before.fields, late.after.fields);
  const next = await appendForwardPayload(
    tx,
    ctx,
    target.payload,
    target.next,
    source.id,
    false,
    target.accepted,
    forwardTargetOrigins(sourceVersion, target.accepted),
  );
  await auditForwardTarget(
    tx,
    ctx,
    next,
    target.accepted,
    sourceVersion.versionNo,
    lateAuditMeta(audit, fieldNamesOf(target.accepted), target.overrodeManualIntent),
  );
  return next;
}

export interface CapacityProbe {
  readonly businessId: string;
  readonly employeeId: string;
  readonly kind: string;
  readonly effectiveDate: string;
  readonly before: ForwardValues['fields'];
  readonly after: ForwardValues['fields'];
}

const EXIT_KINDS: ReadonlySet<string> = new Set(['leave', 'retirement']);

/**
 * 部门被替换造成超编，或离职 / 退休记录的部门被替换：只记警告，不拦截、不重算编制（DEC-269，设计 §6.6）。
 * 写入前判定（与传播写入同一口径），返回是否要记；全程只读，不写编制、不重算带编分配。
 */
export async function wouldWarnCapacity(tx: Tx, ctx: EmploymentContext, probe: CapacityProbe): Promise<boolean> {
  const { before, after } = probe;
  if (before.departmentId === after.departmentId && before.positionId === after.positionId) return false;
  if (EXIT_KINDS.has(probe.kind)) return before.departmentId !== after.departmentId;
  if (!(await affectsEstablishmentOccupancy(tx, ctx, before, after, probe.effectiveDate))) return false;
  const assessment = await establishmentAssessment(tx, ctx, {
    businessId: probe.businessId,
    employeeId: probe.employeeId,
    kind: 'transfer',
    effectiveDate: probe.effectiveDate,
    fields: after,
    departmentId: after.departmentId,
    positionId: after.positionId,
    // 警告路径只读（review r1 P1-1）：不重算带编分配，也不模拟传播到后续记录；否则任职写权限的操作人
    // 会经可信上下文间接改写编制。
    propagates: false,
    reconcileCarried: false,
  });
  return assessment !== 'none';
}

export async function auditCapacityWarning(
  tx: Tx,
  ctx: EmploymentContext,
  probe: CapacityProbe & { readonly payloadVersionId: string; readonly sourceBusinessId: string },
) {
  await auditEmployment(
    tx,
    ctx,
    'employment.forward-update.capacity_warning',
    'employment-record',
    probe.businessId,
    { departmentId: probe.before.departmentId, positionId: probe.before.positionId },
    { departmentId: probe.after.departmentId, positionId: probe.after.positionId },
    probe.payloadVersionId,
    { recordKind: probe.kind, sourceBusinessId: probe.sourceBusinessId, trigger: 'late-execution' },
  );
}

export const SKIPPED_HINT = '该申请不在迟到调动操作人的数据范围内，未随迟到调动同步，请由有权限的 HR 人工补处理';

/** 范围外未被传播的命中目标（在途草稿或已落地目标，DEC-1158 / DEC-1165）。 */
export interface SkippedTarget {
  readonly businessId: string;
  readonly departmentId: string | null;
  readonly fields: readonly string[];
}

/**
 * 操作人范围外的命中目标没有被传播：给有权者留一条“需补处理”提醒（DEC-1158）。记在迟到调动 L 上、归属目标所在部门，
 * 审计查询只按目标部门裁剪（不按员工当前任职），所以受限操作人在任何出口都看不到；目标本身一字不动，
 * 不写目标的审计与 outbox。不进业务字段变更列表以外的出口（无 outbox，不触发消息）。
 */
export async function auditSkippedTarget(
  tx: Tx,
  ctx: EmploymentContext,
  source: { readonly id: string },
  skipped: SkippedTarget,
) {
  await recordAudit(tx, {
    tenantId: ctx.tenantId,
    actorUserId: auditActor(ctx.userId),
    action: 'employment.forward-update.skipped_no_scope',
    objectType: 'employment-late-skip',
    objectId: source.id,
    before: null,
    after: {
      lateSkipHint: SKIPPED_HINT,
      lateSkipTarget: skipped.businessId,
      lateSkipFields: [...skipped.fields],
    },
    commandId: ctx.commandId,
    occurredAt: ctx.now,
    scope: { orgId: skipped.departmentId },
  });
}
