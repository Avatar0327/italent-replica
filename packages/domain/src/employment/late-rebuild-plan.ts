import { resolveCycleEmployType, type EmployType } from './employ-type.js';
import { FORM_DEPENDENCY_RESET, type FieldOriginKind, type OriginDerivationRule } from './field-origins.js';

interface RebuildField {
  readonly fieldCode: string;
  readonly originKind: Extract<FieldOriginKind, 'inherit' | 'copy' | 'resolved'>;
  readonly sourceRecordId: string | null;
  /** 重继承时要结束取值效力的旧同值确认行的 seq（DEC-975）：先追加 fallback 重置行，再记新的继承行，旧行留作历史。 */
  readonly suspend?: bigint;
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
  readonly changes: readonly {
    readonly field: string;
    readonly before: unknown;
    readonly after: unknown;
    /** 来源在重建集合里、且这是它对该字段的第一次编辑：`before` 是来源重建前的起点，要换成重建后的起点（§6.5.2 镜像）。 */
    readonly fromStart?: boolean;
    /** 重放保护（§6.8）：台账里记下的“变动前”；与现在的 `before` 不同说明前驱因迟到插入变了，要重新匹配。 */
    readonly prior?: unknown;
    /** 如期视图里直接前驱是某条普通记录（§6.8）：“变动前”取它重建后的最终值，按步骤解析。 */
    readonly viewFrom?: string;
  }[];
  readonly config: readonly string[];
  /** §6.8 之后落地的迟到命令：只在“前驱变了、字段已撤回或已被本轮改写”时才重新匹配，其余字段保持库中结果。 */
  readonly guarded?: boolean;
}

/** 状态传播命令：按它记下的起点和区间上界独立入选（§6.5.2 第 2 步），`sourceId` 是写入来源行时指向的来源业务。 */
export interface StatusCommand {
  readonly seq: bigint;
  readonly sourceId: string;
  readonly from: number;
  readonly to: number;
}

/**
 * 目标当前有效的“传播结果”覆盖行（forward-update，且来源命令仍在重放集合里）：它不是起点，重建要从底值重新匹配命令。
 * `base` 是它之下仍有效的人工覆盖行，有就从它的值起步，没有就复制最终前驱。
 */
export interface RebuildPropagated {
  readonly seq: bigint;
  readonly sourceId: string | null;
  readonly sourceVersionNo: number | null;
  readonly value: unknown;
  /** 它登记时匹配到的变动前值（§6.8）：`exact` 时重放结果与它也要一致才算同一条传播结果。 */
  readonly matchBefore?: unknown;
  readonly exact?: boolean;
  /** §6.8：当前有效结果由这些命中依次产生，按如期视图顺序。 */
  readonly hits?: readonly RebuildPropagationHit[];
  /** 它之下仍有效的人工覆盖行：重建起点取它的值，不再被传播结果遮住时要把它重新登记为有效来源。 */
  readonly base?: { readonly kind: FieldOriginKind; readonly value: unknown; readonly seq: bigint };
}

export interface RebuildPropagationHit {
  readonly sourceRecordId: string | null;
  readonly sourceVersionNo: number | null;
  readonly matchBefore: unknown;
  readonly value: unknown;
}

export interface RebuildRecord {
  readonly id: string;
  readonly date: string;
  readonly to: string | null;
  /** 库中当前值（载荷）；`changes` 按它比。 */
  readonly values: ReadonlyMap<string, unknown>;
  /** 按 `seq` 升序。 */
  readonly commands?: readonly RebuildCommand[];
  /** S6′ 的独立业务须保留折叠前的命中关系，供下一次迟到撤回。 */
  readonly tracePropagation?: boolean;
  /** 当前有效的人工覆盖行（含 `retain`）的 `seq`：它比命令新时，命令不得盖掉这个值（§6.5.2 第 2 步、§6.7）。 */
  readonly pinned?: ReadonlyMap<string, bigint>;
  /** §6.5.2 第 1 步：有作废传播行的字段，从作废判定后仍有效的覆盖行取起点值。 */
  readonly kept?: ReadonlyMap<string, unknown>;
  readonly propagated?: ReadonlyMap<string, RebuildPropagated>;
  readonly fields: readonly RebuildField[];
  readonly derived?: readonly RebuildDerived[];
  /** 库中当前人员状态与要重放的状态传播命令（按 `seq` 升序）；落地记录不带。入职状态不参与，保留目标自己的值。 */
  readonly employeeStatus?: number;
  readonly statusCommands?: readonly StatusCommand[];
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
    readonly originKind: FieldOriginKind;
    readonly value?: unknown;
    readonly refSeq?: bigint;
    readonly reason?: string;
    readonly derivationRule?: OriginDerivationRule;
    readonly referenceId?: string;
    readonly sourceVersionNo?: number;
    readonly matchBefore?: unknown;
  })[];
  readonly changes: readonly string[];
  readonly propagation?: ReadonlyMap<string, readonly RebuildPropagationHit[]>;
  readonly skipped: readonly { readonly field: string; readonly reason: RejectReason }[];
  /** 重放状态传播后与库中不同的人员状态；没变就缺省。 */
  readonly employeeStatus?: number;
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

/** 一个派生字段：折叠后的引用没变保持；锚点没命中记下待取；规则没产出保持；取到值先过目标级拒绝再写。 */
function planDerived(
  field: RebuildDerived,
  { record, values, write, origins, derive, derivations, accepted }: DerivedContext,
) {
  const referenceId = values.get(field.refField);
  if (typeof referenceId !== 'string' || referenceId.toLowerCase() === field.currentRef?.toLowerCase()) return;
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
 * 所以按命令记下的变更集还原：命令里部门、职位都真正变了（镜像之后前后不同）才算“同时变化”，
 * 镜像已把其中一项撤销的命令不整条跳过，其余字段仍逐个匹配。
 */
function skipsWholeRecord(command: RebuildCommand, values: ReadonlyMap<string, unknown>) {
  const department = command.changes.find(({ field }) => field === DEPARTMENT);
  const position = command.changes.find(({ field }) => field === POSITION);
  if (!department || !position || same(department.before, department.after) || same(position.before, position.after))
    return false;
  return !(same(values.get(DEPARTMENT), department.before) && same(values.get(POSITION), position.before));
}

interface ReplayContext {
  readonly record: RebuildRecord;
  readonly values: ReadonlyMap<string, unknown>;
  readonly write: (fieldCode: string, value: unknown) => void;
  readonly origins: RebuildStep['origins'][number][];
  readonly accepted: (fieldCode: string, value: unknown, changed: boolean) => boolean;
  /** 来源在重建集合里时，来源重建后的前驱值（§6.5.2 镜像）。 */
  readonly mirror: (command: RebuildCommand) => RebuildCommand;
  /** 起点复制被目标级拒绝的字段：保持库中值与旧来源，不重放命令、不撤回传播、不记来源行（§6.5.2）。 */
  readonly frozen: ReadonlySet<string>;
  readonly propagation?: Map<string, readonly RebuildPropagationHit[]>;
}

interface Chain {
  readonly start: unknown;
  readonly rejected: boolean;
  readonly hits: RebuildPropagationHit[];
}

export function samePropagationHits(left: readonly RebuildPropagationHit[], right: readonly RebuildPropagationHit[]) {
  return (
    left.length === right.length &&
    left.every((hit, index) => {
      const other = right[index]!;
      return (
        hit.sourceRecordId === other.sourceRecordId &&
        hit.sourceVersionNo === other.sourceVersionNo &&
        same(hit.matchBefore, other.matchBefore) &&
        same(hit.value, other.value)
      );
    })
  );
}

/** 重放链收敛后，覆盖行与库中仍有效的传播结果行比：来源、版本、值都相同就不重复登记。 */
function sameAsLive(live: RebuildPropagated | undefined, value: unknown, hits: readonly RebuildPropagationHit[]) {
  const last = hits.at(-1);
  return (
    live !== undefined &&
    same(live.value, value) &&
    (last === undefined ||
      (live.sourceId === last.sourceRecordId &&
        live.sourceVersionNo === last.sourceVersionNo &&
        (!live.exact || same(live.matchBefore, last.matchBefore)) &&
        (!live.hits || samePropagationHits(live.hits, hits))))
  );
}

/** 库中仍有效的传播结果行不再成立：有人工底值就重新登记它，没有就用重置行清掉这条覆盖（§6.5.2 第 2 步）。 */
function dropStalePropagation(
  fieldCode: string,
  live: RebuildPropagated,
  origins: RebuildStep['origins'][number][],
  reset: string[],
) {
  const { base } = live;
  if (base) {
    origins.push({ fieldCode, originKind: base.kind, sourceRecordId: null, value: base.value });
    return;
  }
  // 没有人工底值：重置行只清掉覆盖，有效来源回落到继承 / 复制行，它记的值可能是旧前驱的，要由调用方补一条当前值的行。
  reset.push(fieldCode);
  origins.push({
    fieldCode,
    originKind: 'fallback',
    sourceRecordId: null,
    refSeq: live.seq,
    reason: FORM_DEPENDENCY_RESET,
  });
}

/**
 * §6.5.2 第 2 步：先整条跳过，再逐字段按“此刻的值等于变动前值”匹配，每个字段的命令链收敛成一次结果：
 * 链上任一步被目标级拒绝，该字段恢复库中当前值、不留中间来源行；否则只在起点到终值有净变化（或需要取代
 * 库中已不成立的传播结果行）时登记一条以最后命中命令为来源的 forward-update。库中本来就是同一条传播结果
 * （来源、版本、值都相同）不重复登记。派生字段留给 §6.5.3；比命令新的人工值（含 `retain`）不被命令盖掉。
 */
function replayCommands({
  record,
  values,
  write,
  origins,
  accepted,
  mirror,
  frozen,
  propagation,
}: ReplayContext): readonly string[] {
  const reset: string[] = [];
  const derived = new Set((record.derived ?? []).map(({ fieldCode }) => fieldCode));
  const chains = new Map<string, Chain>();
  for (const original of record.commands ?? []) {
    const command = mirror(original);
    if (skipsWholeRecord(command, values)) continue;
    for (const { field, before, after, prior } of command.changes) {
      const chain = chains.get(field);
      const pin = record.pinned?.get(field);
      // 迟到后落地命令的重新匹配条件（§6.8）：前驱值变了、字段被撤回过、或本轮已被别的命令改写。
      const stale = command.guarded && !(!same(prior, before) || record.propagated?.has(field) || chain);
      const matches =
        !stale &&
        !frozen.has(field) &&
        !chain?.rejected &&
        command.config.includes(field) &&
        !derived.has(field) &&
        !(pin !== undefined && pin > command.seq) &&
        same(values.get(field), before);
      if (!matches) continue;
      const start = chain ? chain.start : values.get(field);
      if (!accepted(field, after, !same(record.values.get(field), after))) {
        chains.set(field, { start, rejected: true, hits: [] });
        continue;
      }
      const hits = chain?.hits ?? [];
      hits.push({
        sourceRecordId: command.sourceId,
        sourceVersionNo: command.sourceVersionNo,
        matchBefore: before,
        value: after,
      });
      chains.set(field, { start, rejected: false, hits });
      write(field, after);
    }
  }
  for (const [field, chain] of chains) settleChain(field, chain, record, values, write, origins, reset, propagation);
  // 库中有仍有效的传播结果、重放没有命中的字段：依据已不成立。值相同也要撤回（只写必要的来源行），
  // 否则优先级更高的旧传播仍是有效来源，后续删除判定会继续按它的依赖处理（§6.5.2 第 2 步）。
  for (const [field, live] of record.propagated ?? [])
    if (!chains.has(field) && !frozen.has(field)) dropStalePropagation(field, live, origins, reset);
  return reset;
}

/** 撤回某字段在本次重建里已排的来源行（只有起点复制暂记的行）。 */
function dropFieldOrigins(field: string, origins: RebuildStep['origins'][number][]) {
  for (let index = origins.length - 1; index >= 0; index -= 1)
    if (origins[index]!.fieldCode === field) origins.splice(index, 1);
}

function settleChain(
  field: string,
  chain: Chain,
  record: RebuildRecord,
  values: ReadonlyMap<string, unknown>,
  write: ReplayContext['write'],
  origins: RebuildStep['origins'][number][],
  reset: string[],
  propagation: ReplayContext['propagation'],
) {
  if (chain.rejected) {
    // 恢复库中当前值，并撤回这个字段在本次重建里已排的来源行（起点复制行等）。
    write(field, record.values.get(field));
    dropFieldOrigins(field, origins);
    return;
  }
  const final = values.get(field);
  const live = record.propagated?.get(field);
  // 末条命令仍是库中同一条传播结果（来源、版本、值都没变）：不论链有没有回到起点，都零写入。
  // 起点复制暂记的复制行（前驱换了、值没变也会记）一并丢掉：库中的传播结果优先级更高，有效来源不变。
  if (sameAsLive(live, final, chain.hits)) {
    dropFieldOrigins(field, origins);
    return;
  }
  if (!same(final, chain.start)) {
    const hit = chain.hits.at(-1)!;
    propagation?.set(field, chain.hits);
    origins.push({
      fieldCode: field,
      originKind: 'forward-update',
      ...hit,
      sourceVersionNo: hit.sourceVersionNo ?? undefined,
    });
  } else if (live) dropStalePropagation(field, live, origins, reset);
}

/** 状态传播（§6.5.2 第 2 步、第 4 步）：每个目标按前一条的状态依次重放命中的命令；没有命令的目标保持库中状态。 */
function planStatus(record: RebuildRecord, previous: number) {
  const commands = record.statusCommands;
  if (!commands?.length || record.employeeStatus === undefined) return { status: record.employeeStatus ?? previous };
  const applied = [...commands]
    .sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0))
    .filter((command) => command.from !== command.to);
  let status = previous;
  let last: StatusCommand | undefined;
  for (const command of applied)
    if (status === command.from) {
      status = command.to;
      last = command;
    }
  return { status, last };
}

/** 来源在重建集合里的命令：把“变动前”换成来源重建后的前驱值（§6.5.2 镜像）。 */
function mirrorOf(
  startsOf: ReadonlyMap<string, ReadonlyMap<string, unknown>>,
  finalsOf: ReadonlyMap<string, ReadonlyMap<string, unknown>>,
) {
  return (command: RebuildCommand): RebuildCommand => {
    const start = startsOf.get(command.sourceId);
    const resolve = (change: RebuildCommand['changes'][number]) => {
      if (change.viewFrom) return { ...change, before: finalsOf.get(change.viewFrom)?.get(change.field) ?? null };
      return change.fromStart && start ? { ...change, before: start.get(change.field) ?? null } : change;
    };
    return { ...command, changes: command.changes.map(resolve) };
  };
}

/** 引用字段换成与库中不同的值，先过目标级拒绝规则（§6.5.2）；返回 true 才写，缺事实记进 missing，被拒记进 skipped。 */
function acceptedOf(
  record: RebuildRecord,
  landingId: string,
  facts: RebuildFacts,
  missing: RebuildFact[],
  skipped: RebuildStep['skipped'][number][],
) {
  return (fieldCode: string, value: unknown, changed: boolean) => {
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
}

/** 状态与库中值不同才写：追加 status-propagate 来源行，返回要落库的状态。 */
function statusWrite(
  record: RebuildRecord,
  outcome: { readonly status: number; readonly last?: StatusCommand } | undefined,
  origins: RebuildStep['origins'][number][],
) {
  if (!outcome || record.employeeStatus === undefined || outcome.status === record.employeeStatus) return undefined;
  origins.push({
    fieldCode: 'status:employeeStatus',
    originKind: 'status-propagate',
    sourceRecordId: outcome.last?.sourceId ?? null,
    value: outcome.status,
  });
  return outcome.status;
}

/**
 * §6.5.2 第 1 步：起点值——作废传播后仍有效的覆盖行（`kept`）与复制前驱的字段。被目标级拒绝的字段返回在集合里：
 * 它们保持库中值与旧来源，后续不重放、不撤回、不记来源行。
 */
function copyStart(
  record: RebuildRecord,
  previous: { readonly id: string; readonly values: ReadonlyMap<string, unknown> },
  write: ReplayContext['write'],
  origins: RebuildStep['origins'][number][],
  accepted: ReplayContext['accepted'],
) {
  const frozen = new Set<string>();
  for (const [fieldCode, value] of record.kept ?? []) {
    if (accepted(fieldCode, value, !same(record.values.get(fieldCode), value))) write(fieldCode, value);
    else frozen.add(fieldCode);
  }
  for (const field of record.fields) {
    const { fieldCode } = field;
    const value = previous.values.get(fieldCode) ?? null;
    const changed = !same(record.values.get(fieldCode), value);
    if (!accepted(fieldCode, value, changed)) {
      frozen.add(fieldCode);
      continue;
    }
    if (changed) write(fieldCode, value);
    const { suspend, ...row } = field;
    if (suspend !== undefined)
      origins.push({
        fieldCode,
        originKind: 'fallback',
        sourceRecordId: null,
        refSeq: suspend,
        reason: FORM_DEPENDENCY_RESET,
      });
    if (changed || suspend !== undefined || row.sourceRecordId !== previous.id)
      origins.push({ ...row, value, sourceRecordId: previous.id });
  }
  return frozen;
}

/** F-036 §6.3：按最终位置单遍求值。遇到第一条缺事实的记录，返回它需要的全部事实键。 */
export function planLateRebuild(
  records: readonly RebuildRecord[],
  firstPredecessor: {
    readonly id: string;
    readonly values: ReadonlyMap<string, unknown>;
    readonly employeeStatus?: number;
  },
  landingId: string,
  facts: RebuildFacts,
  pendingCycleEmployType?: EmployType,
  derivations: RebuildDerivations = new Map(),
):
  | { readonly missing: readonly RebuildFact[]; readonly derive: readonly RebuildDerivation[] }
  | { readonly steps: readonly RebuildStep[] } {
  let previous = firstPredecessor;
  let previousStatus = firstPredecessor.employeeStatus ?? 0;
  const steps: RebuildStep[] = [];
  // 来源在重建集合里的命令：来源重建后的前驱值（§6.5.2 镜像），只给排在来源之后的目标用。
  const startsOf = new Map<string, ReadonlyMap<string, unknown>>();
  // 记录重建后的最终值：如期视图里以普通记录为前驱的迟到命令，“变动前”取它（§6.8）。
  const finalsOf = new Map<string, ReadonlyMap<string, unknown>>();
  const mirror = mirrorOf(startsOf, finalsOf);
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
    const accepted = acceptedOf(record, landingId, facts, missing, skipped);
    const frozen = copyStart(record, previous, write, origins, accepted);
    const propagation = record.tracePropagation ? new Map<string, readonly RebuildPropagationHit[]>() : undefined;
    for (const fieldCode of replayCommands({ record, values, write, origins, accepted, mirror, frozen, propagation })) {
      const field = record.fields.find((item) => item.fieldCode === fieldCode);
      // 起点复制行本轮已经写过（值与来源都是新的）就不重复。
      const written = origins.some((row) => row.fieldCode === fieldCode && row.originKind === field?.originKind);
      if (field && !written)
        origins.push({ ...field, value: values.get(fieldCode) ?? null, sourceRecordId: previous.id });
    }
    // §6.5.3：派生字段最后算，用折叠后的引用；引用没变就保持，不读配置也不记锚点。L 与目标同一规则。
    const context = { record, values, write, origins, derive, derivations, accepted };
    for (const field of record.derived ?? []) planDerived(field, context);
    if (missing.length || derive.length) return { missing, derive };
    if (record.id === landingId && pendingCycleEmployType !== undefined) {
      // §6.5.1：系统派生值进入本轮结果，供后续复制，不生成普通继承来源。
      const predecessorType = previous.values.get('preset:employType') as EmployType | null | undefined;
      values.set('preset:employType', resolveCycleEmployType(predecessorType, pendingCycleEmployType));
    }
    startsOf.set(record.id, previous.values);
    finalsOf.set(record.id, values);
    const outcome = record.id === landingId ? undefined : planStatus(record, previousStatus);
    if (outcome) previousStatus = outcome.status;
    const employeeStatus = statusWrite(record, outcome, origins);
    const step = {
      id: record.id,
      values,
      origins,
      changes,
      skipped,
      ...(propagation?.size ? { propagation } : {}),
      ...(employeeStatus === undefined ? {} : { employeeStatus }),
    };
    steps.push(step);
    previous = step;
  }
  return { steps };
}

/** 候选被迟到传播替换前后的部门与职位，以及传播替换了哪些字段（DEC-1146）。 */
export interface PairCandidate {
  readonly beforeDepartmentId: string | null | undefined;
  readonly afterDepartmentId: string | null | undefined;
  /** 候选自己的职位（传播不改它时，前后相同）。 */
  readonly positionId: string | null | undefined;
  /** 迟到传播替换的字段编码（`preset:xxx`）。 */
  readonly replaced: ReadonlySet<string>;
}

/**
 * F-036 §6.6 部门 / 职位成对（DEC-1146，F-640 ④）：候选的部门被替换、而职位不在传播替换的字段里时，候选自己的职位
 * 在候选生效日所属的部门（`positionOrgId`；职位在该日不存在 / 未生效 / 已停用记 undefined）必须就是替换后的部门，
 * 目标日不可用的职位同样不合法，与落地校验 `validateEmploymentReferences`（`requiredJob` + 职位属于任职部门）同口径；
 * 不成对时调用方整单记需重建、交 HR 人工处理。在途申请与已生效独立业务两条路径共用这一个判定；职位也被替换的，
 * 成对性由 L 自己的落地校验保证，不在这里判。
 */
export function pairBreaksAt(candidate: PairCandidate, positionOrgId: string | undefined): boolean {
  const { beforeDepartmentId, afterDepartmentId, positionId, replaced } = candidate;
  if (!replaced.has('preset:departmentId') || beforeDepartmentId === afterDepartmentId) return false;
  if (replaced.has('preset:positionId') || !positionId) return false;
  return positionOrgId !== afterDepartmentId;
}
