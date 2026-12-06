import { sql, type Tx } from '@italent/db';
import {
  FIELD_ORIGIN_ANCHORS,
  foldFieldOrigins,
  type FieldOriginKind,
  type OriginRow,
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
 */
export async function loadReplayCommands(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  landingId: string,
  cycle: string,
  targets: readonly Target[],
): Promise<ReadonlyMap<string, ReplayCommands>> {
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
  const starts = await mirroredFields(
    tx,
    ctx,
    employeeId,
    commands.filter(({ kind, sourceId }) => kind !== 'status-propagate' && inside.has(sourceId)),
  );
  for (const target of targets) {
    replay.set(target.id, assignToTarget(commands, target, created.get(target.id) ?? 0n, inside, starts));
  }
  return replay;
}

/** 命令对目标适用：来源在目标之前、目标在区间上界之前，且命令创建在目标之后（之前的目标创建时已带上）。 */
function assignToTarget(
  commands: readonly CommandRow[],
  target: Target,
  createdSeq: bigint,
  inside: ReadonlySet<string>,
  starts: ReadonlySet<string>,
): ReplayCommands {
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
 * 是人工值（含同值确认、保留）或锚点（派生、序列同步）就保持命令原来的前值。返回 `seq|字段` 的集合。
 */
async function mirroredFields(tx: Tx, ctx: EmploymentContext, employeeId: string, sources: readonly CommandRow[]) {
  if (!sources.length) return new Set<string>();
  const sourceIds = [...new Set(sources.map(({ sourceId }) => sourceId))];
  const fields = [...new Set(sources.flatMap(({ changes }) => changes.map(({ field }) => field)))];
  const rows = rowsOf<{
    id: string;
    seq: string;
    version: number;
    field: string;
    kind: FieldOriginKind;
    refSeq: string | null;
    reason: string | null;
  }>(
    await tx.execute(sql`
    SELECT o.business_id AS id, o.seq::text AS seq, pv.version_no AS version, o.field_code AS field,
      o.origin_kind AS kind, o.ref_seq::text AS "refSeq", o.reason
    FROM employment_field_origins o
    JOIN employment_payload_versions pv ON pv.tenant_id=o.tenant_id AND pv.id=o.payload_version_id
    WHERE o.tenant_id=${ctx.tenantId} AND o.employee_id=${employeeId}
      AND o.business_id=ANY(${`{${sourceIds.join(',')}}`}::uuid[]) AND o.field_code=ANY(${pgTextArray(fields)}::text[])
  `),
  );
  const mirrored = new Set<string>();
  for (const command of sources) {
    const own = rows.filter(({ id, version }) => id === command.sourceId && version < command.version);
    const folded = foldFieldOrigins(
      own.map<OriginRow>((row) => ({
        seq: BigInt(row.seq),
        fieldCode: row.field,
        originKind: row.kind,
        value: null,
        refSeq: row.refSeq === null ? null : BigInt(row.refSeq),
        reason: row.reason,
      })),
    );
    for (const { field } of command.changes) {
      const kind = folded.get(field)?.lastWriter?.originKind;
      if (!kind || !(MANUAL_KINDS.has(kind) || ANCHOR_KINDS.has(kind))) mirrored.add(`${command.seq}|${field}`);
    }
  }
  return mirrored;
}

/** 文本数组字面量：元素加引号并转义，字段编码里即使出现逗号或引号也不会拆开。 */
const pgTextArray = (items: readonly string[]) =>
  `{${items.map((item) => `"${item.replace(/(["\\])/g, '\\$1')}"`).join(',')}}`;
