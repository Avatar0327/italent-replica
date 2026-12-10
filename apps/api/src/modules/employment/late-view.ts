import { and, employmentFieldOrigins, eq, inArray, sql, type Tx } from '@italent/db';
import {
  createOriginFold,
  FIELD_ORIGIN_OVERRIDES,
  SOURCE_PROPAGATED_KINDS,
  type FieldOriginKind,
  type OriginDerivationRule,
  type RebuildCommand,
  type RebuildPropagated,
  type RebuildPropagationHit,
  type RebuildRecord,
} from '@italent/domain';
import { LATE_COMMAND_SEQ, type LateAuditContext, type LateReplay } from './late-forward.js';
import { sameValue, type FieldOriginDraft } from './field-origin-store.js';
import type { ForwardFieldChange, ForwardValues } from './forward-rules.js';
import { rowsOf, type LockedEmploymentBusiness } from './record-store.js';
import { operationKey, plannedEffectiveDate } from './timeline.js';
import type { CustomFields, EmploymentContext, PresetFields } from './types.js';

/**
 * F-036 §6.8 如期视图：每一笔已落地的迟到调动回到它的计划位置，位置相同按（计划日，操作序号）排。
 * `earlier` 排在本次落地 L 之前，`later` 排在它之后；各自带落地时记下的迟到命令。
 */
export interface ViewLate {
  readonly id: string;
  readonly planned: string;
  /** 操作序号（没有审批事件的记录按 0 排，与时间轴的同日排序一致）。 */
  readonly opKey: bigint;
  /** 时间轴上的实际生效日。 */
  readonly actual: string;
  /** 位置排在 L 的原前驱之后：只有这样的迟到才没被原前驱的值带上（review r1 P2-1）。 */
  readonly afterPredecessor: boolean;
  readonly command: RebuildCommand;
}

/** 如期视图里的完整位置：（计划日，操作序号）。 */
export interface ViewPosition {
  readonly date: string;
  readonly opKey: bigint;
}

export function comparePosition(left: ViewPosition, right: ViewPosition) {
  if (left.date !== right.date) return left.date < right.date ? -1 : 1;
  return left.opKey === right.opKey ? 0 : left.opKey < right.opKey ? -1 : 1;
}

/** 如期视图里的普通记录（不是已落地的迟到）：位置就是（生效日，操作序号），值取重建后各自的最终值。 */
export interface ViewOrdinary extends ViewPosition {
  readonly id: string;
}

export interface LateView {
  readonly earlier: readonly ViewLate[];
  readonly later: readonly ViewLate[];
  /** 正在落地的 L 在视图里的位置（没有已落地的迟到时用不上）。 */
  readonly at?: ViewPosition;
}

interface LateRow {
  readonly id: string;
  readonly kind: string;
  readonly planned: string;
  readonly opKey: string;
  readonly actual: string;
  readonly earlier: boolean;
  readonly afterPredecessor: boolean;
  readonly landingDate: string;
  readonly landingOpKey: string;
  readonly seq: string | null;
  readonly version: number | null;
  readonly changes: RebuildCommand['changes'] | null;
  readonly config: readonly string[] | null;
}

/**
 * 本周期时间轴上（计划日之后的候选里）已被改期落地的记录，及它们落地时的迟到传播命令。
 * `unsupported`：有不是调动的改期落地（离职 / 退休的迟到仍由 HR 处理）；`unrecorded`：调动没有迟到命令台账，无法还原。
 */
export async function loadLateView(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  cycle: string,
  p: string,
  candidateIds: readonly string[],
  predecessor: { readonly id: string; readonly effectiveDate: string },
): Promise<LateView | 'unsupported' | 'unrecorded'> {
  if (!candidateIds.length) return { earlier: [], later: [] };
  const planned = plannedEffectiveDate(ctx.tenantId, sql`t.record_id`, sql`t.start_date`);
  const own = sql`${business.id}::uuid`;
  const front = sql`${predecessor.id}::uuid`;
  // 没有审批事件的记录操作序号按 0 排；正在落地的 L 视为最新一次操作（与 `operationKey` 的说明一致）。
  const opKey = sql`COALESCE(${operationKey(ctx.tenantId, sql`t.record_id`)}, 0)`;
  const rows = rowsOf<LateRow>(
    await tx.execute(sql`
    SELECT t.record_id AS id, r.kind, (${planned})::text AS planned, t.start_date::text AS actual,
      (${opKey})::text AS "opKey",
      ((${planned}), ${opKey})
        < (${plannedEffectiveDate(ctx.tenantId, own, sql`${p}::date`)},
           COALESCE(${operationKey(ctx.tenantId, own)}, 9223372036854775807)) AS earlier,
      ((${planned}), ${opKey})
        > (${plannedEffectiveDate(ctx.tenantId, front, sql`${predecessor.effectiveDate}::date`)},
           COALESCE(${operationKey(ctx.tenantId, front)}, 0)) AS "afterPredecessor",
      (${plannedEffectiveDate(ctx.tenantId, own, sql`${p}::date`)})::text AS "landingDate",
      COALESCE(${operationKey(ctx.tenantId, own)}, 9223372036854775807)::text AS "landingOpKey",
      c.seq::text AS seq, c.version, c.changes, c.config
    FROM employment_timeline t
    JOIN employment_records r ON r.tenant_id=t.tenant_id AND r.employee_id=t.employee_id AND r.id=t.record_id
    LEFT JOIN LATERAL (
      SELECT q.seq, q.source_version_no AS version, q.changes, q.config FROM employment_propagation_commands q
      WHERE q.tenant_id=t.tenant_id AND q.employee_id=t.employee_id AND q.source_business_id=t.record_id
        AND q.trigger='late-execution' ORDER BY q.seq DESC LIMIT 1) c ON true
    WHERE t.tenant_id=${ctx.tenantId} AND t.employee_id=${business.employeeId} AND t.staff_id=${cycle}
      AND t.record_id=ANY(${`{${candidateIds.join(',')}}`}::uuid[]) AND t.start_date > ${planned}
    ORDER BY (${planned}), ${opKey}
  `),
  );
  if (rows.some(({ kind }) => kind !== 'transfer')) return 'unsupported';
  if (rows.some(({ seq }) => seq === null)) return 'unrecorded';
  const lates = rows.map<ViewLate & { readonly earlier: boolean }>((row) => ({
    id: row.id,
    planned: row.planned,
    opKey: BigInt(row.opKey),
    actual: row.actual,
    earlier: row.earlier,
    afterPredecessor: row.afterPredecessor,
    command: {
      seq: BigInt(row.seq!),
      sourceId: row.id,
      sourceVersionNo: row.version!,
      changes: row.changes ?? [],
      config: row.config ?? [],
    },
  }));
  const at = rows[0] && { date: rows[0].landingDate, opKey: BigInt(rows[0].landingOpKey) };
  return { earlier: lates.filter(({ earlier }) => earlier), later: lates.filter(({ earlier }) => !earlier), at };
}

const codeValues = ({ fields, customFields }: ForwardValues) =>
  new Map<string, unknown>([
    ...Object.entries(fields).map(([key, value]) => [`preset:${key}`, value] as const),
    ...Object.entries(customFields).map(([key, value]) => [`custom:${key}`, value] as const),
  ]);

/**
 * L 在如期视图里的“变动前”：原前驱的值，叠上视图里排在原前驱之后、L 之前的迟到命令结果（§6.8）。
 * 排在原前驱之前的迟到，原前驱的值已经带着它的结果，不能再叠一遍（review r1 P2-1）。
 */
export function viewBeforeOf(predecessor: ForwardValues, earlier: readonly ViewLate[]): ForwardValues {
  const fields: Record<string, unknown> = { ...predecessor.fields };
  const customFields: Record<string, unknown> = { ...predecessor.customFields };
  for (const { command } of earlier.filter(({ afterPredecessor }) => afterPredecessor))
    for (const { field, after } of command.changes) {
      if (field.startsWith('preset:')) fields[field.slice('preset:'.length)] = after;
      else if (field.startsWith('custom:')) customFields[field.slice('custom:'.length)] = after;
    }
  return { fields: fields as unknown as PresetFields, customFields: customFields as unknown as CustomFields };
}

export interface ReplayedCommand {
  readonly command: RebuildCommand;
  /** 命令的候选：视图里排在来源之后的独立业务（§6.8），按完整位置比；L 与排在它之前的迟到不是候选。 */
  readonly eligible: (id: string, date: string) => boolean;
}

/**
 * Q 在如期视图里某字段的“变动前”：沿视图从 Q 往前找第一个写过该字段的位置。
 * 普通记录（含组织调整）有完整的值，取它重建后的最终值（`viewFrom`，规划里按步骤解析）；
 * 迟到命令只在改过该字段时才有值；都没有就取 L 的结果，再取 L 的变动前。
 */
function viewPredecessorOf(
  places: readonly ViewPlace[],
  at: ViewPosition,
  field: string,
  fallback: ReadonlyMap<string, unknown>,
): { readonly viewFrom?: string; readonly value?: unknown } {
  for (const place of places.filter((item) => comparePosition(item.at, at) < 0).reverse()) {
    if (place.recordId) return { viewFrom: place.recordId };
    const hit = place.late?.command.changes.find((change) => change.field === field);
    if (hit) return { value: hit.after };
  }
  return fallback.has(field) ? { value: fallback.get(field) } : {};
}

interface ViewPlace {
  readonly at: ViewPosition;
  readonly recordId?: string;
  readonly late?: ViewLate;
}

/**
 * 视图里排在 L 之后的迟到命令（Q）：把“变动前”换成它在如期视图里的直接前驱值，`prior` 留着落地时记下的旧值，
 * 规划按它判断是否要重新匹配。`after` 不变（来源自己的值）。变动前与变动后相同的字段不再产生变化，直接去掉。
 */
export function replayedCommandsOf(
  view: LateView,
  viewBefore: ForwardValues,
  landing: RebuildCommand | undefined,
  ordinary: readonly ViewOrdinary[],
): ReplayedCommand[] {
  if (!view.later.length) return [];
  const base = codeValues(viewBefore);
  for (const { field, after } of landing?.changes ?? []) base.set(field, after);
  // 普通记录里只有排在 L 之后的才是 Q 的候选前驱；已落地的迟到按各自的计划位置另算。
  const landed = new Set([...view.earlier, ...view.later].map(({ id }) => id));
  const after = ordinary.filter((record) => !landed.has(record.id) && comparePosition(record, view.at!) > 0);
  const places: ViewPlace[] = [
    ...after.map((record) => ({ at: record, recordId: record.id })),
    ...view.later.map((late) => ({ at: { date: late.planned, opKey: late.opKey }, late })),
  ].sort((left, right) => comparePosition(left.at, right.at));
  const opKeyOf = new Map(after.map(({ id, opKey }) => [id, opKey]));
  const lateAt = new Map(view.later.map((late) => [late.id, { date: late.planned, opKey: late.opKey }]));
  const excluded = new Set(view.earlier.map(({ id }) => id));
  return view.later.flatMap((late, index) => {
    const at = { date: late.planned, opKey: late.opKey };
    const changes = late.command.changes.flatMap((change) => {
      const found = viewPredecessorOf(places, at, change.field, base);
      if (found.viewFrom) return [{ ...change, viewFrom: found.viewFrom, prior: change.before }];
      const before = 'value' in found ? found.value : change.before;
      return sameValue(before, change.after) ? [] : [{ ...change, before, prior: change.before }];
    });
    excluded.add(late.id);
    const skipped = new Set(excluded);
    if (!changes.length) return [];
    return [
      {
        command: { ...late.command, seq: LATE_COMMAND_SEQ + 1n + BigInt(index), changes, guarded: true },
        eligible: (id: string, date: string) =>
          !skipped.has(id) && comparePosition(lateAt.get(id) ?? { date, opKey: opKeyOf.get(id) ?? 0n }, at) > 0,
      },
    ];
  });
}

/** 把迟到命令（L 的与重放的 Q）挂到独立业务记录上；组织调整不是候选（DEC-943 U2）。按 `seq` 升序。 */
export function attachLateCommands(
  records: readonly RebuildRecord[],
  landing: RebuildCommand | undefined,
  replayed: readonly ReplayedCommand[],
  candidates: ReadonlySet<string>,
): RebuildRecord[] {
  return records.map((record) => {
    if (!candidates.has(record.id)) return record;
    const commands = [
      ...(landing ? [landing] : []),
      ...replayed.filter(({ eligible }) => eligible(record.id, record.date)).map(({ command }) => command),
    ];
    return commands.length
      ? { ...record, commands: [...(record.commands ?? []), ...commands], tracePropagation: true }
      : record;
  });
}

export interface Withdrawal {
  readonly value: unknown;
  readonly live: RebuildPropagated;
  /** 0 代表账本没有值来源，seq 从 1 开始。 */
  readonly boundarySeq: bigint;
  /**
   * 最早被撤回的写入之前、账本折叠出的有效来源是覆盖行（人工、派生、更早的传播等）时它的草稿：只撤回、没有命令再命中时，
   * 在途申请按它原样恢复来源（含派生规则与引用）；有效来源是策略行时为空，挂起 `live` 回到策略行。
   */
  readonly previous: FieldOriginDraft | null;
}

const overrideKinds: ReadonlySet<string> = new Set([...FIELD_ORIGIN_OVERRIDES, 'resolved']);
const propagatedKinds: ReadonlySet<string> = new Set(SOURCE_PROPAGATED_KINDS);
type Origin = typeof employmentFieldOrigins.$inferSelect & { originKind: FieldOriginKind };

/** 来源行 → 写入草稿：撤回后要把撤回前的值与来源原样恢复（review r3 P2-3）。 */
const draftOf = (row: typeof employmentFieldOrigins.$inferSelect): FieldOriginDraft => ({
  fieldCode: row.fieldCode,
  originKind: row.originKind as FieldOriginKind,
  value: row.value,
  sourceBusinessId: row.sourceBusinessId,
  sourceVersionNo: row.sourceVersionNo,
  sourceRecordId: row.sourceRecordId,
  matchBefore: row.matchBefore,
  derivationRule: row.derivationRule as OriginDerivationRule | null,
  referenceId: row.referenceId,
  refSeq: row.refSeq,
  reason: row.reason,
});

/**
 * 保留折叠前的逐笔命中关系。中间来源挂在同一载荷版本上，最后命中仍是该字段的有效写手。
 * refSeq/refKey 指向当时真正取值的来源。matchBefore 保留该笔命令在如期视图中的匹配条件。
 */
export function linkedPropagationOrigins(
  fieldCode: string,
  writes: readonly (readonly FieldOriginDraft[])[],
  boundarySeq?: bigint,
): FieldOriginDraft[] {
  return writes.flatMap((group, index) =>
    group.map((write, offset) => ({
      ...write,
      matchBefore: group[0]!.matchBefore,
      ...(index < writes.length - 1 && offset === group.length - 1 ? { key: `late:${fieldCode}:${index}` } : {}),
      ...(index > 0 ? { refKey: `late:${fieldCode}:${index - 1}` } : { refSeq: boundarySeq }),
    })),
  );
}

function withdrawalOf(
  rows: readonly Origin[],
  fieldCode: string,
  written: (row: Origin) => boolean,
): Withdrawal | undefined {
  const fold = createOriginFold<Origin>();
  const bySeq = new Map<bigint, Origin>();
  const before = new Map<bigint, Origin | null>();
  for (const row of rows) {
    if (propagatedKinds.has(row.originKind)) {
      let prior = row.refSeq === null ? fold.lastWriter(fieldCode) : (bySeq.get(row.refSeq) ?? null);
      // 连带派生与同一版本的匹配行是一笔写入，共用传播起点。
      if (
        row.refSeq === null &&
        row.originKind === 'derive-edit' &&
        prior?.originKind === 'forward-update' &&
        prior.payloadVersionId === row.payloadVersionId &&
        prior.sourceBusinessId === row.sourceBusinessId
      )
        prior = before.get(prior.seq) ?? null;
      before.set(row.seq, prior);
    }
    fold.add(row);
    bySeq.set(row.seq, row);
  }
  const live = fold.lastWriter(fieldCode);
  if (!live || !written(live)) return undefined;
  const hits: RebuildPropagationHit[] = [];
  let first = live;
  let prior = before.get(first.seq) ?? null;
  for (;;) {
    hits.push({
      sourceRecordId: first.sourceBusinessId,
      sourceVersionNo: first.sourceVersionNo,
      value: first.value,
      matchBefore: first.matchBefore,
    });
    if (!prior || !written(prior)) break;
    first = prior;
    prior = before.get(first.seq) ?? null;
  }
  const previous =
    prior && overrideKinds.has(prior.originKind)
      ? {
          ...draftOf(prior),
          ...(propagatedKinds.has(prior.originKind) ? { refSeq: before.get(prior.seq)?.seq ?? 0n } : {}),
        }
      : null;
  return {
    // 没有来源行的旧载荷只能从第一笔真实匹配取值；显式空值自身也是有效来源。
    value: prior ? prior.value : first.matchBefore,
    boundarySeq: prior?.seq ?? 0n,
    previous,
    live: {
      seq: live.seq,
      sourceId: live.sourceBusinessId,
      sourceVersionNo: live.sourceVersionNo,
      value: live.value,
      matchBefore: live.matchBefore,
      exact: true,
      hits: hits.reverse(),
    },
  };
}

/**
 * 撤回（§6.8）：从当前写手沿实际来源关系撤回 Q 的连续后缀，遇到更早的命令、人工值或其他来源即停。
 * 按原始来源行折叠（不做位置作废判定）：
 * 迟到来源的最终位置在目标之后，它的传播行在作废判定下已不算有效，但值仍在载荷里，必须能撤。
 */
export async function loadWithdrawals(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  targetIds: readonly string[],
  later: readonly ViewLate[],
): Promise<ReadonlyMap<string, ReadonlyMap<string, Withdrawal>>> {
  const result = new Map<string, Map<string, Withdrawal>>();
  if (!targetIds.length || !later.length) return result;
  const table = employmentFieldOrigins;
  const sources = new Map(later.map(({ id, command }) => [id, command.sourceVersionNo]));
  const scoped = and(eq(table.tenantId, ctx.tenantId), eq(table.employeeId, employeeId));
  const touched = await tx
    .selectDistinct({ id: table.businessId, fieldCode: table.fieldCode })
    .from(table)
    .where(
      and(
        scoped,
        inArray(table.businessId, [...targetIds]),
        inArray(table.originKind, [...propagatedKinds]),
        inArray(table.sourceBusinessId, [...sources.keys()]),
      ),
    );
  if (!touched.length) return result;
  const rows = await tx
    .select()
    .from(table)
    .where(
      and(
        scoped,
        inArray(table.businessId, [...new Set(touched.map(({ id }) => id))]),
        inArray(table.fieldCode, [...new Set(touched.map(({ fieldCode }) => fieldCode))]),
      ),
    )
    .orderBy(table.seq);
  const byField = new Map<string, Origin[]>();
  for (const row of rows) {
    const key = `${row.businessId}/${row.fieldCode}`;
    let own = byField.get(key);
    if (!own) byField.set(key, (own = []));
    own.push(row as Origin);
  }
  for (const { id, fieldCode } of touched) {
    const own = byField.get(`${id}/${fieldCode}`) ?? [];
    const withdrawal = withdrawalOf(
      own,
      fieldCode,
      ({ originKind, sourceBusinessId, sourceVersionNo }) =>
        propagatedKinds.has(originKind) &&
        sourceBusinessId !== null &&
        sources.get(sourceBusinessId) === sourceVersionNo,
    );
    if (!withdrawal) continue;
    const mine = result.get(id) ?? new Map<string, Withdrawal>();
    mine.set(fieldCode, withdrawal);
    result.set(id, mine);
  }
  return result;
}

/**
 * 在途申请的重放链：与已落地目标同一份视图命令，字段码去掉 `preset:` 前缀（在途传播用字段名）。
 * 候选与首次匹配同一比较：在途申请的（计划日，操作序号）排在这条迟到之后才重放；同日先提交的在途申请排在后落地的迟到之前，
 * 不能重放它（review r3 P2-1）。
 * 以普通记录为前驱的字段，“变动前”取该记录重建后的最终值（规划步骤）。
 */
export function inflightReplaysOf(
  view: LateView,
  replayed: readonly ReplayedCommand[],
  steps: readonly { readonly id: string; readonly values: ReadonlyMap<string, unknown> }[],
): LateReplay[] {
  const lateById = new Map(view.later.map((late) => [late.id, late]));
  const finals = new Map(steps.map(({ id, values }) => [id, values]));
  return replayed.map(({ command }) => {
    const { planned, actual, opKey } = lateById.get(command.sourceId)!;
    return {
      id: command.sourceId,
      planned,
      actual,
      versionNo: command.sourceVersionNo,
      eligible: (at) => comparePosition(at, { date: planned, opKey }) > 0,
      changes: command.changes.map(({ field, before, after, prior, viewFrom }) => ({
        field: field.replace(/^preset:/, ''),
        before: (viewFrom ? (finals.get(viewFrom)?.get(field) ?? null) : before) as ForwardFieldChange['before'],
        after: after as ForwardFieldChange['after'],
        prior,
      })),
    };
  });
}

/** 重放的后落地迟到各自的审计上下文：每条被它替换的记录按它自己的计划 / 实际日期记一条（§6.8）。 */
export function replayAuditsOf(view: LateView): Map<string, LateAuditContext> {
  return new Map(
    view.later.map(({ id, planned, actual }) => [
      id,
      { sourceBusinessId: id, plannedEffectiveDate: planned, actualEffectiveDate: actual, skips: [] },
    ]),
  );
}
