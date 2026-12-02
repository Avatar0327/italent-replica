import { sql, type Tx } from '@italent/db';
import { effectiveOrigin } from '@italent/domain';
import { appendFieldOrigins, loadFieldOrigins } from './field-origin-store.js';
import { pendingAfterSource } from './pending-execution-order.js';
import { columnName } from './read-model.js';
import { rowsOf, type LockedEmploymentBusiness } from './record-store.js';
import type { EmploymentContext } from './types.js';

interface Target {
  businessId: string;
  payloadVersionId: string;
  recordId: string | null;
  fields: Record<string, unknown>;
  fieldCodes: string[];
}

function currentValue(fields: Record<string, unknown>, fieldCode: string): unknown {
  const [group, field] = fieldCode.split(':', 2);
  if (group === 'custom') return (fields.custom_fields as Record<string, unknown> | undefined)?.[field!] ?? null;
  const value = fields[columnName(field!)];
  return field === 'workYearCompanyBefore' ? Number(value ?? 0) : (value ?? null);
}

export async function retainDeletedSource(tx: Tx, ctx: EmploymentContext, source: LockedEmploymentBusiness) {
  const targets = rowsOf<Target>(
    await tx.execute(sql`
      WITH dependencies AS (
        SELECT o.business_id, array_agg(DISTINCT o.field_code ORDER BY o.field_code) AS fields
        FROM employment_field_origins o
        WHERE o.tenant_id=${ctx.tenantId} AND o.employee_id=${source.employeeId}::uuid
          AND o.business_id<>${source.id}::uuid
          AND (o.source_business_id=${source.id}::uuid OR o.source_record_id=${source.id}::uuid)
        GROUP BY o.business_id
      )
      SELECT d.business_id AS "businessId", target_payload.id AS "payloadVersionId", r.id AS "recordId",
        CASE WHEN r.id IS NULL THEN to_jsonb(target_payload) ELSE COALESCE(snap.body, to_jsonb(r)) END AS fields,
        d.fields AS "fieldCodes"
      FROM dependencies d
      JOIN LATERAL (
        SELECT * FROM employment_payload_versions WHERE tenant_id=${ctx.tenantId}
          AND employee_id=${source.employeeId}::uuid AND business_id=d.business_id
        ORDER BY version_no DESC LIMIT 1
      ) target_payload ON true
      JOIN LATERAL (
        SELECT state FROM employment_state_events WHERE tenant_id=target_payload.tenant_id
          AND employee_id=target_payload.employee_id AND business_id=target_payload.business_id
        ORDER BY event_no DESC LIMIT 1
      ) s ON true
      LEFT JOIN employment_records r ON r.tenant_id=target_payload.tenant_id
        AND r.employee_id=target_payload.employee_id AND r.id=target_payload.business_id
      LEFT JOIN employment_timeline t ON t.tenant_id=r.tenant_id AND t.employee_id=r.employee_id AND t.record_id=r.id
      LEFT JOIN employment_timeline anchor ON anchor.tenant_id=target_payload.tenant_id
        AND anchor.employee_id=target_payload.employee_id
        AND anchor.record_id=${source.id}::uuid
      LEFT JOIN LATERAL (
        SELECT to_jsonb(v) AS body FROM employment_payload_versions v
        WHERE v.tenant_id=r.tenant_id AND v.employee_id=r.employee_id AND v.business_id=r.id AND v.is_record_snapshot
        ORDER BY v.version_no DESC LIMIT 1
      ) snap ON true
      WHERE (s.state='effective' AND r.id IS NOT NULL AND (
          (t.start_date,t.sort_order)>(anchor.start_date,anchor.sort_order)
          OR ((t.record_id IS NULL OR anchor.record_id IS NULL)
            AND employment_follows(target_payload.tenant_id,${source.id}::uuid,r.id))
        ))
        OR (s.state IN ('draft','in_review','approved','rejected') AND r.id IS NULL
          AND ${pendingAfterSource(
            ctx,
            {
              businessId: source.id,
              effectiveDate: sql`COALESCE(anchor.start_date,${source.payload.effectiveDate}::date)`,
            },
            {
              businessId: sql`target_payload.business_id`,
              kind: sql`target_payload.kind`,
              effectiveDate: sql`target_payload.effective_date`,
            },
          )})
      ORDER BY d.business_id
    `),
  );
  for (const { businessId, payloadVersionId, recordId, fields, fieldCodes } of targets) {
    const origins = await loadFieldOrigins(tx, ctx, businessId, fieldCodes);
    await appendFieldOrigins(
      tx,
      ctx,
      fieldCodes.flatMap((fieldCode) => {
        const writer = effectiveOrigin(origins.get(fieldCode)).lastWriter;
        if (!writer || (writer.sourceBusinessId !== source.id && writer.sourceRecordId !== source.id)) return [];
        return [
          {
            employeeId: source.employeeId,
            businessId,
            payloadVersionId,
            recordId: recordId ?? undefined,
            fieldCode,
            originKind: 'retain',
            value: currentValue(fields, fieldCode),
            refSeq: writer.seq,
            reason: 'source-deleted',
          },
        ];
      }),
    );
  }
}
