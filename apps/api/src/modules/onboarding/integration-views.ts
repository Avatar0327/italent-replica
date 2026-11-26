/**
 * R2-T01 §7.3 融入五视图。范围谓词（两个对象的数据范围）先于分页与计数；未发起以外的视图都从计划出发，
 * 员工只能经“周期 → 当前任职部门”判定可见，范围为空时一律无结果（fail-closed）。
 */
import { sql, type Tx } from '@italent/db';
import type { SQL } from 'drizzle-orm';
import { rowsOf } from '../employment/record-store.js';
import { CURRENT_RECORD, planVisibleSql, type PlanScopes } from './integration-views-access.js';

export const VIEW_NAMES = ['initiated', 'due-soon', 'overdue', 'tasks', 'not-started'] as const;
export type ViewName = (typeof VIEW_NAMES)[number];
export const TASK_STATUSES = ['scheduled', 'open', 'completed', 'terminated'] as const;

export interface ViewQuery {
  /** 租户业务日 YYYY-MM-DD；到期判断不使用数据库当前日期。 */
  readonly today: string;
  readonly stageKey?: string | undefined;
  readonly status?: (typeof TASK_STATUSES)[number] | undefined;
  readonly dueFrom?: string | undefined;
  readonly dueTo?: string | undefined;
}

interface Source {
  readonly select: SQL;
  readonly from: SQL;
  readonly where: SQL;
  readonly order: SQL;
}

const PLAN_FROM = sql`FROM onboarding_integration_plans p
  JOIN employment_cycles c ON c.tenant_id = p.tenant_id AND c.id = p.staff_id ${CURRENT_RECORD}`;
const TASK_FROM = sql`FROM onboarding_integration_tasks t
  JOIN onboarding_integration_plans p ON p.tenant_id = t.tenant_id AND p.id = t.plan_id
  JOIN employment_cycles c ON c.tenant_id = p.tenant_id AND c.id = p.staff_id ${CURRENT_RECORD}`;
const TASK_SELECT = sql`t.id, t.revision, p.id AS "planId", p.staff_id AS "cycleId", p.scheme_id AS "schemeId",
  t.name, t.description, t.status, t.start_on::text AS "startOn", t.due_on::text AS "dueOn",
  t.completed_at AS "completedAt"`;
const TASK_ORDER = sql`t.due_on, t.stage_sequence, t.sequence, t.id`;
// 未完成且仍在执行期：进行中计划里的 open 任务（scheduled 尚未开启，terminated / completed 已收口）。
const RUNNING = sql`p.status = 'active' AND t.status = 'open'`;
// 候选入职 / 实习转正事实：当前任职状态为待入职、试用、正式、待调入、非正式；调出、退休、离职不在其内（§7.3）。
const CANDIDATE_STATUSES = sql`cur.employee_status IN (1, 2, 3, 5, 12)`;

function taskFilters(query: ViewQuery): SQL[] {
  return [
    query.stageKey ? sql`t.stage_key = ${query.stageKey}::uuid` : sql`true`,
    query.status ? sql`t.status = ${query.status}` : sql`true`,
    query.dueFrom ? sql`t.due_on >= ${query.dueFrom}::date` : sql`true`,
    query.dueTo ? sql`t.due_on <= ${query.dueTo}::date` : sql`true`,
  ];
}

function source(tenantId: string, view: ViewName, query: ViewQuery): Source {
  const tenant = sql`c.tenant_id = ${tenantId}`;
  const today = sql`${query.today}::date`;
  switch (view) {
    case 'initiated':
      return {
        // 每周期只取最新一次发起（attempt 最大），含进行中、已完成、已终止。
        select: sql`p.id, p.revision, p.staff_id AS "cycleId", p.scheme_id AS "schemeId", p.snapshot->'name' AS name,
          p.status, p.entry_on::text AS "startOn",
          CASE WHEN p.status = 'completed' THEN p.ended_at END AS "completedAt"`,
        from: PLAN_FROM,
        where: sql`${tenant} AND p.attempt = (SELECT max(m.attempt) FROM onboarding_integration_plans m
          WHERE m.tenant_id = p.tenant_id AND m.staff_id = p.staff_id)`,
        order: sql`p.started_at DESC, p.id`,
      };
    case 'due-soon':
      // 窗口为截止前 N 天至当日（N = 冻结的有效提醒天数）；提醒关闭（0）只显示当日到期。
      return {
        select: TASK_SELECT,
        from: TASK_FROM,
        where: sql`${tenant} AND ${RUNNING} AND t.due_on >= ${today}
          AND t.due_on <= ${today} + COALESCE(t.reminder_days, 0)`,
        order: TASK_ORDER,
      };
    case 'overdue':
      return {
        select: TASK_SELECT,
        from: TASK_FROM,
        where: sql`${tenant} AND ${RUNNING} AND t.due_on < ${today}`,
        order: TASK_ORDER,
      };
    case 'tasks':
      return {
        select: TASK_SELECT,
        from: TASK_FROM,
        where: sql`${tenant} AND ${sql.join(taskFilters(query), sql` AND `)}`,
        order: TASK_ORDER,
      };
    case 'not-started':
      return {
        select: sql`c.id, c.id AS "cycleId", c.entry_date::text AS "startOn"`,
        from: sql`FROM employment_cycles c ${CURRENT_RECORD}`,
        where: sql`${tenant} AND ${CANDIDATE_STATUSES} AND NOT EXISTS (
          SELECT 1 FROM onboarding_integration_plans m WHERE m.tenant_id = c.tenant_id AND m.staff_id = c.id)`,
        order: sql`c.entry_date, c.id`,
      };
  }
}

export async function listIntegrationView(
  tx: Tx,
  tenantId: string,
  scopes: PlanScopes,
  view: ViewName,
  query: ViewQuery,
  page: { limit: number; offset: number },
) {
  const { select, from, where, order } = source(tenantId, view, query);
  const visible = planVisibleSql(scopes);
  const items = rowsOf<Record<string, unknown>>(
    await tx.execute(sql`SELECT ${select} ${from} WHERE ${where} AND ${visible}
      ORDER BY ${order} LIMIT ${page.limit} OFFSET ${page.offset}`),
  );
  return { items, total: await countView(tx, tenantId, scopes, view, query) };
}

async function countView(tx: Tx, tenantId: string, scopes: PlanScopes, view: ViewName, query: ViewQuery) {
  const { from, where } = source(tenantId, view, query);
  const visible = planVisibleSql(scopes);
  const [row] = rowsOf<{ count: number }>(
    await tx.execute(sql`SELECT count(*)::int AS count ${from} WHERE ${where} AND ${visible}`),
  );
  return row!.count;
}

/** 五个视图的条数（页签角标）；与列表使用同一来源与范围谓词，口径一致。 */
export async function countIntegrationViews(tx: Tx, tenantId: string, scopes: PlanScopes, query: ViewQuery) {
  const counts: Record<string, number> = {};
  for (const view of VIEW_NAMES) counts[view] = await countView(tx, tenantId, scopes, view, { today: query.today });
  return counts as Record<ViewName, number>;
}
