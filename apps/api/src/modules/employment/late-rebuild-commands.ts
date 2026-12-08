import { sql, type Tx } from '@italent/db';
import {
  createOriginFold,
  FIELD_ORIGIN_ANCHORS,
  type FieldOriginKind,
  type RebuildCommand,
  type StatusCommand,
} from '@italent/domain';
import { rowsOf } from './record-store.js';
import type { EmploymentContext } from './types.js';

/** 人工写入的来源：来源记录上这些字段在发令前已是人工值，不随前驱重建，发令的“变动前”不做镜像。 */
export const MANUAL_KINDS: ReadonlySet<string> = new Set([
  'employee-input',
  'hr-input',
  'system-input',
  'approval-edit',
  'hr-record',
  'retain',
]);

/** 发令前有效来源是锚点类（派生）时，值由引用配置取得而不是复制前驱，“变动前”也不随前驱重建。 */
const ANCHOR_KINDS: ReadonlySet<string> = new Set(FIELD_ORIGIN_ANCHORS);

interface Point {
  readonly date: string;
  readonly order: number;
}
interface Target extends Point {
  readonly id: string;
  /**
   * 记录种类。独立业务（非组织调整）从自己保存的快照出发，只接收迟到命令的值匹配，不重放旧的值传播命令（§6.3、§6.6），
   * 所以值传播命令既不分配给它、也不会因 A / B 类无法还原而拒绝它；状态传播命令仍照常分配（F-640 ③）。
   * 不给种类时按需要重放处理（直接调用方的旧口径）。
   */
  readonly kind?: string;
}
interface CommandRow {
  readonly seq: string;
  readonly kind: string;
  readonly sourceId: string;
  readonly version: number;
  readonly startDate: string;
  readonly startOrder: number;
  readonly untilDate: string | null;
  readonly untilOrder: number | null;
  readonly changes: RebuildCommand['changes'];
  readonly config: readonly string[];
}

export interface ReplayCommands {
  readonly forward: readonly RebuildCommand[];
  readonly status: readonly StatusCommand[];
}

const before = (left: Point, right: Point) =>
  left.date < right.date || (left.date === right.date && left.order < right.order);

/**
 * §6.5.2 第 2 步：每个目标要重放的命令，按 `seq` 升序。
 * - 值传播命令：来源必须还在本周期时间轴上、位置等于命令记下的 `source_point`（被改期的旧命令作废，由迟到命令取代）、
 *   排在目标之前；来源在重建集合 W 里的也入选，前后值由规划按来源重建后的前驱镜像还原（`fromStart`）。
 * - 状态传播命令：按命令自己记下的起点与区间上界 `until` 独立入选，不要求来源仍在原位置（转正推后留下的回滚命令
 *   记的是旧位置）；来源记录还在本周期里即可。
 * - 命令还得创建在目标之后（之前的命令目标创建时已经带上）。已删除的来源在时间轴上没有位置，自然不入选。
 * 候选必须对至少一个目标同时满足：创建序号在目标之后、来源最终位置在目标之前、不是目标自身、在 `until` 之前，
 * 且变更集非空（只改备注的普通编辑会发空命令）。
 * 读取上限是目标记录数（§6.9、§9 U3），已由调用方在取目标时判定；历史命令条数不设上限：前置当前记录被反复编辑
 * 会留下很多条命令，它们不是重建目标，不能让迟到调动无故进入人工重建。
 *
 * 入口 fail-closed（DEC-1125，自动重建登记为 F-636）：来源在重建集合里的命令，下面两类无法由最终前驱还原，只要它会被
 * 某个目标重放就返回 `undefined`（调用方记 REBUILD_REQUIRED，零写入）：
 * - A 类：命令某字段发令前的有效来源是 `forward-update`（快照取自另一条传播）。依据：来源自己的字段来源行折叠到发令那
 *   一版之前。普通情形（发令前是复制 / 继承 / 人工 / 锚点）不命中。
 * - B 类：来源在最终时间轴上的位置不是台账记的 `source_point`（同日落地的迟到调动让它后移一位）。依据：目标列表里来源的
 *   最终位置与候选查询读到的起点（= 台账位置）比较。来源位置不变、或让位的记录不是命令来源，都不命中。
 */
export async function loadReplayCommands(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  landingId: string,
  cycle: string,
  targets: readonly Target[],
): Promise<ReadonlyMap<string, ReplayCommands> | undefined> {
  const replay = new Map<string, ReplayCommands>();
  if (!targets.length) return replay;
  const ids = `{${targets.map(({ id }) => id).join(',')}}`;
  const created = new Map(
    rowsOf<{ id: string; seq: string }>(
      await tx.execute(sql`
    SELECT business_id AS id, min(seq)::text AS seq FROM employment_field_origins
    WHERE tenant_id=${ctx.tenantId} AND employee_id=${employeeId} AND business_id=ANY(${ids}::uuid[])
    GROUP BY business_id
  `),
    ).map(({ id, seq }) => [id, BigInt(seq)] as const),
  );
  const columns = (pick: (target: Target) => string | number) => `{${targets.map(pick).join(',')}}`;
  const dates = columns(({ date }) => date);
  const orders = columns(({ order }) => order);
  const createds = columns(({ id }) => (created.get(id) ?? 0n).toString());
  const commands = rowsOf<CommandRow>(
    await tx.execute(sql`
    SELECT q.seq::text AS seq, q.kind, q."sourceId", q.version, q."startDate"::text AS "startDate",
      q."startOrder", q."untilDate"::text AS "untilDate", q."untilOrder", q.changes, q.config FROM (
      SELECT c.seq, c.kind, c.source_record_id AS "sourceId", c.source_version_no AS version,
        CASE WHEN c.kind='status-propagate' THEN c.source_point_date ELSE source.start_date END AS "startDate",
        CASE WHEN c.kind='status-propagate' THEN c.source_point_order ELSE source.sort_order END AS "startOrder",
        c.until_date AS "untilDate", c.until_order AS "untilOrder", c.changes, c.config
      FROM employment_propagation_commands c
      JOIN employment_timeline source ON source.tenant_id=c.tenant_id AND source.employee_id=c.employee_id
        AND source.record_id=c.source_record_id AND source.staff_id=${cycle}
        AND (c.kind='status-propagate'
          OR (source.start_date,source.sort_order)=(c.source_point_date,c.source_point_order))
      WHERE c.tenant_id=${ctx.tenantId} AND c.employee_id=${employeeId}
        AND c.source_business_id<>${landingId} AND c.trigger<>'late-execution' AND jsonb_array_length(c.changes) > 0
    ) q
    WHERE EXISTS (
      SELECT 1 FROM unnest(${ids}::uuid[], ${dates}::date[], ${orders}::int[], ${createds}::bigint[])
        AS t(id, date, ord, created)
      WHERE t.id<>q."sourceId" AND q.seq>t.created AND (q."startDate", q."startOrder") < (t.date, t.ord)
        AND (q."untilDate" IS NULL OR (q."untilDate", COALESCE(q."untilOrder", 0)) > (t.date, t.ord)))
    ORDER BY q.seq
  `),
  );
  const inside = new Set(targets.map(({ id }) => id));
  const sources = commands.filter(({ kind, sourceId }) => kind !== 'status-propagate' && inside.has(sourceId));
  const { starts, unrestorable } = await mirroredFields(tx, ctx, employeeId, sources);
  const finalPoint = new Map(targets.map((target) => [target.id, target]));
  const blocked = new Set(unrestorable);
  for (const { seq, sourceId, startDate, startOrder } of sources) {
    const point = finalPoint.get(sourceId)!;
    if (point.date !== startDate || point.order !== startOrder) blocked.add(seq);
  }
  for (const target of targets) {
    const assigned = assignToTarget(commands, target, created.get(target.id) ?? 0n, { inside, starts, blocked });
    if (!assigned) return undefined;
    replay.set(target.id, assigned);
  }
  return replay;
}

/**
 * 命令对目标适用：来源在目标之前、目标在区间上界之前，且命令创建在目标之后（之前的目标创建时已带上）。
 * 适用的命令在 `blocked` 里（无法还原的 A / B 类）时返回 `undefined`。
 */
function assignToTarget(
  commands: readonly CommandRow[],
  target: Target,
  createdSeq: bigint,
  {
    inside,
    starts,
    blocked,
  }: { inside: ReadonlySet<string>; starts: ReadonlySet<string>; blocked: ReadonlySet<string> },
): ReplayCommands | undefined {
  const forward: RebuildCommand[] = [];
  const status: StatusCommand[] = [];
  for (const row of commands) {
    const start = { date: row.startDate, order: row.startOrder };
    const until = row.untilDate === null ? null : { date: row.untilDate, order: row.untilOrder ?? 0 };
    const seq = BigInt(row.seq);
    if (!before(start, target) || (until !== null && !before(target, until)) || seq <= createdSeq) continue;
    if (row.kind === 'status-propagate') {
      const [change] = row.changes;
      if (change) status.push({ seq, sourceId: row.sourceId, from: Number(change.before), to: Number(change.after) });
      continue;
    }
    if (target.kind !== undefined && target.kind !== 'org_adjustment') continue;
    if (blocked.has(row.seq)) return undefined;
    const changes = inside.has(row.sourceId)
      ? row.changes.map((change) => ({ ...change, fromStart: starts.has(`${row.seq}|${change.field}`) }))
      : row.changes;
    forward.push({ seq, sourceId: row.sourceId, sourceVersionNo: row.version, changes, config: row.config });
  }
  return { forward, status };
}

/**
 * 重建集合里的来源对每条命令的每个字段：按发令那一版之前的来源行折叠出有效来源（折叠规则同字段来源折叠）。
 * 有效来源是复制 / 继承 / 解析值（或没有来源行）才说明“变动前”是来源随前驱重建的结果，要镜像成重建后的起点；
 * 是人工值（含同值确认、保留）或锚点（派生、序列同步）就保持命令原来的前值，二者都返回 `seq|字段` 的集合 `starts`
 * （前者）。有效来源是向后传播（forward-update）的命令，其 seq 进 `unrestorable`（调用方 fail-closed）。
 *
 * 读取与折叠只做一遍：按（来源，字段）取发令版本之前的来源行（上限是该字段最晚一条命令的版本），按 `seq` 升序增量折叠，
 * 命令按版本升序在途中读有效来源。依赖：来源行的 `seq` 与载荷版本同序（同一事务里先写版本、后写来源行，只追加）。
 */
async function mirroredFields(tx: Tx, ctx: EmploymentContext, employeeId: string, sources: readonly CommandRow[]) {
  const starts = new Set<string>();
  const unrestorable = new Set<string>();
  if (!sources.length) return { starts, unrestorable };
  // (来源, 字段) → 发令那几条命令（版本升序）
  const asked = new Map<string, { id: string; field: string; commands: { seq: string; version: number }[] }>();
  for (const { sourceId, seq, version, changes } of [...sources].sort((a, b) => a.version - b.version))
    for (const { field } of changes) {
      const key = `${sourceId}|${field}`;
      const entry = asked.get(key) ?? { id: sourceId, field, commands: [] };
      entry.commands.push({ seq, version });
      asked.set(key, entry);
    }
  const keys = [...asked.values()];
  const caps = keys.map(({ commands }) => Math.max(...commands.map(({ version }) => version)));
  const ids = `{${keys.map(({ id }) => id).join(',')}}`;
  const fieldCodes = pgTextArray(keys.map(({ field }) => field));
  const capList = `{${caps.join(',')}}`;
  const rows = rowsOf<{
    id: string;
    field: string;
    seq: string;
    version: number;
    kind: FieldOriginKind;
    refSeq: string | null;
    reason: string | null;
  }>(
    await tx.execute(sql`
    SELECT o.business_id AS id, o.field_code AS field, o.seq::text AS seq, pv.version_no AS version,
      o.origin_kind AS kind, o.ref_seq::text AS "refSeq", o.reason
    FROM unnest(${ids}::uuid[], ${fieldCodes}::text[], ${capList}::int[]) AS t(id, field, cap)
    JOIN employment_field_origins o ON o.tenant_id=${ctx.tenantId} AND o.employee_id=${employeeId}
      AND o.business_id=t.id AND o.field_code=t.field
    JOIN employment_payload_versions pv ON pv.tenant_id=o.tenant_id AND pv.id=o.payload_version_id
      AND pv.version_no < t.cap
    ORDER BY o.business_id, o.field_code, o.seq
  `),
  );
  // 查询按（来源，字段，seq）排序：单遍切成每个键一组，组内保持 seq 升序，不再按键重扫整份结果。
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const key = `${row.id}|${row.field}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  for (const { id, field, commands } of keys) {
    const own = groups.get(`${id}|${field}`) ?? [];
    const fold = createOriginFold();
    let next = 0;
    for (const { seq, version } of commands) {
      for (; next < own.length && own[next]!.version < version; next += 1) {
        const row = own[next]!;
        fold.add({
          seq: BigInt(row.seq),
          fieldCode: field,
          originKind: row.kind,
          value: null,
          refSeq: row.refSeq === null ? null : BigInt(row.refSeq),
          reason: row.reason,
        });
      }
      const kind = fold.lastWriter(field)?.originKind;
      if (kind === 'forward-update') unrestorable.add(seq);
      else if (!kind || !(MANUAL_KINDS.has(kind) || ANCHOR_KINDS.has(kind))) starts.add(`${seq}|${field}`);
    }
  }
  return { starts, unrestorable };
}

/** 文本数组字面量：元素加引号并转义，字段编码里即使出现逗号或引号也不会拆开。 */
const pgTextArray = (items: readonly string[]) =>
  `{${items.map((item) => `"${item.replace(/(["\\])/g, '\\$1')}"`).join(',')}}`;
