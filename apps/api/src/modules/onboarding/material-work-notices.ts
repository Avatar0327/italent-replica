import { sql, type Tx } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { EMPLOYMENT_OBJECT } from '../employment/context.js';
import {
  authorizeInTransaction,
  resolveModuleScopeInTransaction,
  type ModuleScope,
} from '../permission/module-access.js';
import { MATERIAL, materialEntryScope, materialReadScope } from './material-list.js';

export const MATERIAL_NOTICE_BUSINESS = 'onboarding_material';
const materialNotice = sql`n.business_type = ${MATERIAL_NOTICE_BUSINESS}`;
const otherNotice = sql`n.business_type IS DISTINCT FROM ${MATERIAL_NOTICE_BUSINESS}`;

function scopedRecord(tenantId: string, recordId: SQL, scopes: readonly ModuleScope[]) {
  const department = sql`COALESCE(snap.department_id,r.department_id)`;
  return sql`EXISTS (
    SELECT 1 FROM employment_records r
    JOIN employment_timeline t ON t.tenant_id=r.tenant_id AND t.record_id=r.id
    LEFT JOIN LATERAL (
      SELECT p.department_id FROM employment_payload_versions p
      WHERE p.tenant_id=r.tenant_id AND p.business_id=r.id AND p.is_record_snapshot
      ORDER BY p.version_no DESC LIMIT 1
    ) snap ON true
    WHERE r.tenant_id=${tenantId} AND r.employee_id=c.employee_id AND r.id=${recordId}
      AND ${sql.join(
        scopes.map((scope) => materialEntryScope(tenantId, scope, department)),
        sql` AND `,
      )}
  )`;
}

export async function materialNoticeReader(tx: Tx, deps: TenantRouteDeps, ctx: TenantContext) {
  const auth = authorizeInTransaction(deps.authorize, tx);
  const noNames = sql`NULL::text[]`;
  if (
    !(await auth({ ...ctx, action: 'object.view', resource: EMPLOYMENT_OBJECT })) ||
    !(await auth({ ...ctx, action: 'object.view', resource: MATERIAL }))
  )
    return { filter: otherNotice, names: noNames };
  const entry = await resolveModuleScopeInTransaction(deps, ctx, tx, EMPLOYMENT_OBJECT, `${EMPLOYMENT_OBJECT}.detail`);
  const { scope: material, fields } = await materialReadScope(tx, deps, ctx, `${MATERIAL}.detail`);
  const scopes = [entry, material];
  const today = tenantLocalDate(deps.clock(), ctx.timezone);
  const phaseRecord = sql`CASE WHEN c.state='hired' THEN c.hired_record_id ELSE c.current_business_id END`;
  const currentRecord = sql`(
    SELECT current.record_id FROM employment_timeline current
    WHERE current.tenant_id=c.tenant_id AND current.employee_id=c.employee_id AND current.start_date<=${today}::date
    ORDER BY current.start_date DESC,current.sort_order DESC LIMIT 1
  )`;
  return {
    filter: sql`(${otherNotice} OR EXISTS (
      SELECT 1 FROM permission_user_person_links l JOIN onboarding_entry_cases c ON c.tenant_id=l.tenant_id
        AND c.employee_id=l.employee_id AND c.id=n.business_id AND c.state<>'deleted'
      WHERE l.tenant_id=n.tenant_id AND l.user_id=${ctx.userId}::uuid
        AND ${scopedRecord(ctx.tenantId, phaseRecord, scopes)}
        AND (c.state<>'hired' OR ${scopedRecord(ctx.tenantId, currentRecord, scopes)})
    ))`,
    names: !fields || fields.has('definitionId') ? liveMaterialNoticeNames() : noNames,
  };
}

function liveMaterialNoticeNames() {
  return sql`CASE WHEN ${materialNotice} THEN ARRAY(
    SELECT m.definition_name FROM onboarding_material_items m
    JOIN onboarding_entry_cases c ON c.tenant_id=m.tenant_id AND c.id=m.case_id
    JOIN onboarding_material_rules rule ON rule.tenant_id=m.tenant_id AND rule.id=m.rule_id
    WHERE m.tenant_id=n.tenant_id AND m.case_id=n.business_id AND m.status<>'received'
      AND (n.payload->>'day' IS NULL OR (
        rule.enabled AND NOT rule.archived AND rule.remind_after_hire
        AND (n.payload->>'day')::date - c.hired_on < rule.remind_days
      ))
    ORDER BY m.position,m.id
  ) END`;
}

export function renderMaterialNotice(names: unknown) {
  const body =
    Array.isArray(names) && names.length ? `以下入职材料尚未办结：${names.join('、')}` : '有入职材料尚未办结';
  return { title: '入职材料催办', body, sender: null };
}
