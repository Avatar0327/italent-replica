import { sql, type Tx } from '@italent/db';
import { rowsOf } from '../employment/record-store.js';
import { CURRENT_RECORD, planMissing, planVisibleSql, type PlanScopes } from './integration-views-access.js';

/**
 * R2-T01 §7.3 计划详情：计划头、全部任务（含终止与已完成）、同周期各次发起的历史。
 * 员工须在两个对象的数据范围内，范围外与不存在同为 404；`snapshot` 即冻结的方案，不随后续改方案变化。
 */
export async function readIntegrationPlan(tx: Tx, tenantId: string, scopes: PlanScopes, id: string) {
  const visible = planVisibleSql(scopes);
  const [head] = rowsOf<Record<string, unknown> & { cycleId: string }>(
    await tx.execute(sql`
    SELECT p.id, p.revision, p.staff_id AS "cycleId", p.scheme_id AS "schemeId", p.snapshot->'name' AS name,
      p.status, p.entry_on::text AS "startOn", p.attempt, p.origin,
      CASE WHEN p.status = 'completed' THEN p.ended_at END AS "completedAt", p.snapshot
    FROM onboarding_integration_plans p
    JOIN employment_cycles c ON c.tenant_id = p.tenant_id AND c.id = p.staff_id ${CURRENT_RECORD}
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
