/** F-648 / F-693：让确认人的员工范围解析超过有界上限（413）的夹具，真实授权器测试共用。 */
import { sql, withTenant } from '@italent/db';
import { type World360 } from '../AC-360-support.js';

/**
 * 让该账号的范围解析超过有界上限而抛 413（PAYLOAD_TOO_LARGE）：给其管理单元再挂 200 个范围根（合成组织，共 201 > 200 个根，
 * 与“包含下级后超过 20,000 个组织”走同一类有界解析错误，造数便宜）。须在 withScope 之后调用。
 */
export async function exceedScopeLimit(w: World360, userId: string) {
  await withTenant(w.db, w.tenantId, async (tx) => {
    const tid = w.tenantId;
    await tx.execute(sql`INSERT INTO org_objects(id,tenant_id)
      SELECT md5(${tid}||'bulk'||g)::uuid,${tid} FROM generate_series(1,200) g`);
    await tx.execute(sql`INSERT INTO permission_mou_org_refs(tenant_id,mou_id,org_id,dimension,include_descendants)
      SELECT ${tid},s.mou_id,md5(${tid}||'bulk'||g)::uuid,'admin',true
      FROM permission_user_app_scopes s CROSS JOIN generate_series(1,200) g
      WHERE s.tenant_id=${tid} AND s.user_id=${userId}::uuid AND s.app_code='TenantBase'`);
  });
}

export async function withScope(w: World360, userId: string, orgId: string) {
  await w.ok(
    w.enterprise('PUT', `/scopes/${userId}/TenantBase`, {
      ifMatch: 0,
      body: { kind: 'org_range', orgRanges: [{ orgId, includeDescendants: true }] },
    }),
  );
}
