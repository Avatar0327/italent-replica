import { sql, type Tx } from '@italent/db';
import type { RebuildCommand, StatusCommand } from '@italent/domain';
import { rowsOf } from './record-store.js';
import type { EmploymentContext } from './types.js';

/** 一名员工的传播命令台账读取上限；超过就不自动重建（交 HR 人工重建）。 */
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
  readonly sourceDate: string;
  readonly sourceOrder: number;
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
 * §6.5.2 第 2 步：每个目标要重放的命令，按 `seq` 升序。命令的来源必须还在本周期时间轴上、位置等于命令记下的
 * `source_point`（被改期的旧命令作废，由迟到命令取代）、排在目标之前，命令还得创建在目标之后（之前的命令
 * 目标创建时已经带上）；状态传播还要目标在区间上界 `until` 之前。已删除的来源在时间轴上没有位置，自然不入选。
 * 来源在重建集合 W 里时，前后值要按规划后的整版快照还原，本片还不做，返回 `undefined` 交 HR 人工重建。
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
  const commands = rowsOf<CommandRow>(
    await tx.execute(sql`
    SELECT c.seq::text AS seq, c.kind, c.source_record_id AS "sourceId", c.source_version_no AS version,
      source.start_date::text AS "sourceDate", source.sort_order AS "sourceOrder",
      c.until_date::text AS "untilDate", c.until_order AS "untilOrder", c.changes, c.config
    FROM employment_propagation_commands c
    JOIN employment_timeline source ON source.tenant_id=c.tenant_id AND source.employee_id=c.employee_id
      AND source.record_id=c.source_record_id AND source.staff_id=${cycle}
      AND (source.start_date,source.sort_order)=(c.source_point_date,c.source_point_order)
    WHERE c.tenant_id=${ctx.tenantId} AND c.employee_id=${employeeId}
      AND c.source_business_id<>${landingId} AND c.trigger<>'late-execution'
    ORDER BY c.seq LIMIT ${COMMAND_LIMIT + 1}
  `),
  );
  if (commands.length > COMMAND_LIMIT) return undefined;
  const created = new Map(
    rowsOf<{ id: string; seq: string }>(
      await tx.execute(sql`
    SELECT business_id AS id, min(seq)::text AS seq FROM employment_field_origins
    WHERE tenant_id=${ctx.tenantId} AND employee_id=${employeeId} AND business_id=ANY(${ids}::uuid[])
    GROUP BY business_id
  `),
    ).map(({ id, seq }) => [id, BigInt(seq)] as const),
  );
  const inside = new Set(targets.map(({ id }) => id));
  for (const target of targets) {
    const forward: RebuildCommand[] = [];
    const status: StatusCommand[] = [];
    for (const row of commands) {
      const source = { date: row.sourceDate, order: row.sourceOrder };
      const until = row.untilDate === null ? null : { date: row.untilDate, order: row.untilOrder ?? 0 };
      const seq = BigInt(row.seq);
      const applies =
        before(source, target) && (until === null || before(target, until)) && seq > (created.get(target.id) ?? 0n);
      if (!applies) continue;
      if (inside.has(row.sourceId)) return undefined;
      if (row.kind === 'status-propagate') {
        const [change] = row.changes;
        if (!change) continue;
        status.push({ seq, from: Number(change.before), to: Number(change.after) });
      } else {
        forward.push({
          seq,
          sourceId: row.sourceId,
          sourceVersionNo: row.version,
          changes: row.changes,
          config: row.config,
        });
      }
    }
    replay.set(target.id, { forward, status });
  }
  return replay;
}
