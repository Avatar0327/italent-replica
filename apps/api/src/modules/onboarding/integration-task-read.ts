import { sql, type Tx } from '@italent/db';
import type { TenantContext } from '../../tenant-context.js';
import { rowsOf } from '../employment/read-model.js';
import { resolveIntegrationAssignees } from './integration-assignee.js';
import { myDelegationSql, myPlanOwnerSql } from './integration-task-access.js';
import { integrationMissing } from './integration-task-lock.js';
import { canOrderBy } from './integration-views-fields.js';

type Fields = ReadonlySet<string> | undefined;
type Page = { readonly limit: number; readonly offset: number };
type PlanHead = { id: string; name: unknown };
type MyTask = Record<string, unknown> & { id: string; delegated: boolean };
type Viewer = TenantContext & { today: string };
type Assignment = {
  subject: Parameters<typeof resolveIntegrationAssignees>[1];
  rule: Parameters<typeof resolveIntegrationAssignees>[2];
};
const assignment = sql`jsonb_build_object('tenantId', p.tenant_id, 'employeeId', p.employee_id,
  'staffId', p.staff_id) AS subject,
  jsonb_build_object('employeeVisible', t.employee_visible, 'assignee', t.assignee) AS rule`;

async function stillAssigned(tx: Tx, ctx: Viewer, { subject, rule }: Assignment) {
  const current = await resolveIntegrationAssignees(tx, subject, rule, ctx.today, ctx.userId);
  return current.users?.includes(ctx.userId) === true;
}

const taskFrom = sql`FROM onboarding_integration_tasks t
  JOIN onboarding_integration_plans p ON p.tenant_id = t.tenant_id AND p.id = t.plan_id`;
const taskColumns = sql`t.id, t.name, t.description, t.status, t.revision, t.start_on::text AS "startOn",
  t.due_on::text AS "dueOn", t.completed_at AS "completedAt"`;
const headColumns = sql`p.id, p.snapshot->'name' AS name`;
const visible = (ctx: TenantContext) => sql`p.tenant_id = ${ctx.tenantId} AND ${myPlanOwnerSql(ctx)}
  AND EXISTS (SELECT 1 FROM onboarding_integration_tasks t
    WHERE t.tenant_id = p.tenant_id AND t.plan_id = p.id AND t.employee_visible)`;

function project(fields: Fields, dto: Record<string, unknown>) {
  return fields === undefined ? dto : Object.fromEntries(Object.entries(dto).filter(([name]) => fields.has(name)));
}

function projectTask(fields: Fields, { delegated, formFields, formValues, ...dto }: MyTask) {
  return {
    ...project(fields, dto),
    ...(delegated && formFields && (!fields || fields.has('formValues')) ? { formFields, formValues } : {}),
  };
}

export async function listMyIntegration(tx: Tx, ctx: Viewer, fields: Fields, page: Page) {
  const { limit, offset } = page;
  const items = rowsOf<PlanHead>(
    await tx.execute(sql`
    SELECT ${headColumns} FROM onboarding_integration_plans p WHERE ${visible(ctx)}
    ORDER BY p.started_at DESC, p.id LIMIT ${limit} OFFSET ${offset}
  `),
  );
  // F-087〔20〕只有仍有权的待办才占分页名额。排序与游标同步排除不可见的截止日。
  const byDate = canOrderBy(fields, 'dueOn');
  const order = byDate ? sql`t.due_on, t.id` : sql`t.id`;
  const batchSize = Math.min(50, limit);
  const todos: Record<string, unknown>[] = [];
  let skip = offset;
  let cursor = sql`true`;
  while (todos.length < limit) {
    const batch = rowsOf<Assignment & { id: string; dueOn: string }>(
      await tx.execute(sql`
    SELECT ${taskColumns}, ${assignment} ${taskFrom}
    JOIN onboarding_integration_assignees inbox ON inbox.tenant_id = t.tenant_id AND inbox.task_id = t.id
      AND inbox.user_id = ${ctx.userId}::uuid AND inbox.active
    WHERE t.tenant_id = ${ctx.tenantId} AND t.status = 'open' AND ${myDelegationSql(ctx)}
      AND ${cursor} ORDER BY ${order} LIMIT ${batchSize}
  `),
    );
    for (const { subject, rule, ...row } of batch) {
      if (!(await stillAssigned(tx, ctx, { subject, rule }))) continue;
      if (skip) skip--;
      else todos.push(row);
      if (todos.length === limit) break;
    }
    if (batch.length < batchSize) break;
    const last = batch.at(-1)!;
    cursor = byDate ? sql`(t.due_on, t.id) > (${last.dueOn}::date, ${last.id}::uuid)` : sql`t.id > ${last.id}::uuid`;
  }
  return { items: items.map((row) => project(fields, row)), todos: todos.map((row) => project(fields, row)) };
}

export async function readMyIntegrationPlan(tx: Tx, ctx: TenantContext, fields: Fields, id: string, page: Page) {
  const [head] = rowsOf<PlanHead>(
    await tx.execute(sql`
    SELECT ${headColumns} FROM onboarding_integration_plans p WHERE p.id = ${id}::uuid AND ${visible(ctx)}
  `),
  );
  if (!head) throw integrationMissing();
  const tasks = rowsOf<Record<string, unknown>>(
    await tx.execute(sql`
    SELECT ${taskColumns} ${taskFrom}
    WHERE p.tenant_id = ${ctx.tenantId} AND p.id = ${id}::uuid AND ${myPlanOwnerSql(ctx)} AND t.employee_visible
    ORDER BY t.stage_sequence, t.sequence, t.id LIMIT ${page.limit} OFFSET ${page.offset}
  `),
  );
  return { ...project(fields, head), tasks: tasks.map((row) => project(fields, row)) };
}

export async function readMyIntegrationTask(tx: Tx, ctx: Viewer, fields: Fields, id: string) {
  const [task] = rowsOf<MyTask & Assignment & { own: boolean }>(
    await tx.execute(sql`
    SELECT ${taskColumns}, ${assignment}, (t.employee_visible AND ${myPlanOwnerSql(ctx)}) AS own,
      t.action->'formFields' AS "formFields", t.result AS "formValues",
      (${myDelegationSql(ctx)}) AS delegated ${taskFrom}
    WHERE t.tenant_id = ${ctx.tenantId} AND t.id = ${id}::uuid
      AND ((t.employee_visible AND ${myPlanOwnerSql(ctx)}) OR (${myDelegationSql(ctx)}))
  `),
  );
  if (!task) throw integrationMissing();
  const { subject, rule, own, ...dto } = task;
  dto.delegated = dto.delegated && (await stillAssigned(tx, ctx, { subject, rule }));
  if (!own && !dto.delegated) throw integrationMissing();
  return projectTask(fields, dto);
}
