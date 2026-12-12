import { sql, type Tx } from '@italent/db';
import { rowsOf } from '../employment/record-store.js';
import { personnelHooks } from '../employment/personnel-hooks.js';
import { planMissing, planVisibleForPlanSql, type PlanViewScopes } from './integration-views-access.js';
import type { ViewRow } from './integration-views-fields.js';

/**
 * R2-T01 §7.3 计划详情：计划头、全部任务（含终止与已完成）、同周期各次发起的历史。
 * 范围外与不存在同为 404；姓名工号随当前档案，方案仍取冻结快照。
 */
export async function readIntegrationPlan(tx: Tx, tenantId: string, scopes: PlanViewScopes, id: string, today: string) {
  const visible = planVisibleForPlanSql(scopes, today);
  const name = personnelHooks.currentName(tenantId, sql`e.id`, sql`e.name`);
  const [head] = rowsOf<
    ViewRow & {
      id: string;
      status: string;
      cycleId: string;
      schemeId: string;
      snapshot: Record<string, unknown>;
    }
  >(
    await tx.execute(sql`
    SELECT p.id, p.revision, p.staff_id AS "cycleId", p.scheme_id AS "schemeId", p.snapshot->'name' AS name,
      p.status, p.entry_on::text AS "startOn", p.attempt, p.origin, ${name} AS "employeeName", e.code AS "employeeCode",
      CASE WHEN p.status = 'completed' THEN p.ended_at END AS "completedAt", p.snapshot
    FROM onboarding_integration_plans p
    JOIN employment_employees e ON e.tenant_id = p.tenant_id AND e.id = p.employee_id
    WHERE p.tenant_id = ${tenantId} AND p.id = ${id} AND ${visible}`),
  );
  if (!head) throw planMissing();
  const tasks = rowsOf<Record<string, unknown>>(
    await tx.execute(sql`
    SELECT t.id, t.revision, t.stage_key AS "stageKey", t.stage_name AS "stageName", t.name, t.description,
      t.category, t.status, t.reminder_days AS "reminderDays", t.start_on::text AS "startOn",
      t.due_on::text AS "dueOn", t.completed_at AS "completedAt", t.carried_from_task_id AS "carriedFromTaskId"
    FROM onboarding_integration_tasks t WHERE t.tenant_id = ${tenantId} AND t.plan_id = ${id}
    ORDER BY t.stage_sequence, t.sequence, t.id`),
  );
  const history = rowsOf<Record<string, unknown>>(
    await tx.execute(sql`
    SELECT p.id, p.attempt, p.status, p.origin, p.started_at AS "startedAt", p.ended_at AS "endedAt"
    FROM onboarding_integration_plans p WHERE p.tenant_id = ${tenantId} AND p.staff_id = ${head.cycleId}
    ORDER BY p.attempt DESC`),
  );
  return { ...head, tasks, history };
}
