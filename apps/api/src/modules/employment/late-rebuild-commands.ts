import { sql, type Tx } from '@italent/db';
import type { RebuildCommand, StatusCommand } from '@italent/domain';
import { LATE_WINDOW_LIMIT } from './late-transfer.js';
import { rowsOf } from './record-store.js';
import type { EmploymentContext } from './types.js';

/**
 * 与 W 同口径的上限（设计 §6.9：W 或值匹配候选超过 1000 条交 HR 人工重建）；只对已按目标校验过的候选计数。
 * `late-transfer` 与本文件互相引用，模块加载顺序不同时顶层常量会读到未初始化的值，所以用时再取。
 */
const commandLimit = () => LATE_WINDOW_LIMIT;

/** 人工写入的来源：来源记录上这些字段在发令前已是人工值，不随前驱重建，发令的“变动前”不做镜像。 */
export const MANUAL_KINDS: ReadonlySet<string> = new Set([
  'employee-input',
  'hr-input',
  'system-input',
  'approval-edit',
  'hr-record',
  'retain',
]);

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
 * 且变更集非空（只改备注的普通编辑会发空命令）。读取上限只对这样的候选计数，超限返回 `undefined`。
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
    ORDER BY q.seq LIMIT ${commandLimit() + 1}
  `),
  );
  if (commands.length > commandLimit()) return undefined;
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
 * 重建集合里的来源对每条命令的每个字段：发令前这个字段在来源上的最近一条来源行（按发令版本之前的载荷版本取）
 * 不是人工值，才说明“变动前”是来源随前驱重建的结果，要镜像成重建后的起点；是人工值（含同值确认）就保持原前值。
 * 返回 `seq|字段` 的集合。
 */
async function mirroredFields(tx: Tx, ctx: EmploymentContext, employeeId: string, sources: readonly CommandRow[]) {
  if (!sources.length) return new Set<string>();
  const rows = rowsOf<{ seq: string; field: string; kind: string | null }>(
    await tx.execute(sql`
    SELECT c.seq::text AS seq, change->>'field' AS field, prev.kind
    FROM employment_propagation_commands c
    CROSS JOIN LATERAL jsonb_array_elements(c.changes) change
    LEFT JOIN LATERAL (
      SELECT o.origin_kind AS kind FROM employment_field_origins o
      JOIN employment_payload_versions pv ON pv.tenant_id=o.tenant_id AND pv.id=o.payload_version_id
      WHERE o.tenant_id=c.tenant_id AND o.employee_id=c.employee_id AND o.business_id=c.source_record_id
        AND o.field_code=change->>'field' AND pv.version_no < c.source_version_no
      ORDER BY pv.version_no DESC, o.seq DESC LIMIT 1
    ) prev ON true
    WHERE c.tenant_id=${ctx.tenantId} AND c.employee_id=${employeeId}
      AND c.seq=ANY(${`{${sources.map(({ seq }) => seq).join(',')}}`}::bigint[])
  `),
  );
  return new Set(
    rows.filter(({ kind }) => !kind || !MANUAL_KINDS.has(kind)).map(({ seq, field }) => `${seq}|${field}`),
  );
}
