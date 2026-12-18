import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { employmentProbationAssessments } from './employment-probation.js';
import { employmentBusinessObjects, employmentCycles } from './employment.js';
import { onboardingIntegrationSchemes } from './onboarding-integration-schemes.js';
import { onboardingIntegrationTaskPool } from './onboarding-integration-pool.js';
import { tenantMemberships, tenants } from './tenancy.js';

const planStatuses = ['active', 'completed', 'terminated'] as const;
const taskStatuses = ['scheduled', 'open', 'completed', 'terminated'] as const;
const origins = ['manual', 'auto'] as const;

export type IntegrationPlanSnapshot = Readonly<Record<string, unknown>>;

const id = () => uuid('id').defaultRandom().primaryKey();
const tenantId = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id);
const utc = (name: string) => timestamp(name, { withTimezone: true }).notNull().defaultNow();

/**
 * R2-T01 §3.3 / §7.2：每次发起生成一个 attempt。方案与阶段在 `snapshot` 冻结，后续改方案、任务池不影响已发起计划；
 * `staff_id` 即任职周期 ID。每周期至多一条进行中计划由部分唯一索引兜底。
 */
export const onboardingIntegrationPlans = pgTable(
  'onboarding_integration_plans',
  {
    id: id(),
    tenantId: tenantId(),
    employeeId: uuid('employee_id').notNull(),
    staffId: uuid('staff_id').notNull(),
    sourceBusinessId: uuid('source_business_id'),
    // 库级 FK 指向方案；被引用的方案只归档不物理删除（DEC-983），历史计划按本表快照读取。
    schemeId: uuid('scheme_id').notNull(),
    schemeRevision: integer('scheme_revision').notNull(),
    entryOn: date('entry_on', { mode: 'string' }).notNull(),
    attempt: integer('attempt').notNull(),
    status: text('status', { enum: planStatuses }).notNull().default('active'),
    origin: text('origin', { enum: origins }).notNull(),
    startKey: text('start_key'),
    snapshot: jsonb('snapshot').$type<IntegrationPlanSnapshot>().notNull(),
    startedAt: utc('started_at'),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    revision: integer('revision').notNull().default(1),
    createdBy: uuid('created_by').notNull(),
    createdAt: utc('created_at'),
    updatedAt: utc('updated_at'),
  },
  (t) => [
    unique('onboarding_plan_tenant_id').on(t.tenantId, t.id),
    unique('onboarding_plan_attempt').on(t.tenantId, t.staffId, t.attempt),
    foreignKey({
      name: 'onboarding_plan_cycle_fk',
      columns: [t.tenantId, t.employeeId, t.staffId],
      foreignColumns: [employmentCycles.tenantId, employmentCycles.employeeId, employmentCycles.id],
    }),
    foreignKey({
      name: 'onboarding_plan_scheme_fk',
      columns: [t.tenantId, t.schemeId],
      foreignColumns: [onboardingIntegrationSchemes.tenantId, onboardingIntegrationSchemes.id],
    }),
    // 来源业务必须属于同一员工；不回填历史（DEC-402）。
    foreignKey({
      name: 'onboarding_plan_source_business_fk',
      columns: [t.tenantId, t.employeeId, t.sourceBusinessId],
      foreignColumns: [
        employmentBusinessObjects.tenantId,
        employmentBusinessObjects.employeeId,
        employmentBusinessObjects.id,
      ],
    }),
    foreignKey({
      name: 'onboarding_plan_creator_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [tenantMemberships.tenantId, tenantMemberships.userId],
    }),
    uniqueIndex('onboarding_plan_one_active')
      .on(t.tenantId, t.staffId)
      .where(sql`${t.status} = 'active'`),
    uniqueIndex('onboarding_plan_start_key')
      .on(t.tenantId, t.staffId, t.startKey)
      .where(sql`${t.startKey} IS NOT NULL`),
    index('onboarding_plan_employee').on(t.tenantId, t.employeeId, t.staffId, t.attempt),
    check(
      'onboarding_plan_values',
      sql`${t.status} IN ('active','completed','terminated') AND ${t.origin} IN ('manual','auto')
      AND ${t.attempt} > 0 AND ${t.revision} > 0 AND ${t.schemeRevision} > 0
      AND jsonb_typeof(${t.snapshot}) = 'object'
      AND (${t.status} = 'active') = (${t.endedAt} IS NULL)`,
    ),
  ],
);

/**
 * 任务冻结任务池与方案任务的名称、说明、动作和员工可见性；`task_key` 是方案任务（stage_task）的稳定标识，
 * 重新发起时按它追溯已完成事项。办理人与待办由 16b-3a 解算，这里不建表。
 */
export const onboardingIntegrationTasks = pgTable(
  'onboarding_integration_tasks',
  {
    id: id(),
    tenantId: tenantId(),
    planId: uuid('plan_id').notNull(),
    taskKey: uuid('task_key').notNull(),
    stageKey: uuid('stage_key').notNull(),
    stageSequence: integer('stage_sequence').notNull(),
    stageName: text('stage_name').notNull(),
    sequence: integer('sequence').notNull(),
    poolTaskId: uuid('pool_task_id').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    category: text('category').notNull(),
    action: jsonb('action').$type<Readonly<Record<string, unknown>>>(),
    assignee: jsonb('assignee').$type<Readonly<Record<string, unknown>>>().notNull(),
    employeeVisible: boolean('employee_visible').notNull(),
    reminderDays: integer('reminder_days'),
    startOn: date('start_on', { mode: 'string' }).notNull(),
    dueOn: date('due_on', { mode: 'string' }).notNull(),
    status: text('status', { enum: taskStatuses }).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    result: jsonb('result').$type<Readonly<Record<string, unknown>>>(),
    carriedFromTaskId: uuid('carried_from_task_id'),
    assessmentId: uuid('assessment_id'),
    assessmentReceiptAt: timestamp('assessment_receipt_at', { withTimezone: true }),
    revision: integer('revision').notNull().default(1),
    createdAt: utc('created_at'),
    updatedAt: utc('updated_at'),
  },
  (t) => [
    unique('onboarding_task_tenant_id').on(t.tenantId, t.id),
    unique('onboarding_task_plan_key').on(t.tenantId, t.planId, t.taskKey),
    foreignKey({
      name: 'onboarding_task_plan_fk',
      columns: [t.tenantId, t.planId],
      foreignColumns: [onboardingIntegrationPlans.tenantId, onboardingIntegrationPlans.id],
    }),
    // 关联或生成过的任务池条目不可删除（R2-T01 §3.3）。
    foreignKey({
      name: 'onboarding_task_pool_fk',
      columns: [t.tenantId, t.poolTaskId],
      foreignColumns: [onboardingIntegrationTaskPool.tenantId, onboardingIntegrationTaskPool.id],
    }).onDelete('restrict'),
    unique('onboarding_task_assessment_unique').on(t.tenantId, t.assessmentId),
    foreignKey({
      name: 'onboarding_task_assessment_fk',
      columns: [t.tenantId, t.assessmentId],
      foreignColumns: [employmentProbationAssessments.tenantId, employmentProbationAssessments.id],
    }),
    index('onboarding_task_plan').on(t.tenantId, t.planId, t.stageSequence, t.sequence, t.id),
    index('onboarding_task_start').on(t.tenantId, t.status, t.startOn, t.id),
    index('onboarding_task_due').on(t.tenantId, t.status, t.dueOn, t.id),
    index('onboarding_task_pool').on(t.tenantId, t.poolTaskId),
    check(
      'onboarding_task_values',
      sql`${t.status} IN ('scheduled','open','completed','terminated') AND ${t.revision} > 0
      AND ${t.startOn} <= ${t.dueOn} AND (${t.status} = 'completed') = (${t.completedAt} IS NOT NULL)
      AND ${t.reminderDays} >= 0`,
    ),
  ],
);

export const onboardingIntegrationAssignees = pgTable(
  'onboarding_integration_assignees',
  {
    tenantId: uuid('tenant_id').notNull(),
    taskId: uuid('task_id').notNull(),
    userId: uuid('user_id').notNull(),
    active: boolean('active').notNull().default(true),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.taskId, table.userId], name: 'onboarding_integration_assignees_pk' }),
    foreignKey({
      name: 'onboarding_integration_assignees_task_fk',
      columns: [table.tenantId, table.taskId],
      foreignColumns: [onboardingIntegrationTasks.tenantId, onboardingIntegrationTasks.id],
    }),
    foreignKey({
      name: 'onboarding_integration_assignees_member_fk',
      columns: [table.tenantId, table.userId],
      foreignColumns: [tenantMemberships.tenantId, tenantMemberships.userId],
    }),
    index('onboarding_integration_assignees_inbox')
      .on(table.tenantId, table.userId, table.taskId)
      .where(sql`${table.active}`),
  ],
);
