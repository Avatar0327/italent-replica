import { and, employmentFieldOrigins, eq, inArray, sql, type Tx } from '@italent/db';
import {
  effectiveOrigin,
  foldFieldOrigins,
  type FieldOriginKind,
  type RebuildCommand,
  type RebuildPropagated,
  type RebuildRecord,
} from '@italent/domain';
import { LATE_COMMAND_SEQ, type LateAuditContext, type LateReplay } from './late-forward.js';
import { MANUAL_KINDS } from './late-rebuild-commands.js';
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
  /** 时间轴上的实际生效日。 */
  readonly actual: string;
  readonly command: RebuildCommand;
}
export interface LateView {
  readonly earlier: readonly ViewLate[];
  readonly later: readonly ViewLate[];
}

interface LateRow {
  readonly id: string;
  readonly kind: string;
  readonly planned: string;
  readonly actual: string;
  readonly earlier: boolean;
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
): Promise<LateView | 'unsupported' | 'unrecorded'> {
  if (!candidateIds.length) return { earlier: [], later: [] };
  const planned = plannedEffectiveDate(ctx.tenantId, sql`t.record_id`, sql`t.start_date`);
  const own = sql`${business.id}::uuid`;
  const rows = rowsOf<LateRow>(
    await tx.execute(sql`
    SELECT t.record_id AS id, r.kind, (${planned})::text AS planned, t.start_date::text AS actual,
      ((${planned}), ${operationKey(ctx.tenantId, sql`t.record_id`)})
        < (${plannedEffectiveDate(ctx.tenantId, own, sql`${p}::date`)}, ${operationKey(ctx.tenantId, own)}) AS earlier,
      c.seq::text AS seq, c.version, c.changes, c.config
    FROM employment_timeline t
    JOIN employment_records r ON r.tenant_id=t.tenant_id AND r.employee_id=t.employee_id AND r.id=t.record_id
    LEFT JOIN LATERAL (
      SELECT q.seq, q.source_version_no AS version, q.changes, q.config FROM employment_propagation_commands q
      WHERE q.tenant_id=t.tenant_id AND q.employee_id=t.employee_id AND q.source_business_id=t.record_id
        AND q.trigger='late-execution' ORDER BY q.seq DESC LIMIT 1) c ON true
    WHERE t.tenant_id=${ctx.tenantId} AND t.employee_id=${business.employeeId} AND t.staff_id=${cycle}
      AND t.record_id=ANY(${`{${candidateIds.join(',')}}`}::uuid[]) AND t.start_date > ${planned}
    ORDER BY (${planned}), ${operationKey(ctx.tenantId, sql`t.record_id`)}
  `),
  );
  if (rows.some(({ kind }) => kind !== 'transfer')) return 'unsupported';
  if (rows.some(({ seq }) => seq === null)) return 'unrecorded';
  const lates = rows.map<ViewLate & { readonly earlier: boolean }>((row) => ({
    id: row.id,
    planned: row.planned,
    actual: row.actual,
    earlier: row.earlier,
    command: {
      seq: BigInt(row.seq!),
      sourceId: row.id,
      sourceVersionNo: row.version!,
      changes: row.changes ?? [],
      config: row.config ?? [],
    },
  }));
  return { earlier: lates.filter(({ earlier }) => earlier), later: lates.filter(({ earlier }) => !earlier) };
}

const same = (left: unknown, right: unknown) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

const codeValues = ({ fields, customFields }: ForwardValues) =>
  new Map<string, unknown>([
    ...Object.entries(fields).map(([key, value]) => [`preset:${key}`, value] as const),
    ...Object.entries(customFields).map(([key, value]) => [`custom:${key}`, value] as const),
  ]);

/** L 在如期视图里的“变动前”：原前驱的值，叠上视图里排在 L 之前的迟到命令的结果（§6.8）。 */
export function viewBeforeOf(predecessor: ForwardValues, earlier: readonly ViewLate[]): ForwardValues {
  const fields: Record<string, unknown> = { ...predecessor.fields };
  const customFields: Record<string, unknown> = { ...predecessor.customFields };
  for (const { command } of earlier)
    for (const { field, after } of command.changes) {
      if (field.startsWith('preset:')) fields[field.slice('preset:'.length)] = after;
      else if (field.startsWith('custom:')) customFields[field.slice('custom:'.length)] = after;
    }
  return { fields: fields as unknown as PresetFields, customFields: customFields as unknown as CustomFields };
}

export interface ReplayedCommand {
  readonly command: RebuildCommand;
  /** 命令的候选：视图里排在来源之后的独立业务（§6.8）；L 与排在它之前的迟到不是候选。 */
  readonly eligible: (id: string, date: string) => boolean;
}

/**
 * 视图里排在 L 之后的迟到命令（Q）：把“变动前”换成加进 L 之后的视图前驱值，`prior` 留着落地时记下的旧值，
 * 规划按它判断是否要重新匹配。`after` 不变（来源自己的值）。变动前与变动后相同的字段不再产生变化，直接去掉。
 */
export function replayedCommandsOf(
  view: LateView,
  viewBefore: ForwardValues,
  landing: RebuildCommand | undefined,
): ReplayedCommand[] {
  const state = codeValues(viewBefore);
  for (const { field, after } of landing?.changes ?? []) state.set(field, after);
  const excluded = new Set(view.earlier.map(({ id }) => id));
  return view.later.flatMap((late, index) => {
    const changes = late.command.changes.flatMap((change) => {
      const before = state.has(change.field) ? state.get(change.field) : change.before;
      state.set(change.field, change.after);
      return same(before, change.after) ? [] : [{ ...change, before, prior: change.before }];
    });
    excluded.add(late.id);
    const skipped = new Set(excluded);
    if (!changes.length) return [];
    return [
      {
        command: { ...late.command, seq: LATE_COMMAND_SEQ + 1n + BigInt(index), changes, guarded: true },
        eligible: (id: string, date: string) => !skipped.has(id) && date >= late.planned,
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
    return commands.length ? { ...record, commands: [...(record.commands ?? []), ...commands] } : record;
  });
}

export interface Withdrawal {
  readonly value: unknown;
  readonly live: RebuildPropagated;
}

/** 值匹配提前停：这些来源行类型写下的值才是“变动前”的依据（复制 / 继承不是）。 */
// 函数而非模块常量：与 late-rebuild-commands 有循环依赖，模块求值时 MANUAL_KINDS 可能还没初始化。
const isOverrideKind = (kind: string) => kind === 'forward-update' || MANUAL_KINDS.has(kind);

/**
 * 撤回（§6.8）：目标某字段当前最后写手是视图里排在 L 之后的迟到命令写的 forward-update，沿 `match_before`
 * 回到那几次连续写入之前的值；最后写手是人工或别的来源的字段不撤回。按原始来源行折叠（不做位置作废判定）：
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
  const sources = new Set(later.map(({ id }) => id));
  const scoped = and(eq(table.tenantId, ctx.tenantId), eq(table.employeeId, employeeId));
  const touched = await tx
    .selectDistinct({ id: table.businessId, fieldCode: table.fieldCode })
    .from(table)
    .where(
      and(
        scoped,
        inArray(table.businessId, [...targetIds]),
        eq(table.originKind, 'forward-update'),
        inArray(table.sourceBusinessId, [...sources]),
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
  const byBusiness = new Map<string, typeof rows>();
  for (const row of rows) byBusiness.set(row.businessId, [...(byBusiness.get(row.businessId) ?? []), row]);
  for (const { id, fieldCode } of touched) {
    const own = (byBusiness.get(id) ?? []).filter((row) => row.fieldCode === fieldCode);
    const state = foldFieldOrigins(own.map((row) => ({ ...row, originKind: row.originKind as FieldOriginKind })));
    const writer = effectiveOrigin(state.get(fieldCode)!).lastWriter;
    const written = (row: { originKind: string; sourceBusinessId: string | null }) =>
      row.originKind === 'forward-update' && row.sourceBusinessId !== null && sources.has(row.sourceBusinessId);
    if (!writer || !written(writer)) continue;
    let current = own.find((row) => row.seq === writer.seq)!;
    for (;;) {
      const previous = own.filter((row) => row.seq < current.seq && isOverrideKind(row.originKind)).at(-1);
      if (!previous || !written(previous) || !same(previous.value, current.matchBefore)) break;
      current = previous;
    }
    const live = own.find((row) => row.seq === writer.seq)!;
    const mine = result.get(id) ?? new Map<string, Withdrawal>();
    mine.set(fieldCode, {
      value: current.matchBefore ?? null,
      live: {
        seq: live.seq,
        sourceId: live.sourceBusinessId,
        sourceVersionNo: live.sourceVersionNo,
        value: live.value,
        matchBefore: live.matchBefore ?? null,
        exact: true,
      },
    });
    result.set(id, mine);
  }
  return result;
}

/** 在途申请的重放链：与已落地目标同一份视图命令，字段码去掉 `preset:` 前缀（在途传播用字段名）。 */
export function inflightReplaysOf(view: LateView, replayed: readonly ReplayedCommand[]): LateReplay[] {
  const lateById = new Map(view.later.map((late) => [late.id, late]));
  return replayed.map(({ command }) => {
    const { planned, actual } = lateById.get(command.sourceId)!;
    return {
      id: command.sourceId,
      planned,
      actual,
      eligible: (date) => date >= planned,
      changes: command.changes.map(({ field, before, after }) => ({
        field: field.replace(/^preset:/, ''),
        before: before as ForwardFieldChange['before'],
        after: after as ForwardFieldChange['after'],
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
