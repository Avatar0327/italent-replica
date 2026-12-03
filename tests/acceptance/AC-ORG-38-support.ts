import { sql, withTenant, type Db } from '@italent/db';
import { expect } from 'vitest';
import { resultRows } from './AC-ORG-people-support.js';
import type { ActivationWorld } from './AC-TRF-activation-support.js';
import { tenantApi } from './support/tenant-api.js';

export async function rename(
  w: ActivationWorld,
  org: { id: string; revision: number; name: string },
  effectiveDate: string,
) {
  const api = tenantApi(w.db, { clock: () => new Date('2026-10-01T01:00:00Z') });
  const response = await api.request('PATCH', `/api/tenant/org/organizations/${org.id}`, {
    user: w.session.user.id,
    tenant: w.session.tenant.id,
    ifMatch: org.revision,
    body: { name: `${org.name}改名`, effectiveDate, addEmployment: true },
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as typeof org;
}

export async function edit(w: ActivationWorld, id: string, fields: Record<string, unknown>) {
  const { revision } = await w.session.record(id);
  const response = await w.session.request('PATCH', `/records/${id}`, { ifMatch: revision, body: { fields } });
  expect(response.status, await response.clone().text()).toBe(200);
}

export function landingState(db: Db, tenant: string, employee: string) {
  return withTenant(db, tenant, async (tx) => ({
    payloads: resultRows<{ id: string; version: number; date: string }>(
      await tx.execute(sql`SELECT business_id AS id, version_no AS version, effective_date::text AS date
        FROM employment_payload_versions WHERE tenant_id=${tenant} AND employee_id=${employee}
        ORDER BY business_id, version_no`),
    ),
    timeline: resultRows<{ id: string; date: string; order: number }>(
      await tx.execute(sql`SELECT record_id AS id, start_date::text AS date, sort_order AS "order"
        FROM employment_timeline WHERE tenant_id=${tenant} AND employee_id=${employee}
        ORDER BY start_date, sort_order`),
    ),
    origins: resultRows<{ id: string; field: string; kind: string; source: string | null; value: unknown }>(
      await tx.execute(sql`SELECT business_id AS id, field_code AS field, origin_kind AS kind,
        source_record_id AS source, value FROM employment_field_origins
        WHERE tenant_id=${tenant} AND employee_id=${employee} ORDER BY seq`),
    ),
    commands: resultRows<{ source: string; trigger: string; targets: number }>(
      await tx.execute(sql`SELECT source_business_id AS source, trigger, target_count AS targets
        FROM employment_propagation_commands WHERE tenant_id=${tenant} AND employee_id=${employee} ORDER BY seq`),
    ),
  }));
}
