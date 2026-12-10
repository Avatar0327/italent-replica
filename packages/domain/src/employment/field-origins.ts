/** F-036 §4.2–4.6：字段策略、覆盖与判定行的折叠不依赖载荷读取或数据库。 */
export const FIELD_ORIGIN_POLICIES = ['inherit', 'deferred', 'none', 'copy'] as const;
export const FIELD_ORIGIN_OVERRIDES = [
  'employee-input',
  'hr-input',
  'system-input',
  'approval-edit',
  'hr-record',
  'forward-update',
  'derive',
  'derive-edit',
  'sequence-sync',
  'status-propagate',
  'retain',
] as const;
export const FIELD_ORIGIN_ANCHORS = ['derive', 'derive-edit', 'sequence-sync'] as const;
/**
 * 由来源记录向后传播写下的覆盖（向后更新与连带派生）。来源最终不在目标之前（迟到调动改期到目标之后）时，
 * 这些行作废，不再是有效来源（F-036 §6.5.2），判定见 API 层 `liveOriginSql`。
 */
export const SOURCE_PROPAGATED_KINDS = ['forward-update', 'derive-edit'] as const;
export type FieldOriginPolicy = (typeof FIELD_ORIGIN_POLICIES)[number];
export type FieldOriginKind =
  FieldOriginPolicy | (typeof FIELD_ORIGIN_OVERRIDES)[number] | 'resolved' | 'fallback' | 'restore';
export type OriginDerivationRule = 'post-sequence' | 'position-sequence' | 'department-manager' | 'position-manager';

export interface OriginRow {
  readonly seq: bigint;
  readonly fieldCode: string;
  readonly originKind: FieldOriginKind;
  readonly value: unknown;
  readonly refSeq?: bigint | null;
  readonly reason?: string | null;
}

export const SAME_VALUE_CONFIRMATION = 'same-value-confirmation';
export const FORM_DEPENDENCY_RESET = 'form-dependency-reset';
/**
 * F-036 §6.8：在途申请上被撤回、之后没有命令再命中、撤回前的有效来源是策略行（继承 / 复制等）时写下的挂起行，
 * 挂起被撤回的那条传播行，字段回到策略行。是永久判定，折叠照常，后续重建可读（review r3 P2-4）。
 */
export const INFLIGHT_WITHDRAWAL = 'inflight-withdrawal';

export interface FieldOriginState<Row extends OriginRow = OriginRow> {
  readonly policy: FieldOriginPolicy | null;
  readonly policyRow: Row | null;
  readonly resolved: Row | null;
  readonly override: Row | null;
  readonly suspended: ReadonlySet<bigint>;
  readonly withdrawn: ReadonlySet<bigint>;
  readonly retained: boolean;
  readonly lastWriter: Row | null;
}

const policyKinds: ReadonlySet<FieldOriginKind> = new Set(FIELD_ORIGIN_POLICIES);

function isPolicy(kind: FieldOriginKind): kind is FieldOriginPolicy {
  return policyKinds.has(kind);
}

/**
 * 落地解析值（resolved）只在它之后没有新的继承策略行时才有取值效力：转正改期等重算继承字段会追加新的 inherit 行
 * （设计 §4.4.2 #14），它按新前驱取值，已取代旧前驱留下的解析值；台账里的 resolved 行本身保留作历史。
 * 延迟策略的后续行不取代：解析值仍是落地时定下的值。
 */
function liveResolved<Row extends OriginRow>(state: FieldOriginState<Row>) {
  const { resolved, policy, policyRow } = state;
  return resolved && policy === 'inherit' && policyRow && policyRow.seq > resolved.seq ? null : resolved;
}

function valueRows<Row extends OriginRow>(state: FieldOriginState<Row>) {
  const policy = state.policy === 'inherit' || state.policy === 'copy' ? state.policyRow : null;
  return [state.override, liveResolved(state), policy];
}

export function effectiveOrigin<Row extends OriginRow>(state: FieldOriginState<Row> | undefined) {
  const lastWriter = state
    ? (valueRows(state).find((row) => row !== null && !state.suspended.has(row.seq)) ?? null)
    : null;
  return { value: lastWriter?.value ?? null, lastWriter };
}

type FoldingState<Row extends OriginRow> = {
  -readonly [Key in keyof FieldOriginState<Row>]: FieldOriginState<Row>[Key];
} & { suspended: Set<bigint>; withdrawn: Set<bigint> };

function applyRow<Row extends OriginRow>(states: Map<string, FoldingState<Row>>, row: Row) {
  let state = states.get(row.fieldCode);
  if (!state) {
    state = {
      policy: null,
      policyRow: null,
      resolved: null,
      override: null,
      suspended: new Set(),
      withdrawn: new Set(),
      retained: false,
      lastWriter: null,
    };
    states.set(row.fieldCode, state);
  }
  const kind = row.originKind;
  if (isPolicy(kind)) {
    state.policy = kind;
    state.policyRow = row;
  } else if (kind === 'resolved') {
    state.resolved = row;
  } else if (kind === 'fallback' || kind === 'restore') {
    if (row.refSeq == null) return;
    if (kind === 'fallback' && row.reason === FORM_DEPENDENCY_RESET) {
      if (state.override?.seq === row.refSeq) {
        state.override = null;
        state.retained = false;
      }
    } else if (kind === 'fallback') {
      state.suspended.add(row.refSeq);
      if (row.reason === INFLIGHT_WITHDRAWAL) state.withdrawn.add(row.refSeq);
    } else if (!state.withdrawn.has(row.refSeq)) state.suspended.delete(row.refSeq);
  } else {
    state.override = row;
    state.retained = kind === 'retain';
  }
}

/**
 * 增量折叠：行必须按 `seq` 升序加入，随时可读某字段此刻的有效来源。同一批行一次折叠、在中途读取，
 * 等价于对每个前缀各折叠一遍（读 N 个时点不必重折叠 N 次）。
 */
export function createOriginFold<Row extends OriginRow>() {
  const states = new Map<string, FoldingState<Row>>();
  return {
    add: (row: Row) => applyRow(states, row),
    lastWriter: (fieldCode: string): Row | null => effectiveOrigin(states.get(fieldCode)).lastWriter,
  };
}

export function foldFieldOrigins<Row extends OriginRow>(rows: readonly Row[]): Map<string, FieldOriginState<Row>> {
  const states = new Map<string, FoldingState<Row>>();
  for (const row of [...rows].sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0))) applyRow(states, row);
  for (const state of states.values()) state.lastWriter = effectiveOrigin(state).lastWriter;
  return states;
}

export interface FieldOriginInput {
  readonly fields?: object;
  readonly customFields?: object;
}

function inputEntries(body: FieldOriginInput): [string, unknown][] {
  return [
    ...Object.entries(body.fields ?? {}).map(([field, value]): [string, unknown] => [`preset:${field}`, value]),
    ...Object.entries(body.customFields ?? {}).map(([id, value]): [string, unknown] => [
      `custom:${id.toLowerCase()}`,
      value,
    ]),
  ];
}

export function requestInputFields(body: FieldOriginInput): ReadonlySet<string> {
  return new Set(inputEntries(body).map(([code]) => code));
}

const UUID_FIELDS = new Set([
  'preset:departmentId',
  'preset:positionId',
  'preset:postId',
  'preset:levelId',
  'preset:gradeId',
  'preset:directManagerId',
  'preset:dottedManagerId',
  'preset:employmentType',
  'preset:sequenceId',
  'preset:professionalLineId',
]);

function equalInputValue(code: string, before: unknown, after: unknown): boolean {
  if (before === after) return true;
  if (code === 'preset:addedSubordinateIds' && Array.isArray(before) && Array.isArray(after))
    return (
      before.length === after.length &&
      before.every(
        (value, index) =>
          typeof value === 'string' &&
          typeof after[index] === 'string' &&
          value.toLowerCase() === after[index].toLowerCase(),
      )
    );
  return (
    UUID_FIELDS.has(code) &&
    typeof before === 'string' &&
    typeof after === 'string' &&
    before.toLowerCase() === after.toLowerCase()
  );
}

export function changedInputFields(previous: FieldOriginInput, body: FieldOriginInput): ReadonlySet<string> {
  const saved = new Map(inputEntries(previous));
  return new Set(
    inputEntries(body)
      .filter(([code, value]) => !equalInputValue(code, saved.get(code) ?? null, value))
      .map(([code]) => code),
  );
}

export function isTrustedSavedValue(state: FieldOriginState | undefined, rule: ReadonlySet<FieldOriginKind>): boolean {
  const { lastWriter } = effectiveOrigin(state);
  return lastWriter !== null && rule.has(lastWriter.originKind);
}

/** DEC-950：员工自助单据上带同值不算本次输入的四个字段（职位另受编辑权限制，其余三个受只读上限）。 */
export const EMPLOYEE_SAME_VALUE_FIELDS = ['positionId', 'postId', 'levelId', 'sequenceId'] as const;
export type EmployeeSameValueField = (typeof EMPLOYEE_SAME_VALUE_FIELDS)[number];

/**
 * 请求值是否等于当前保存值（F-036 §5.2）：UUID 按小写比；`null` 与“没有保存值”都算空，空只等于空。
 * 不读来源行：比的是保存值本身，与它由谁写入无关。
 */
export function sameAsSavedValue(savedValue: unknown, requestValue: unknown): boolean {
  const saved = savedValue ?? null;
  const request = requestValue ?? null;
  if (saved === null || request === null) return saved === request;
  if (typeof saved === 'string' && typeof request === 'string') return saved.toLowerCase() === request.toLowerCase();
  return saved === request;
}

const KINDS_TRUSTED_ON_JOB_FIELDS: readonly FieldOriginKind[] = [
  'inherit',
  'resolved',
  'copy',
  'forward-update',
  'system-input',
  'retain',
];

/**
 * F-036 §5.2 可信来源集合（传给 `isTrustedSavedValue`）。职位另允许人工写入的各类来源与已保存的员工输入
 * （DEC-945 U7 甲）；职务、职级、序列基线上任何操作者都不能为员工业务写，所以人工来源一律不可信。
 * `derive` / `derive-edit` 是否可信取决于它依据的字段，由调用方单独判断，不在集合里。
 */
export const TRUSTED_ORIGIN_KINDS: Readonly<Record<EmployeeSameValueField, ReadonlySet<FieldOriginKind>>> = {
  positionId: new Set<FieldOriginKind>([
    ...KINDS_TRUSTED_ON_JOB_FIELDS,
    'hr-input',
    'approval-edit',
    'hr-record',
    'employee-input',
  ]),
  postId: new Set(KINDS_TRUSTED_ON_JOB_FIELDS),
  levelId: new Set(KINDS_TRUSTED_ON_JOB_FIELDS),
  sequenceId: new Set<FieldOriginKind>([...KINDS_TRUSTED_ON_JOB_FIELDS, 'sequence-sync']),
};

const BUSINESS_DATES = new Set(['preset:effectiveDate', 'preset:lastWorkDate', 'preset:plannedEffectiveDate']);

const markerField = (code: string) => !code.startsWith('status:') && !BUSINESS_DATES.has(code);

export function projectOriginMarkers(
  states: ReadonlyMap<string, FieldOriginState>,
  legacy?: { explicitFieldCodes?: readonly string[]; deferredFieldCodes?: readonly string[] },
) {
  const explicit = new Set<string>();
  const deferred = new Set<string>();
  const previousExplicit = new Set(legacy?.explicitFieldCodes);
  const previousDeferred = legacy?.deferredFieldCodes ?? [];
  for (const [code, state] of states) {
    if (!markerField(code)) continue;
    const { lastWriter } = effectiveOrigin(state);
    if (lastWriter && lastWriter === state.override && lastWriter.originKind !== 'derive') {
      // S2 已有的同值确认行可能没有原因码，其旧标记仍能区分是否有一次实际改值。
      const recordEdit = lastWriter.originKind === 'hr-record';
      if (recordEdit && legacy ? previousExplicit.has(code) : lastWriter.reason !== SAME_VALUE_CONFIRMATION)
        explicit.add(code);
    }
    // F-036 §4.5：延迟字段一旦有了有效的值（人工覆盖或落地解析值）就不再待定；解析值被退回后重新待定。
    if (!lastWriter && state.policy === 'deferred') deferred.add(code);
  }
  for (const code of previousExplicit) if (markerField(code) && !states.has(code)) explicit.add(code);
  for (const code of previousDeferred)
    if (markerField(code) && !states.get(code)?.policy && !effectiveOrigin(states.get(code)).lastWriter)
      deferred.add(code);
  return {
    explicitFieldCodes: orderedMarkers(explicit, previousExplicit),
    deferredFieldCodes: orderedMarkers(deferred, previousDeferred),
  };
}

function orderedMarkers(codes: ReadonlySet<string>, previous: Iterable<string>) {
  return [...new Set([...previous].filter((code) => codes.has(code)).concat([...codes]))];
}

export function deferralShape(
  states: ReadonlyMap<string, FieldOriginState>,
): 'none' | 'department' | 'position' | 'both' {
  const department = states.get('preset:departmentId')?.policy === 'deferred';
  const position = states.get('preset:positionId')?.policy === 'deferred';
  if (department) return position ? 'both' : 'department';
  return position ? 'position' : 'none';
}

export function settleValueRows<Row extends OriginRow>(
  state: FieldOriginState<Row>,
  applies: (row: Row) => boolean | undefined,
) {
  const decisions: { fieldCode: string; originKind: 'restore' | 'fallback'; refSeq: bigint }[] = [];
  for (const row of valueRows(state)) {
    if (!row || state.withdrawn.has(row.seq)) continue;
    const applicable = applies(row);
    const suspended = state.suspended.has(row.seq);
    if (applicable === true && suspended)
      decisions.push({ fieldCode: row.fieldCode, originKind: 'restore', refSeq: row.seq });
    if (applicable === false && !suspended)
      decisions.push({ fieldCode: row.fieldCode, originKind: 'fallback', refSeq: row.seq });
  }
  return decisions;
}
