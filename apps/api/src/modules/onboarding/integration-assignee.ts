import { sql, type onboardingIntegrationPlans, type onboardingIntegrationTasks, type Tx } from '@italent/db';
import { EMPLOYEE_STATUS, TERMINATING_EMPLOYEE_STATUSES } from '@italent/domain';
import type { z } from 'zod';
import { rowsOf, findCurrentRecord } from '../employment/read-model.js';
import type { EmploymentRecord } from '../employment/types.js';
import { userOfPerson } from '../approval/resolver.js';
import { integrationAssignee } from './integration-schemes-input.js';

export type IntegrationPlanRow = typeof onboardingIntegrationPlans.$inferSelect;
export type IntegrationTaskRow = typeof onboardingIntegrationTasks.$inferSelect;
type Rule = z.output<typeof integrationAssignee>;

export const MENTOR_UNAVAILABLE = 'INTEGRATION_MENTOR_UNAVAILABLE';
export const isMentorAssignee = (rule: Readonly<Record<string, unknown>>) =>
  rule.type === 'role' && rule.role === 'mentor';
const unavailable = [EMPLOYEE_STATUS.pendingEntry, ...TERMINATING_EMPLOYEE_STATUSES];

async function roleEmployee(tx: Tx, current: EmploymentRecord, day: string, role: string) {
  const { tenantId, fields } = current;
  if (role === 'direct_manager') return fields.directManagerId;
  const [org] = rowsOf<{ head: string | null; hrbp: string | null }>(
    await tx.execute(sql`
    SELECT person_in_charge_id AS head, hrbp_id AS hrbp FROM (
      SELECT person_in_charge_id, hrbp_id, enabled, stop_date FROM org_versions
      WHERE tenant_id = ${tenantId} AND org_id = ${fields.departmentId}::uuid AND start_date <= ${day}::date
      ORDER BY start_date DESC, version_no DESC LIMIT 1
    ) current_org WHERE enabled AND stop_date >= ${day}::date
  `),
  );
  return (role === 'department_head' ? org?.head : org?.hrbp) ?? null;
}

async function candidateUsers(tx: Tx, current: EmploymentRecord, day: string, rule: Rule) {
  const { tenantId } = current;
  if (rule.type === 'member') return sql`SELECT ${rule.id}::uuid AS user_id`;
  if (rule.type === 'identity')
    return sql`
    SELECT user_id FROM permission_grants WHERE tenant_id = ${tenantId}
      AND profile_id = ${rule.id}::uuid AND status = 'active'`;
  if (rule.type === 'employee' || rule.type === 'role') {
    const employeeId = rule.type === 'employee' ? current.employeeId : await roleEmployee(tx, current, day, rule.role);
    return sql`SELECT user_id FROM permission_user_person_links WHERE tenant_id = ${tenantId}
      AND employee_id = ${employeeId}::uuid`;
  }
  const column = sql.identifier(rule.type === 'position' ? 'position_id' : 'post_id');
  return sql`
    SELECT link.user_id FROM employment_timeline timeline
    JOIN employment_records record ON record.tenant_id = timeline.tenant_id AND record.id = timeline.record_id
    JOIN permission_user_person_links link
      ON link.tenant_id = record.tenant_id AND link.employee_id = record.employee_id
    JOIN LATERAL employment_record_status(record.tenant_id, record.id) state ON true
    LEFT JOIN LATERAL (
      SELECT version.id, version.${column} FROM employment_payload_versions version
      WHERE version.tenant_id = record.tenant_id AND version.business_id = record.id AND version.is_record_snapshot
      ORDER BY version.version_no DESC LIMIT 1
    ) snapshot ON true
    WHERE timeline.tenant_id = ${tenantId} AND timeline.valid_during @> ${day}::date
      AND record.service_type = 'primary' AND state.employee_status NOT IN (${sql.join(
        unavailable.map((code) => sql`${code}`),
        sql`, `,
      )})
      AND (CASE WHEN snapshot.id IS NULL THEN record.${column} ELSE snapshot.${column} END) = ${rule.id}::uuid
  `;
}

export async function resolveIntegrationAssignees(
  tx: Tx,
  plan: Pick<IntegrationPlanRow, 'tenantId' | 'employeeId' | 'staffId'>,
  task: Pick<IntegrationTaskRow, 'employeeVisible' | 'assignee'>,
  day: string,
  onlyUserId?: string,
) {
  if (isMentorAssignee(task.assignee)) return { code: MENTOR_UNAVAILABLE } as const;
  const current = await findCurrentRecord(tx, plan.tenantId, plan.employeeId, day);
  const parsed = integrationAssignee.safeParse(task.assignee);
  if (
    !parsed.success ||
    !current ||
    current.staffId !== plan.staffId ||
    current.employeeStatus === null ||
    unavailable.some((status) => status === current.employeeStatus)
  )
    return { code: 'INTEGRATION_ASSIGNEE_EMPTY' } as const;
  const owner = task.employeeVisible ? null : await userOfPerson(tx, plan.tenantId, plan.employeeId);
  const source = await candidateUsers(tx, current, day, parsed.data);
  const users = rowsOf<{ user_id: string }>(
    await tx.execute(sql`
    SELECT DISTINCT member.user_id FROM (${source}) choice
    JOIN tenant_memberships member ON member.tenant_id = ${plan.tenantId} AND member.user_id = choice.user_id
    WHERE member.status = 'active' AND tenant_account_active(member.user_id)
      AND ${onlyUserId ? sql`member.user_id = ${onlyUserId}::uuid` : sql`true`}
      AND member.user_id IS DISTINCT FROM ${owner}::uuid
      AND NOT EXISTS (
        SELECT 1 FROM permission_user_person_links link
        JOIN employment_timeline timeline ON timeline.tenant_id = link.tenant_id
          AND timeline.employee_id = link.employee_id AND timeline.valid_during @> ${day}::date
        JOIN LATERAL employment_record_status(timeline.tenant_id, timeline.record_id) state ON true
        WHERE link.tenant_id = member.tenant_id AND link.user_id = member.user_id
          AND state.employee_status IN (${sql.join(
            TERMINATING_EMPLOYEE_STATUSES.map((status) => sql`${status}`),
            sql`, `,
          )})
      )
    ORDER BY member.user_id
  `),
  ).map(({ user_id }) => user_id);
  return users.length ? { users } : ({ code: 'INTEGRATION_ASSIGNEE_EMPTY' } as const);
}
