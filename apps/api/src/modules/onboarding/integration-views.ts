/**
 * R2-T01 §7.3 融入五视图。范围谓词（任职、融入和员工的数据范围）先于分页与计数；未发起以外的视图都从计划出发，
 * 员工只能经“周期 → 当前任职部门”判定可见，范围为空时一律无结果（fail-closed）。
 */
import { sql, type Tx } from '@italent/db';
import type { SQL } from 'drizzle-orm';
import { ENTRY_LIKE_KINDS } from '../employment/employee-status.js';
import { personnelHooks } from '../employment/personnel-hooks.js';
import { rowsOf } from '../employment/record-store.js';
import { scopeSql, type ModuleScope } from '../permission/module-access.js';
import { currentRecordSql, planVisibleSql, type PlanViewScopes } from './integration-views-access.js';
import { canOrderBy, viewAvailable, type Viewable, type ViewRow } from './integration-views-fields.js';

export const VIEW_NAMES = ['initiated', 'due-soon', 'overdue', 'tasks', 'not-started'] as const;
export type ViewName = (typeof VIEW_NAMES)[number];
export const TASK_STATUSES = ['scheduled', 'open', 'completed', 'terminated'] as const;

export interface ViewQuery {
  /** 租户业务日 YYYY-MM-DD；到期判断不使用数据库当前日期。 */
  readonly today: string;
  readonly reminderScope?: ModuleScope | undefined;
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

const planFrom = (today: string) => sql`FROM onboarding_integration_plans p
  JOIN employment_cycles c ON c.tenant_id = p.tenant_id AND c.id = p.staff_id ${currentRecordSql(today)}`;
const taskFrom = (today: string) => sql`FROM onboarding_integration_tasks t
  JOIN onboarding_integration_plans p ON p.tenant_id = t.tenant_id AND p.id = t.plan_id
  JOIN employment_cycles c ON c.tenant_id = p.tenant_id AND c.id = p.staff_id ${currentRecordSql(today)}`;
const TASK_SELECT = sql`t.id, t.revision, p.id AS "planId", p.staff_id AS "cycleId", p.scheme_id AS "schemeId",
  t.name, t.description, t.status, t.start_on::text AS "startOn", t.due_on::text AS "dueOn",
  t.completed_at AS "completedAt"`;
// 截止日字段无查看权时不得按它排序（顺序会泄露相对先后），改按阶段与任务序。
const taskOrder = (viewable: Viewable) =>
  canOrderBy(viewable, 'dueOn')
    ? sql`t.due_on, t.stage_sequence, t.sequence, t.id`
    : sql`t.stage_sequence, t.sequence, t.id`;
// 即将到期：进行中计划里已开启（open）的任务；尚未开启（scheduled）的不算“可执行”。
const RUNNING = sql`p.status = 'active' AND t.status = 'open'`;
// 过期未完成（§7.3）：进行中计划里未完成的任务，含错过开启调度而仍为 scheduled 的；已完成、已终止不算。
const UNFINISHED = sql`p.status = 'active' AND t.status IN ('scheduled', 'open')`;
// 未发起的候选事实（§7.3）：周期当前有效（今日有效的正是本周期的任职记录、入职日已到）、周期本身由入职 / 重聘 /
// 退休返聘 / 实习转正开出，且按最新快照核对人员状态为试用、正式、非正式、入职未取消，即入职或转正已实际办理。
// 待入职（含到期未办理、已取消）、调出、待调入、退休、离职都不是已生效的入职或转正事实。
const CANDIDATE_STATUSES = sql`cur.employee_status IN (2, 3, 12)`;
const entryKinds = () =>
  sql.join(
    ENTRY_LIKE_KINDS.map((kind) => sql`${kind}`),
    sql`, `,
  );

function taskFilters(query: ViewQuery): SQL[] {
  return [
    query.stageKey ? sql`t.stage_key = ${query.stageKey}::uuid` : sql`true`,
    query.status ? sql`t.status = ${query.status}` : sql`true`,
    query.dueFrom ? sql`t.due_on >= ${query.dueFrom}::date` : sql`true`,
    query.dueTo ? sql`t.due_on <= ${query.dueTo}::date` : sql`true`,
  ];
}

/** 与计划详情一致：归档方案仍核当前和发起时的完整范围，空范围不披露。 */
function reminderVisibleSql(scope?: ModuleScope) {
  if (!scope) return sql`false`;
  const frozen = sql`CASE WHEN jsonb_typeof(p.snapshot->'orgIds') = 'array'
    THEN p.snapshot->'orgIds' ELSE '[]'::jsonb END`;
  const current = sql`SELECT o.org_id FROM onboarding_integration_scope_orgs o
    WHERE o.tenant_id = p.tenant_id AND o.scheme_id = p.scheme_id`;
  const visible = scopeSql(scope, { org: sql`targets.org_id` });
  return sql`EXISTS (SELECT 1 FROM onboarding_integration_schemes s
    WHERE s.tenant_id = p.tenant_id AND s.id = p.scheme_id AND EXISTS (${current})
      AND jsonb_array_length(${frozen}) BETWEEN 1 AND 50
      AND NOT EXISTS (
        SELECT 1 FROM (${current} UNION ALL
          SELECT CASE WHEN audit_is_uuid(value) THEN value::uuid END FROM jsonb_array_elements_text(${frozen})
        ) targets WHERE targets.org_id IS NULL OR NOT ${visible}
      ))`;
}

function source(tenantId: string, view: ViewName, query: ViewQuery, viewable: Viewable): Source {
  const tenant = sql`c.tenant_id = ${tenantId}`;
  const today = sql`${query.today}::date`;
  switch (view) {
    case 'initiated':
      return {
        // 每周期只取最新一次发起（attempt 最大），含进行中、已完成、已终止。
        select: sql`p.id, p.revision, p.staff_id AS "cycleId", p.scheme_id AS "schemeId", p.snapshot->'name' AS name,
          p.status, p.entry_on::text AS "startOn",
          CASE WHEN p.status = 'completed' THEN p.ended_at END AS "completedAt"`,
        from: planFrom(query.today),
        where: sql`${tenant} AND p.attempt = (SELECT max(m.attempt) FROM onboarding_integration_plans m
          WHERE m.tenant_id = p.tenant_id AND m.staff_id = p.staff_id)`,
        order: sql`p.started_at DESC, p.id`,
      };
    case 'due-soon':
      // F-087〔21〕：配置不可见时固定看租户今日和明日（F-585），列表与两处计数共用此窗口。
      return {
        select: TASK_SELECT,
        from: taskFrom(query.today),
        where: sql`${tenant} AND ${RUNNING} AND t.due_on >= ${today}
          AND t.due_on <= ${today} + CASE WHEN ${reminderVisibleSql(query.reminderScope)}
            THEN COALESCE(t.reminder_days, 0) ELSE 1 END`,
        order: taskOrder(viewable),
      };
    case 'overdue':
      return {
        select: TASK_SELECT,
        from: taskFrom(query.today),
        where: sql`${tenant} AND ${UNFINISHED} AND t.due_on < ${today}`,
        order: taskOrder(viewable),
      };
    case 'tasks':
      return {
        select: TASK_SELECT,
        from: taskFrom(query.today),
        where: sql`${tenant} AND ${sql.join(taskFilters(query), sql` AND `)}`,
        order: taskOrder(viewable),
      };
    case 'not-started':
      return {
        select: sql`c.id AS "cycleId", c.entry_date::text AS "startOn",
          e.revision AS "employeeRevision"`,
        from: sql`FROM employment_cycles c ${currentRecordSql(query.today)}`,
        where: sql`${tenant} AND c.entry_date <= ${today} AND cur.effective AND ${CANDIDATE_STATUSES}
          AND cur.entry_status IS DISTINCT FROM 1 AND c.entry_type IN (${entryKinds()})
          AND NOT EXISTS (
            SELECT 1 FROM onboarding_integration_plans m WHERE m.tenant_id = c.tenant_id AND m.staff_id = c.id)`,
        order: canOrderBy(viewable, 'startOn') ? sql`c.entry_date, c.id` : sql`c.id`,
      };
  }
}

export async function listIntegrationView(
  tx: Tx,
  tenantId: string,
  scopes: PlanViewScopes,
  view: ViewName,
  query: ViewQuery,
  page: { limit: number; offset: number },
  viewable: Viewable,
) {
  const { select, from, where, order } = source(tenantId, view, query, viewable);
  const visible = planVisibleSql(scopes);
  const name = personnelHooks.currentName(tenantId, sql`e.id`, sql`e.name`);
  const items = rowsOf<ViewRow>(
    await tx.execute(sql`SELECT ${select}, ${name} AS "employeeName", e.code AS "employeeCode" ${from}
      JOIN employment_employees e ON e.tenant_id = c.tenant_id AND e.id = c.employee_id
      WHERE ${where} AND ${visible} ORDER BY ${order} LIMIT ${page.limit} OFFSET ${page.offset}`),
  );
  return { items, total: await countView(tx, tenantId, scopes, view, query, viewable) };
}

async function countView(
  tx: Tx,
  tenantId: string,
  scopes: PlanViewScopes,
  view: ViewName,
  query: ViewQuery,
  viewable: Viewable,
) {
  const { from, where } = source(tenantId, view, query, viewable);
  const visible = planVisibleSql(scopes);
  const [row] = rowsOf<{ count: number }>(
    await tx.execute(sql`SELECT count(*)::int AS count ${from} WHERE ${where} AND ${visible}`),
  );
  return row!.count;
}

/** 页签条数：与列表同一来源与范围谓词；依赖未授权字段才能圈定成员的视图不出现（不回条数，也不回 0）。 */
export async function countIntegrationViews(
  tx: Tx,
  tenantId: string,
  scopes: PlanViewScopes,
  today: string,
  viewable: Viewable,
  resolveReminderScope: () => Promise<ModuleScope | undefined>,
) {
  const counts: Partial<Record<ViewName, number>> = {};
  for (const view of VIEW_NAMES) {
    if (!viewAvailable(view, viewable)) continue;
    // 已发起覆盖范围内所有有计划的周期。没有可见计划时无需查询设置权。
    if (view === 'due-soon' && counts.initiated === 0) {
      counts[view] = 0;
      continue;
    }
    const query = view === 'due-soon' ? { today, reminderScope: await resolveReminderScope() } : { today };
    counts[view] = await countView(tx, tenantId, scopes, view, query, viewable);
  }
  return counts;
}
