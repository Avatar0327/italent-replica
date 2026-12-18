import { sql } from 'drizzle-orm';
import {
  check,
  date,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { employmentCycles } from './employment.js';
import { tenantMemberships, tenants } from './tenancy.js';

const utc = (name: string) => timestamp(name, { withTimezone: true });

/** BE-16 融入导师设计 §3。受托分派按关系 ID 指向该周期的历史事实。 */
export const onboardingIntegrationMentorRelations = pgTable(
  'onboarding_integration_mentor_relations',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    id: uuid('id').notNull().defaultRandom(),
    employeeId: uuid('employee_id').notNull(),
    staffId: uuid('staff_id').notNull(),
    mentorEmployeeId: uuid('mentor_employee_id').notNull(),
    mentorStaffId: uuid('mentor_staff_id').notNull(),
    startOn: date('start_on', { mode: 'string' }).notNull(),
    endOn: date('end_on', { mode: 'string' }),
    revision: integer('revision').notNull().default(1),
    createdBy: uuid('created_by').notNull(),
    createdAt: utc('created_at').notNull().defaultNow(),
    updatedBy: uuid('updated_by').notNull(),
    updatedAt: utc('updated_at').notNull().defaultNow(),
    revokedBy: uuid('revoked_by'),
    revokedAt: utc('revoked_at'),
  },
  (t) => [
    primaryKey({ name: 'onboarding_mentor_relations_pkey', columns: [t.tenantId, t.id] }),
    unique('onboarding_mentor_relation_assignment_key').on(
      t.tenantId,
      t.id,
      t.employeeId,
      t.staffId,
      t.mentorEmployeeId,
    ),
    foreignKey({
      name: 'onboarding_mentor_relation_subject_cycle_fk',
      columns: [t.tenantId, t.employeeId, t.staffId],
      foreignColumns: [employmentCycles.tenantId, employmentCycles.employeeId, employmentCycles.id],
    }),
    foreignKey({
      name: 'onboarding_mentor_relation_mentor_cycle_fk',
      columns: [t.tenantId, t.mentorEmployeeId, t.mentorStaffId],
      foreignColumns: [employmentCycles.tenantId, employmentCycles.employeeId, employmentCycles.id],
    }),
    foreignKey({
      name: 'onboarding_mentor_relation_creator_fk',
      columns: [t.tenantId, t.createdBy],
      foreignColumns: [tenantMemberships.tenantId, tenantMemberships.userId],
    }),
    foreignKey({
      name: 'onboarding_mentor_relation_updater_fk',
      columns: [t.tenantId, t.updatedBy],
      foreignColumns: [tenantMemberships.tenantId, tenantMemberships.userId],
    }),
    foreignKey({
      name: 'onboarding_mentor_relation_revoker_fk',
      columns: [t.tenantId, t.revokedBy],
      foreignColumns: [tenantMemberships.tenantId, tenantMemberships.userId],
    }),
    check('onboarding_mentor_relation_no_self', sql`${t.employeeId} <> ${t.mentorEmployeeId}`),
    check(
      'onboarding_mentor_relation_dates',
      sql`isfinite(${t.startOn}) AND (${t.endOn} IS NULL OR (isfinite(${t.endOn}) AND ${t.endOn} > ${t.startOn}))`,
    ),
    check('onboarding_mentor_relation_positive_revision', sql`${t.revision} > 0`),
    check('onboarding_mentor_relation_revocation_pair', sql`(${t.revokedBy} IS NULL) = (${t.revokedAt} IS NULL)`),
    // 排他与 FORCE RLS 由同一条 SQL 迁移建立。
    index('onboarding_mentor_relation_cycle_start').on(t.tenantId, t.staffId, t.startOn, t.id),
  ],
);
