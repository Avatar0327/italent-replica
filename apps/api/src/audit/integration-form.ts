import { sql } from '@italent/db';
import type { SQL } from 'drizzle-orm';
import { myDelegationSql } from '../modules/onboarding/integration-task-access.js';
import type { TenantContext } from '../tenant-context.js';
import { ExactAuditFields } from './transfer-linkage.js';

export const INTEGRATION_PLAN_AUDIT_TYPE = 'onboarding-integration-plan';

export class IntegrationFormAuditFields extends ExactAuditFields {
  constructor(
    fields: Iterable<string>,
    private readonly formVisible: boolean,
  ) {
    super(fields);
  }

  override has(path: string) {
    if (path === 'formValues' || path.startsWith('formValues.')) return this.formVisible;
    return super.has(path);
  }
}

export function integrationFormVisibleSql(ctx: TenantContext) {
  const asUuid = (value: SQL) => sql`CASE WHEN audit_is_uuid(${value}) THEN (${value})::uuid END`;
  return sql`(audit_events.object_type = ${INTEGRATION_PLAN_AUDIT_TYPE}
    AND audit_events.action = 'onboarding.integration_plan.settle'
    AND audit_events.after ? 'formValues'
    AND EXISTS (
      SELECT 1 FROM onboarding_integration_plans p
      JOIN onboarding_integration_tasks t ON t.tenant_id = p.tenant_id AND t.plan_id = p.id
      WHERE p.tenant_id = audit_events.tenant_id AND p.id = (${asUuid(sql`audit_events.object_id`)})
        AND t.id = (${asUuid(sql`audit_events.after->>'taskId'`)}) AND (${myDelegationSql(ctx)})
    ))`;
}

export function integrationAuditFieldScope(fields: readonly string[], field: string | undefined, formVisible: SQL) {
  const path = sql`change->>'field'`;
  const match =
    field === undefined ? sql`true` : sql`(${path} = ${field} OR right(${path}, ${field.length + 1}) = ${`.${field}`})`;
  return sql`EXISTS (
    SELECT 1 FROM jsonb_array_elements(audit_events.changes) change
    WHERE (${path} = ANY(${`{${fields.join(',')}}`}::text[])
      OR (${formVisible} AND starts_with(${path}, 'formValues.'))) AND ${match}
  )`;
}
