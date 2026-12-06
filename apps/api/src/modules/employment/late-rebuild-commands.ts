import { sql, type Tx } from '@italent/db';
import type { RebuildCommand, StatusCommand } from '@italent/domain';
import { rowsOf } from './record-store.js';
import type { EmploymentContext } from './types.js';

/** 一名员工与这次重建相关的有效传播命令上限；超过就不自动重建（交 HR 人工重建，§6.9）。 */
const COMMAND_LIMIT = 2000;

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
 * 读取上限只对已按上述条件筛过的候选计数，超限返回 `undefined`。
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
  const [firstTarget, lastTarget] = [targets[0]!, targets[targets.length - 1]!];
  const oldest = targets.reduce(
    (min, { id }) => ((created.get(id) ?? 0n) < min ? (created.get(id) ?? 0n) : min),
    1n << 62n,
  );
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
        AND c.source_business_id<>${landingId} AND c.trigger<>'late-execution' AND c.seq>${oldest.toString()}::bigint
    ) q
    WHERE (q."startDate", q."startOrder") < (${lastTarget.date}::date, ${lastTarget.order}::int)
      AND (q."untilDate" IS NULL
        OR (q."untilDate", COALESCE(q."untilOrder", 0)) > (${firstTarget.date}::date, ${firstTarget.order}::int))
    ORDER BY q.seq LIMIT ${COMMAND_LIMIT + 1}
  `),
  );
  if (commands.length > COMMAND_LIMIT) return undefined;
  const inside = new Set(targets.map(({ id }) => id));
  const firsts = await firstEdits(
    tx,
    ctx,
    employeeId,
    [...new Set(commands.map(({ sourceId }) => sourceId))].filter((id) => inside.has(id)),
  );
  for (const target of targets) {
    replay.set(target.id, assignToTarget(commands, target, created.get(target.id) ?? 0n, inside, firsts));
  }
  return replay;
}

/** 命令对目标适用：来源在目标之前、目标在区间上界之前，且命令创建在目标之后（之前的目标创建时已带上）。 */
function assignToTarget(
  commands: readonly CommandRow[],
  target: Target,
  createdSeq: bigint,
  inside: ReadonlySet<string>,
  firsts: ReadonlyMap<string, bigint>,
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
      ? row.changes.map((change) => ({ ...change, fromStart: firsts.get(`${row.sourceId}|${change.field}`) === seq }))
      : row.changes;
    forward.push({ seq, sourceId: row.sourceId, sourceVersionNo: row.version, changes, config: row.config });
  }
  return { forward, status };
}

/** 重建集合里的来源对每个字段的第一次编辑命令：它的“变动前”是来源重建前的起点，不是上一次编辑的结果。 */
async function firstEdits(tx: Tx, ctx: EmploymentContext, employeeId: string, sourceIds: readonly string[]) {
  if (!sourceIds.length) return new Map<string, bigint>();
  const rows = rowsOf<{ sourceId: string; field: string; seq: string }>(
    await tx.execute(sql`
    SELECT c.source_record_id AS "sourceId", change->>'field' AS field, min(c.seq)::text AS seq
    FROM employment_propagation_commands c CROSS JOIN LATERAL jsonb_array_elements(c.changes) change
    WHERE c.tenant_id=${ctx.tenantId} AND c.employee_id=${employeeId} AND c.kind<>'status-propagate'
      AND c.trigger<>'late-execution' AND c.source_record_id=ANY(${`{${sourceIds.join(',')}}`}::uuid[])
    GROUP BY 1, 2
  `),
  );
  return new Map(rows.map(({ sourceId, field, seq }) => [`${sourceId}|${field}`, BigInt(seq)] as const));
}
