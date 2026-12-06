import { resolveCycleEmployType, type EmployType } from './employ-type.js';
import type { FieldOriginKind, OriginDerivationRule } from './field-origins.js';

interface RebuildField {
  readonly fieldCode: string;
  readonly originKind: Extract<FieldOriginKind, 'inherit' | 'copy' | 'resolved'>;
  readonly sourceRecordId: string | null;
}

/** F-036 §6.5.3：当前有效来源行是派生类（derive / derive-edit / sequence-sync）的派生字段。 */
export interface RebuildDerived {
  readonly fieldCode: string;
  readonly rule: OriginDerivationRule;
  /** 引用字段编码：序列按 postId / positionId，直线经理按 departmentId / positionId。 */
  readonly refField: string;
  /** 当前派生类来源行依据的引用；折叠后的引用与它相同时，字段保持当前值。 */
  readonly currentRef: string | null;
}

/**
 * §6.5.2 第 2 步要在这条记录上重放的普通传播命令（`trigger` 不是 `late-execution`）：API 层已判完来源仍有效
 * （没删除、同周期、仍排在目标之前、`source_point` 等于来源位置）、命令创建在目标之后。
 * `changes` 是命令发出时（`source_version_no` 那一版）记下的前后值，来源不在重建范围内时前后值就是它。
 */
export interface RebuildCommand {
  readonly seq: bigint;
  readonly sourceId: string;
  readonly sourceVersionNo: number;
  readonly changes: readonly { readonly field: string; readonly before: unknown; readonly after: unknown }[];
  readonly config: readonly string[];
}

export interface RebuildRecord {
  readonly id: string;
  readonly date: string;
  readonly to: string | null;
  /** 库中当前值（载荷）；`changes` 按它比。 */
  readonly values: ReadonlyMap<string, unknown>;
  /** 按 `seq` 升序。 */
  readonly commands?: readonly RebuildCommand[];
  /** 当前有效的人工覆盖行（含 `retain`）的 `seq`：它比命令新时，命令不得盖掉这个值（§6.5.2 第 2 步、§6.7）。 */
  readonly pinned?: ReadonlyMap<string, bigint>;
  /** §6.5.2 第 1 步：有作废传播行的字段，从作废判定后仍有效的覆盖行取起点值。 */
  readonly kept?: ReadonlyMap<string, unknown>;
  readonly fields: readonly RebuildField[];
  readonly derived?: readonly RebuildDerived[];
}

/** 一次派生取值：锚点命中用锚点值，没命中按重建当刻的配置读；`null` 表示该规则没有产出。 */
export interface RebuildDerivation {
  readonly recordId: string;
  readonly fieldCode: string;
  readonly rule: OriginDerivationRule;
  readonly referenceId: string;
}
export type RebuildDerivationResult = { readonly value: string | null } | null;
export type RebuildDerivations = ReadonlyMap<string, RebuildDerivationResult>;

export const rebuildDerivationKey = ({ recordId, fieldCode, rule, referenceId }: RebuildDerivation) =>
  JSON.stringify([recordId, fieldCode, rule, referenceId.toLowerCase()]);

export interface RebuildFact {
  readonly fieldCode: string;
  readonly value: string;
  readonly date: string;
  readonly window?: { readonly targetId: string; readonly from: string; readonly to: string | null };
}

type RejectReason = 'REFERENCE_UNAVAILABLE' | 'REPORTING_CYCLE';
export type RebuildFactResult = true | RejectReason;
export type RebuildFacts = ReadonlyMap<string, RebuildFactResult>;

export const rebuildFactKey = ({ fieldCode, value, date, window }: RebuildFact) =>
  JSON.stringify([fieldCode, value, date, window?.targetId, window?.from, window?.to]);

const referenceFields = new Set([
  'preset:departmentId',
  'preset:positionId',
  'preset:postId',
  'preset:levelId',
  'preset:gradeId',
  'preset:sequenceId',
  'preset:professionalLineId',
  'preset:directManagerId',
  'preset:dottedManagerId',
]);

export interface RebuildStep {
  readonly id: string;
  readonly values: ReadonlyMap<string, unknown>;
  readonly origins: readonly (Omit<RebuildField, 'originKind'> & {
    readonly originKind: RebuildField['originKind'] | 'derive' | 'forward-update';
    readonly value: unknown;
    readonly derivationRule?: OriginDerivationRule;
    readonly referenceId?: string;
    readonly sourceVersionNo?: number;
    readonly matchBefore?: unknown;
  })[];
  readonly changes: readonly string[];
  readonly skipped: readonly { readonly field: string; readonly reason: RejectReason }[];
}

const same = (left: unknown, right: unknown) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

interface DerivedContext {
  readonly record: RebuildRecord;
  readonly values: ReadonlyMap<string, unknown>;
  readonly write: (fieldCode: string, value: unknown) => void;
  readonly origins: RebuildStep['origins'][number][];
  readonly derive: RebuildDerivation[];
  readonly derivations: RebuildDerivations;
  readonly accepted: (fieldCode: string, value: unknown, changed: boolean) => boolean;
}

function anchoredByCommand(record: RebuildRecord, field: RebuildDerived, referenceId: string) {
  return (record.commands ?? []).some(({ changes }) => {
    const reference = changes.find(({ field: code }) => code === field.refField);
    const derived = changes.find(({ field: code }) => code === field.fieldCode);
    return (
      reference !== undefined &&
      derived !== undefined &&
      String(reference.after).toLowerCase() === referenceId.toLowerCase() &&
      same(record.values.get(field.fieldCode), derived.after)
    );
  });
}

/** 一个派生字段：折叠后的引用没变保持；锚点没命中记下待取；规则没产出保持；取到值先过目标级拒绝再写。 */
function planDerived(
  field: RebuildDerived,
  { record, values, write, origins, derive, derivations, accepted }: DerivedContext,
) {
  const referenceId = values.get(field.refField);
  if (typeof referenceId !== 'string' || referenceId.toLowerCase() === field.currentRef?.toLowerCase()) return;
  // §6.5.3：引用是被传播命令改的，派生值已随同一条命令写下（传播当时的锚点）：沿用，不按落地当日重取。
  if (anchoredByCommand(record, field, referenceId)) return;
  const request = { recordId: record.id, fieldCode: field.fieldCode, rule: field.rule, referenceId };
  const found = derivations.get(rebuildDerivationKey(request));
  if (found === undefined) {
    derive.push(request);
    return;
  }
  if (found === null) return;
  const changed = !same(record.values.get(field.fieldCode), found.value);
  if (!accepted(field.fieldCode, found.value, changed)) return;
  write(field.fieldCode, found.value);
  origins.push({
    fieldCode: field.fieldCode,
    originKind: 'derive',
    sourceRecordId: null,
    value: found.value,
    derivationRule: field.rule,
    referenceId,
  });
}

const DEPARTMENT = 'preset:departmentId';
const POSITION = 'preset:positionId';

/**
 * DEC-078 / DEC-120 特殊规则②，与 API 层 `skipsWholeRecord`（forward-rules.ts）同口径；领域层不能引用 API 层，
 * 所以按命令记下的变更集还原：命令里出现的部门、职位就是发出命令时变了的字段。
 */
function skipsWholeRecord(command: RebuildCommand, values: ReadonlyMap<string, unknown>) {
  const department = command.changes.find(({ field }) => field === DEPARTMENT);
  const position = command.changes.find(({ field }) => field === POSITION);
  if (!department || !position) return false;
  return !(same(values.get(DEPARTMENT), department.before) && same(values.get(POSITION), position.before));
}

interface ReplayContext {
  readonly record: RebuildRecord;
  readonly values: ReadonlyMap<string, unknown>;
  readonly write: (fieldCode: string, value: unknown) => void;
  readonly origins: RebuildStep['origins'][number][];
  readonly accepted: (fieldCode: string, value: unknown, changed: boolean) => boolean;
}

/**
 * §6.5.2 第 2 步：先整条跳过，再逐字段按“此刻的值等于变动前值”匹配，最后过目标级拒绝规则才写。
 * 派生字段（序列、直线经理的来源）留给 §6.5.3；比命令新的人工值（含 `retain`）不被命令盖掉。
 */
function replayCommands({ record, values, write, origins, accepted }: ReplayContext) {
  const derived = new Set((record.derived ?? []).map(({ fieldCode }) => fieldCode));
  for (const command of record.commands ?? []) {
    if (skipsWholeRecord(command, values)) continue;
    const matched = command.changes.filter(({ field, before }) => {
      const pin = record.pinned?.get(field);
      return (
        command.config.includes(field) &&
        !derived.has(field) &&
        !(pin !== undefined && pin > command.seq) &&
        same(values.get(field), before)
      );
    });
    for (const { field, before, after } of matched) {
      const changed = !same(record.values.get(field), after);
      if (!accepted(field, after, changed)) continue;
      write(field, after);
      if (changed)
        origins.push({
          fieldCode: field,
          originKind: 'forward-update',
          sourceRecordId: command.sourceId,
          sourceVersionNo: command.sourceVersionNo,
          matchBefore: before,
          value: after,
        });
    }
  }
}

/** F-036 §6.3：按最终位置单遍求值。遇到第一条缺事实的记录，返回它需要的全部事实键。 */
export function planLateRebuild(
  records: readonly RebuildRecord[],
  firstPredecessor: { readonly id: string; readonly values: ReadonlyMap<string, unknown> },
  landingId: string,
  facts: RebuildFacts,
  pendingCycleEmployType?: EmployType,
  derivations: RebuildDerivations = new Map(),
):
  | { readonly missing: readonly RebuildFact[]; readonly derive: readonly RebuildDerivation[] }
  | { readonly steps: readonly RebuildStep[] } {
  let previous = firstPredecessor;
  const steps: RebuildStep[] = [];
  for (const record of records) {
    const values = new Map(record.values);
    const origins: RebuildStep['origins'][number][] = [];
    const changes: string[] = [];
    const skipped: RebuildStep['skipped'][number][] = [];
    const missing: RebuildFact[] = [];
    const derive: RebuildDerivation[] = [];
    // 写入后的值与库中值不同才算改写：起点值、继承与派生先后写同一字段时以最后一次为准。
    const write = (fieldCode: string, value: unknown) => {
      values.set(fieldCode, value);
      const listed = changes.indexOf(fieldCode);
      const changed = !same(record.values.get(fieldCode), value);
      if (changed && listed < 0) changes.push(fieldCode);
      if (!changed && listed >= 0) changes.splice(listed, 1);
    };
    // 引用字段换成与库中不同的值，先过目标级拒绝规则（§6.5.2）；返回 true 才写。
    const accepted = (fieldCode: string, value: unknown, changed: boolean) => {
      if (!changed || record.id === landingId || typeof value !== 'string' || !referenceFields.has(fieldCode))
        return true;
      const fact: RebuildFact = {
        fieldCode,
        value,
        date: record.date,
        ...(fieldCode === 'preset:directManagerId' && record.to !== record.date
          ? { window: { targetId: record.id, from: record.date, to: record.to } }
          : {}),
      };
      const result = facts.get(rebuildFactKey(fact));
      if (result === undefined) missing.push(fact);
      else if (result !== true) {
        // 起点复制和命令重放可能先后撞上同一个被拒字段：回执里只记一次。
        const field = fieldCode.slice('preset:'.length);
        if (!skipped.some((item) => item.field === field && item.reason === result))
          skipped.push({ field, reason: result });
      }
      return result === true;
    };
    for (const [fieldCode, value] of record.kept ?? [])
      if (accepted(fieldCode, value, !same(record.values.get(fieldCode), value))) write(fieldCode, value);
    for (const field of record.fields) {
      const { fieldCode } = field;
      const value = previous.values.get(fieldCode) ?? null;
      const changed = !same(record.values.get(fieldCode), value);
      if (!accepted(fieldCode, value, changed)) continue;
      if (changed) write(fieldCode, value);
      if (changed || field.sourceRecordId !== previous.id)
        origins.push({
          ...field,
          value,
          sourceRecordId: previous.id,
        });
    }
    replayCommands({ record, values, write, origins, accepted });
    // §6.5.3：派生字段最后算，用折叠后的引用；引用没变就保持，不读配置也不记锚点。L 与目标同一规则。
    const context = { record, values, write, origins, derive, derivations, accepted };
    for (const field of record.derived ?? []) planDerived(field, context);
    if (missing.length || derive.length) return { missing, derive };
    if (record.id === landingId && pendingCycleEmployType !== undefined) {
      // §6.5.1：系统派生值进入本轮结果，供后续复制，不生成普通继承来源。
      const predecessorType = previous.values.get('preset:employType') as EmployType | null | undefined;
      values.set('preset:employType', resolveCycleEmployType(predecessorType, pendingCycleEmployType));
    }
    const step = { id: record.id, values, origins, changes, skipped };
    steps.push(step);
    previous = step;
  }
  return { steps };
}
