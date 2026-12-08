import { sql, type Tx } from '@italent/db';
import { employmentCreator } from './context.js';
import type { RebuildActor } from './late-rebuild.js';
import type { LateWindow } from './late-transfer.js';
import { rowsOf } from './record-store.js';
import { visibleEmploymentRecords } from './visibility.js';
import type { EmploymentContext } from './types.js';

const hasGrant = (scope: Extract<RebuildActor, { kind: 'operator' }>['scope']) =>
  scope.all || scope.orgIds.length > 0 || scope.personIds.length > 0 || (scope.terms?.length ?? 0) > 0;

/**
 * F-036 §6.4「g／h 回退门禁的回执口径」（DEC-1147）：迟到离职 / 退休的区间拦路项对受限操作人只计其可见的。
 * 看不见的草稿或记录不使他遇到 REBUILD_REQUIRED，回执与“没有这些记录”一致；明细里也只列可见项。
 * 系统身份、范围里没有任何授权项的操作人（fail-closed）、看全部的操作人保持原窗口——前两者保守、后者本来就看得见全部。
 * 调用方保证 `actor` 是真实注入的操作人（EMPTY_ACTOR 不进来）；只在目标授权之后调用。
 */
export async function operatorVisibleWindow(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  actor: RebuildActor,
  window: LateWindow,
): Promise<LateWindow> {
  if (actor.kind === 'system' || actor.scope.all || !hasGrant(actor.scope) || !window.blockers.length) return window;
  const { scope } = actor;
  const usesCreator = scope.terms?.some((term) => term.dimension === 'using_user') ?? false;
  const creator = usesCreator ? employmentCreator(ctx.tenantId, sql`t.id`, true) : sql`NULL::uuid`;
  const ids = JSON.stringify(window.blockers.map(({ id }) => ({ id })));
  const rows = rowsOf<{ id: string; departmentId: string | null; creatorId: string | null }>(
    await tx.execute(sql`
      SELECT t.id, CASE WHEN r.id IS NULL THEN p.department_id ELSE r.department_id END AS "departmentId",
        ${creator} AS "creatorId"
      FROM jsonb_to_recordset(${ids}::jsonb) AS t(id uuid)
      LEFT JOIN employment_records r ON r.tenant_id=${ctx.tenantId} AND r.id=t.id
      LEFT JOIN LATERAL (SELECT department_id FROM employment_payload_versions p
        WHERE p.tenant_id=${ctx.tenantId} AND p.business_id=t.id ORDER BY p.version_no DESC LIMIT 1) p ON true`),
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  const visible = await visibleEmploymentRecords(
    tx,
    ctx.tenantId,
    scope,
    window.blockers.map(({ id }) => ({
      employeeId,
      departmentId: byId.get(id)?.departmentId ?? null,
      creatorId: byId.get(id)?.creatorId ?? null,
    })),
  );
  return { blockers: window.blockers.filter((_, index) => visible[index]), truncated: window.truncated };
}
