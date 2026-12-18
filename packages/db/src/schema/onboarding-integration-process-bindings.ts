import { sql } from 'drizzle-orm';
import { check, foreignKey, integer, pgTable, primaryKey, text, unique, uuid } from 'drizzle-orm/pg-core';
import { approvalInstances } from './approval.js';
import { onboardingIntegrationTasks } from './onboarding-integration-plans.js';

/** F-617 §2 / §4：每次新发起保留一代绑定，批准回执以实例 revision 去重。 */
export const onboardingIntegrationProcessBindings = pgTable(
  'onboarding_integration_process_bindings',
  {
    tenantId: uuid('tenant_id').notNull(),
    taskId: uuid('task_id').notNull(),
    launchNo: integer('launch_no').notNull(),
    approvalType: text('approval_type').notNull(),
    businessType: text('business_type').notNull(),
    businessId: uuid('business_id').notNull(),
    approvalInstanceId: uuid('approval_instance_id').notNull(),
    approvalReceiptRevision: integer('approval_receipt_revision'),
    approvalReceiptResult: text('approval_receipt_result', { enum: ['completed', 'discarded'] }),
  },
  (t) => [
    primaryKey({ name: 'onboarding_process_binding_pk', columns: [t.tenantId, t.taskId, t.launchNo] }),
    unique('onboarding_process_binding_instance').on(t.tenantId, t.approvalInstanceId),
    unique('onboarding_process_binding_business').on(t.tenantId, t.businessType, t.businessId),
    foreignKey({
      name: 'onboarding_process_binding_task_fk',
      columns: [t.tenantId, t.taskId],
      foreignColumns: [onboardingIntegrationTasks.tenantId, onboardingIntegrationTasks.id],
    }),
    foreignKey({
      name: 'onboarding_process_binding_instance_fk',
      columns: [t.tenantId, t.approvalInstanceId],
      foreignColumns: [approvalInstances.tenantId, approvalInstances.id],
    }),
    check('onboarding_process_binding_launch', sql`${t.launchNo} > 0`),
    check(
      'onboarding_process_binding_receipt',
      sql`(${t.approvalReceiptRevision} IS NULL) = (${t.approvalReceiptResult} IS NULL)
        AND (${t.approvalReceiptRevision} IS NULL OR ${t.approvalReceiptRevision} > 0)
        AND (${t.approvalReceiptResult} IS NULL OR ${t.approvalReceiptResult} IN ('completed', 'discarded'))`,
    ),
  ],
);
