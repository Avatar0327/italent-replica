import { and, employmentFieldOrigins, eq, sql, type Tx } from '@italent/db';
import type { SQL } from 'drizzle-orm';
import {
  FIELD_ORIGIN_ANCHORS,
  FIELD_ORIGIN_OVERRIDES,
  FIELD_ORIGIN_POLICIES,
  FORM_DEPENDENCY_RESET,
  INFLIGHT_WITHDRAWAL,
  SOURCE_PROPAGATED_KINDS,
  effectiveOrigin,
  foldFieldOrigins,
  projectOriginMarkers,
  settleValueRows,
  type FieldOriginKind,
  type FieldOriginState,
  type OriginDerivationRule,
} from '@italent/domain';
import type { FinalPosition } from './timeline.js';
import type { EmploymentContext, PresetFields } from './types.js';

type StoredOrigin = Omit<typeof employmentFieldOrigins.$inferSelect, 'originKind' | 'derivationRule'> & {
  readonly originKind: FieldOriginKind;
  readonly derivationRule: OriginDerivationRule | null;
};

export type FieldOriginDraft = Pick<StoredOrigin, 'fieldCode' | 'originKind'> &
  Partial<
    Pick<
      StoredOrigin,
      | 'value'
      | 'sourceBusinessId'
      | 'sourceVersionNo'
      | 'sourceRecordId'
      | 'matchBefore'
      | 'derivationRule'
      | 'referenceId'
      | 'refSeq'
      | 'reason'
    >
  > & {
    /** 本批内的引用名：同批后写的判定行用 refKey 指向它，真实 seq 在写入时分配。 */
    readonly key?: string;
    readonly refKey?: string;
  };

type OriginTarget = Pick<StoredOrigin, 'businessId' | 'payloadVersionId' | 'employeeId'> & { recordId?: string };

/** undefined 表示该行没有值（SQL NULL），null 表示显式写入 JSON null。 */
const jsonValue = (value: unknown) => (value === undefined ? undefined : sql`${JSON.stringify(value)}::jsonb`);

export async function appendFieldOrigins(
  tx: Tx,
  ctx: Pick<EmploymentContext, 'tenantId' | 'userId' | 'now'> & { commandId?: string | null },
  rows: readonly (FieldOriginDraft & OriginTarget)[],
) {
  if (!rows.length) return;
  // 带引用名的批次先取好 seq：判定行要在同一批里指向刚写的行。
  const seqs = rows.some((row) => row.key || row.refKey) ? await allocateSeqs(tx, rows.length) : [];
  const byKey = new Map(rows.flatMap((row, index) => (row.key ? [[row.key, seqs[index]!] as const] : [])));
  await tx.insert(employmentFieldOrigins).values(
    rows.map(({ key: _key, refKey, ...row }, index) => ({
      ...row,
      ...(seqs.length ? { seq: seqs[index]! } : {}),
      ...(refKey ? { refSeq: requireKey(byKey, refKey) } : {}),
      tenantId: ctx.tenantId,
      actorUserId: ctx.userId,
      commandId: ctx.commandId ?? null,
      createdAt: ctx.now,
      value: jsonValue(row.value),
      matchBefore: jsonValue(row.matchBefore),
    })),
  );
}

function requireKey(byKey: ReadonlyMap<string, bigint>, key: string) {
  const seq = byKey.get(key);
  if (seq === undefined) throw new Error(`来源行引用了本批不存在的引用名：${key}`);
  return seq;
}

async function allocateSeqs(tx: Tx, count: number) {
  const result = await tx.execute(
    sql`SELECT nextval('employment_origin_seq')::text AS seq FROM generate_series(1, ${count})`,
  );
  const rows = (Array.isArray(result) ? result : (result as { rows: { seq: string }[] }).rows) as { seq: string }[];
  return rows.map((row) => BigInt(row.seq)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const textList = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql`${value}::text`),
    sql`, `,
  );

/**
 * 迟到重建规划时 L 还在原位置（段 ① 读，段 ② 才改期）：`finalTimelineOrder` 一次算出与插入完全一致的最终位置，
 * 作废判定、目标收集、锚点与来源读取都按它读时间轴，不再各自推算。
 */
export type FinalOrder = readonly FinalPosition[];

/** 按最终顺序读一名员工的时间轴：`final` 中的记录取最终位置，其余取现位置。 */
export function finalTimelineSql(tenantId: SQL, employeeId: SQL, final: FinalOrder = []) {
  const current = sql`SELECT p.record_id, p.start_date, p.sort_order FROM employment_timeline p
    WHERE p.tenant_id = ${tenantId} AND p.employee_id = ${employeeId}`;
  if (!final.length) return sql`(${current})`;
  const ids = sql.join(
    final.map(({ id }) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = sql.join(
    final.map(({ id, date, order }) => sql`(${id}::uuid, ${date}::date, ${order}::int)`),
    sql`, `,
  );
  return sql`(${current} AND p.record_id <> ALL(ARRAY[${ids}])
    UNION ALL SELECT * FROM (VALUES ${rows}) AS f(record_id, start_date, sort_order))`;
}

/**
 * F-036 §6.5.2 统一作废判定：来源行 `alias` 是来源记录向后传播写下的覆盖，而来源记录最终位置不在目标之前
 * （迟到调动改期到目标之后）时，它在旧位置发出的传播作废。来源读取、锚点查询与重建取值共用这一条件，
 * 重建写入后的现值与来源接口返回的有效来源出自同一判定。来源或目标不在时间轴上的行不作废。
 */
export function liveOriginSql(alias: string, final?: FinalOrder) {
  const o = sql.raw(alias);
  const positions = finalTimelineSql(sql`${o}.tenant_id`, sql`${o}.employee_id`, final);
  return sql`NOT (${o}.origin_kind IN (${textList(SOURCE_PROPAGATED_KINDS)})
    AND ${o}.source_business_id IS DISTINCT FROM ${o}.business_id
    AND EXISTS (SELECT 1 FROM ${positions} AS s, ${positions} AS t
      WHERE s.record_id = ${o}.source_business_id AND t.record_id = ${o}.business_id
        AND (s.start_date, s.sort_order) >= (t.start_date, t.sort_order)))`;
}

export async function loadFieldOrigins(
  tx: Tx,
  ctx: Pick<EmploymentContext, 'tenantId'>,
  businessId: string,
  fieldCodes?: readonly string[],
  final?: FinalOrder,
) {
  return foldFieldOrigins(await loadFieldOriginRows(tx, ctx, businessId, fieldCodes, final));
}

async function loadFieldOriginRows(
  tx: Tx,
  ctx: Pick<EmploymentContext, 'tenantId'>,
  businessId: string,
  fieldCodes?: readonly string[],
  final?: FinalOrder,
) {
  if (fieldCodes?.length === 0) return [];
  const target = sql`o.tenant_id = ${ctx.tenantId}::uuid AND o.business_id = ${businessId}::uuid`;
  // 使用字段索引逐个找下一编码，避免 DISTINCT 遍历该业务的全部历史行。
  const fields = fieldCodes
    ? sql`field_codes(field_code) AS (SELECT DISTINCT unnest(ARRAY[${textList(fieldCodes)}]))`
    : sql`field_codes(field_code) AS (
        (SELECT o.field_code FROM employment_field_origins o WHERE ${target} ORDER BY o.field_code LIMIT 1)
        UNION ALL
        SELECT next.field_code FROM field_codes AS f
        CROSS JOIN LATERAL (
          SELECT o.field_code FROM employment_field_origins o
          WHERE ${target} AND o.field_code > f.field_code ORDER BY o.field_code LIMIT 1
        ) AS next
      )`;
  // 覆盖取作废判定后仍有效的最新一行：作废的旧传播之下，更早的人工覆盖重新生效。
  const groups = [
    [FIELD_ORIGIN_POLICIES],
    [['resolved']],
    [FIELD_ORIGIN_OVERRIDES, liveOriginSql('o', final)],
  ] as const;
  const candidates = groups.map(
    ([kinds, live]) => sql`
    SELECT latest.id, latest.field_code, latest.seq FROM field_codes AS f
    CROSS JOIN LATERAL (
      SELECT head.id, head.field_code, head.seq FROM unnest(ARRAY[${textList(kinds)}]) AS k(kind)
      CROSS JOIN LATERAL (
        SELECT o.id, o.field_code, o.seq FROM employment_field_origins o
        WHERE ${target} AND o.field_code = f.field_code AND o.origin_kind = k.kind ${live ? sql`AND ${live}` : sql``}
        ORDER BY o.seq DESC NULLS LAST LIMIT 1
      ) AS head
      ORDER BY head.seq DESC LIMIT 1
    ) AS latest`,
  );
  const ids = sql`WITH RECURSIVE ${fields}, candidates AS (${sql.join(candidates, sql` UNION ALL `)})
    SELECT id FROM candidates
    UNION ALL
    SELECT decision.id FROM candidates AS c
    CROSS JOIN LATERAL (
      SELECT o.id FROM employment_field_origins o
      WHERE ${target} AND o.field_code = c.field_code AND o.ref_seq = c.seq
        AND o.origin_kind IN ('fallback', 'restore')
      ORDER BY (o.origin_kind = 'fallback' AND (
        o.reason IS NOT DISTINCT FROM ${FORM_DEPENDENCY_RESET}
        OR o.reason IS NOT DISTINCT FROM ${INFLIGHT_WITHDRAWAL})) DESC,
        o.seq DESC NULLS LAST LIMIT 1
    ) AS decision`;
  return selectOrigins(tx, ctx.tenantId, businessId, ids);
}

export async function projectPayloadMarkers(
  tx: Tx,
  ctx: Pick<EmploymentContext, 'tenantId'>,
  payload: {
    businessId: string;
    previousVersionId: string | null;
    explicitFieldCodes?: readonly string[];
    deferredFieldCodes?: readonly string[];
  },
  origins: readonly FieldOriginDraft[],
) {
  const stored = payload.previousVersionId ? await loadFieldOriginRows(tx, ctx, payload.businessId) : [];
  const head = stored.reduce((max, row) => (row.seq > max ? row.seq : max), 0n);
  // 外键要求先写载荷。这里只按本事务内的相对顺序折叠拟写行，实际 seq 仍由数据库分配。
  const virtual = (index: number) => head + BigInt(index + 1);
  const byKey = new Map(origins.flatMap((row, index) => (row.key ? [[row.key, virtual(index)] as const] : [])));
  const pending = origins.map((row, index) => ({
    ...row,
    seq: virtual(index),
    value: row.value,
    refSeq: row.refKey ? byKey.get(row.refKey) : row.refSeq,
  }));
  return projectOriginMarkers(foldFieldOrigins([...stored, ...pending]), payload);
}

interface DerivationAnchorKey {
  readonly fieldCode: string;
  readonly rule: OriginDerivationRule;
  readonly referenceId: string;
}

export async function loadDerivationAnchors(
  tx: Tx,
  ctx: Pick<EmploymentContext, 'tenantId'>,
  businessId: string,
  keys: readonly DerivationAnchorKey[],
  final?: FinalOrder,
): Promise<readonly StoredOrigin[]> {
  if (!keys.length) return [];
  const tuples = keys.map(
    ({ fieldCode, rule, referenceId }) => sql`(${fieldCode}::text, ${rule}::text, ${referenceId}::uuid)`,
  );
  return selectOrigins(
    tx,
    ctx.tenantId,
    businessId,
    sql`
    SELECT DISTINCT anchor.id FROM (VALUES ${sql.join(tuples, sql`, `)}) AS k(field_code, rule, reference_id)
    CROSS JOIN LATERAL (
      SELECT o.id FROM employment_field_origins AS o
      WHERE o.tenant_id = ${ctx.tenantId}::uuid AND o.business_id = ${businessId}::uuid
        AND o.field_code = k.field_code AND o.derivation_rule = k.rule AND o.reference_id = k.reference_id
        AND o.derivation_rule IS NOT NULL AND o.origin_kind IN (${textList(FIELD_ORIGIN_ANCHORS)})
        AND ${liveOriginSql('o', final)}
      ORDER BY o.seq DESC NULLS LAST LIMIT 1
    ) AS anchor`,
  );
}

async function selectOrigins(tx: Tx, tenantId: string, businessId: string, ids: ReturnType<typeof sql>) {
  const table = employmentFieldOrigins;
  // 种类由数据库 CHECK 约束，seq/refSeq 经 schema 的 bigint 解码。
  return (await tx
    .select()
    .from(table)
    .where(
      and(eq(table.tenantId, tenantId), eq(table.businessId, businessId), sql`${table.id} IN (${ids})`),
    )) as StoredOrigin[];
}

/** 适用性判定的候选态：字段值与仍待定的延迟字段。返回 undefined 表示暂时无法判断，不写判定行。 */
export interface SettleCandidate {
  readonly fields: PresetFields;
  readonly deferredFieldCodes: readonly string[];
}
export type PositionApplicability = (value: unknown, candidate: SettleCandidate) => Promise<boolean | undefined>;

export type FieldApplicability = (row: { readonly value?: unknown }, candidate: SettleCandidate) => boolean | undefined;

// F-036 §4.6：谓词由业务规则注册（DEC-232 的“职位属于任职部门”由 #99 重做提供）；S6 只交付机制，产品代码不注册。
const applicability = new Map<string, FieldApplicability>();

/** 为字段注册适用性谓词，返回注销函数。 */
export function registerFieldApplicability(fieldCode: string, predicate: FieldApplicability): () => void {
  applicability.set(fieldCode, predicate);
  return () => {
    if (applicability.get(fieldCode) === predicate) applicability.delete(fieldCode);
  };
}

/** 取字段已注册的适用性谓词（落地登记解析值前先判一次）。 */
export const applicabilityOf = (fieldCode: string) => applicability.get(fieldCode);

interface SettleOptions {
  /** 本次保存拟写的来源行：与台账现有行一起折叠，判定行可以直接指向其中尚未落库的行。 */
  readonly pending?: readonly FieldOriginDraft[];
  readonly positionApplies?: PositionApplicability;
}

export interface SettledFields {
  /** 被台账接管的字段 → 判定之后的有效值。 */
  readonly values: ReadonlyMap<string, unknown>;
  /** 判定之后仍待落地解析的延迟字段。 */
  readonly deferred: ReadonlySet<string>;
  /** 判定之后有效值仍来自人工覆盖的字段。 */
  readonly explicit: ReadonlySet<string>;
  /** 台账里有人工覆盖、但判定之后它已不是有效来源（被回落挂起）的字段。 */
  readonly inactive: ReadonlySet<string>;
  /** 本次保存应写的全部来源行（含判定行）。 */
  readonly origins: FieldOriginDraft[];
}

/** 设计 §5.3：职位与有效部门不匹配时的判定与落地空值共用的原因码。 */
export const FIELD_NOT_APPLICABLE = 'cross-department';

export const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const policyKinds: ReadonlySet<string> = new Set(FIELD_ORIGIN_POLICIES);
/** 本次请求自己输入的值与落地已定的解析值不再判：前者由校验把关，后者在写入前已按谓词定稿。 */
const exemptKinds: ReadonlySet<string> = new Set([
  'employee-input',
  'hr-input',
  'system-input',
  'approval-edit',
  'resolved',
]);

/** 台账里当前的策略行与草稿完全一致（种类、值、取值的前驱）时无需重复登记。 */
function repeatsPolicy(draft: FieldOriginDraft, saved: StoredOrigin | null | undefined) {
  return (
    policyKinds.has(draft.originKind) &&
    !!saved &&
    saved.originKind === draft.originKind &&
    sameValue(saved.value, draft.value) &&
    (saved.sourceRecordId ?? null) === (draft.sourceRecordId ?? null)
  );
}

/**
 * F-036 §4.6：把台账现有行与本次拟写行折叠成一份，覆盖值、继承值、落地解析值各自判适用性，
 * 判定行写在同一批里；保存值、标记与来源行出自这同一份结果。草稿修改、落地、提交复判共用这一个入口。
 */
export async function settleFieldValues(
  tx: Tx,
  ctx: Pick<EmploymentContext, 'tenantId'>,
  businessId: string | undefined,
  candidate: SettleCandidate,
  options: SettleOptions = {},
): Promise<SettledFields> {
  const values = new Map<string, unknown>();
  const deferred = new Set<string>();
  const explicit = new Set<string>();
  const inactive = new Set<string>();
  const codes = new Set(applicability.keys());
  if (options.positionApplies) codes.add('preset:positionId');
  if (!codes.size) return { values, deferred, explicit, inactive, origins: [...(options.pending ?? [])] };
  const stored = businessId ? await loadFieldOriginRows(tx, ctx, businessId, [...codes]) : [];
  const storedStates = foldFieldOrigins(stored);
  const head = stored.reduce((max, row) => (row.seq > max ? row.seq : max), 0n);
  const origins = (options.pending ?? [])
    .filter(
      (draft) => !(codes.has(draft.fieldCode) && repeatsPolicy(draft, storedStates.get(draft.fieldCode)?.policyRow)),
    )
    .map((draft, index) => (codes.has(draft.fieldCode) && !draft.key ? { ...draft, key: `pending-${index}` } : draft));
  const virtual = new Map<string, bigint>();
  origins.forEach((draft, index) => draft.key && virtual.set(draft.key, head + BigInt(index + 1)));
  const pendingRows = origins.flatMap((draft) =>
    draft.key
      ? [
          {
            seq: virtual.get(draft.key)!,
            fieldCode: draft.fieldCode,
            originKind: draft.originKind,
            value: draft.value,
            refSeq: draft.refKey ? virtual.get(draft.refKey) : draft.refSeq,
            reason: draft.reason,
          },
        ]
      : [],
  );
  const exempt = new Set(pendingRows.filter((row) => exemptKinds.has(row.originKind)).map((row) => row.seq));
  const keyOf = new Map([...virtual].map(([key, seq]) => [seq, key]));
  const decisions: FieldOriginDraft[] = [];
  for (const fieldCode of codes) {
    const rows = [...stored, ...pendingRows].filter((row) => row.fieldCode === fieldCode);
    const state = foldFieldOrigins(rows).get(fieldCode);
    if (!state) continue;
    const positionApplies = fieldCode === 'preset:positionId' ? options.positionApplies : undefined;
    const settled = positionApplies
      ? await settlePositionRows(state, candidate, exempt, positionApplies)
      : settleValueRows(state, (row) =>
          exempt.has(row.seq) ? undefined : applicability.get(fieldCode)!(row, candidate),
        );
    const suspended = new Set(state.suspended);
    for (const { originKind, refSeq } of settled) {
      if (originKind === 'fallback') suspended.add(refSeq);
      else suspended.delete(refSeq);
      const refKey = keyOf.get(refSeq);
      decisions.push({
        fieldCode,
        originKind,
        ...(refKey ? { refKey } : { refSeq }),
        ...(originKind === 'fallback' ? { reason: FIELD_NOT_APPLICABLE } : {}),
      });
    }
    const next = effectiveOrigin({ ...state, suspended });
    values.set(fieldCode, next.value);
    if (next.lastWriter && next.lastWriter === state.override) explicit.add(fieldCode);
    else if (state.override) inactive.add(fieldCode);
    // 覆盖值与解析值都退回后，延迟策略的字段重新回到“待定”，由落地时的前驱解析。
    if (state.policy === 'deferred' && !next.lastWriter) deferred.add(fieldCode);
  }
  return { values, deferred, explicit, inactive, origins: [...origins, ...decisions] };
}

/** 最多三条候选值。先读当期引用，再由统一折叠函数生成回落或恢复。 */
async function settlePositionRows(
  state: FieldOriginState,
  candidate: SettleCandidate,
  exempt: ReadonlySet<bigint>,
  applies: PositionApplicability,
) {
  const decisions = new Map<bigint, boolean | undefined>();
  for (const row of [state.override, state.resolved, state.policyRow]) {
    if (row && !exempt.has(row.seq) && !state.withdrawn.has(row.seq))
      decisions.set(row.seq, await applies(row.value, candidate));
  }
  return settleValueRows(state, (row) => decisions.get(row.seq));
}
