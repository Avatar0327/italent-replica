/**
 * F-648 确认人账号辅助：查绑定账号与撤销 / 停用命令要带的版本，授予“员工信息查看”。
 * 第 8 轮从 AC-360-F648-candidates-real-authorizer 抽出，历史改挂回归共用。
 */
import { sql, withTenant } from '@italent/db';
import { PERSONNEL_OBJECT } from '@italent/domain';
import { type ObjectPermissionBody, type World360 } from '../AC-360-support.js';
import { HR } from './f061.js';

const rowsOf = <T>(result: unknown) => (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as T[];

/** 员工当前绑定的账号及撤销成员 / 改账号状态命令要带的版本。 */
export async function accountOf(w: World360, employeeId: string) {
  const [bound] = rowsOf<{ user_id: string }>(
    await withTenant(w.db, w.tenantId, (tx) =>
      tx.execute(sql`SELECT user_id FROM permission_user_person_links WHERE employee_id = ${employeeId}::uuid`),
    ),
  );
  const userId = bound!.user_id;
  const [membership] = rowsOf<{ revision: number }>(
    await withTenant(w.db, w.tenantId, (tx) =>
      tx.execute(
        sql`SELECT revision FROM tenant_memberships WHERE tenant_id = ${w.tenantId} AND user_id = ${userId}::uuid`,
      ),
    ),
  );
  const [user] = rowsOf<{ revision: number }>(
    await w.db.execute(sql`SELECT revision FROM users WHERE id = ${userId}::uuid`),
  );
  return { userId, membershipRevision: Number(membership!.revision), userRevision: Number(user!.revision) };
}

/**
 * 给账号授予“员工信息查看”的真实身份（走真实权限接口）；不配数据范围时范围为空（AGENTS §2）。
 */
export async function grantEmployeeView(w: World360, userId: string) {
  const object = HR.objects.find((o) => o.objectCode === PERSONNEL_OBJECT)!;
  const profileId = await w.defineProfile('员工查看', [object as unknown as ObjectPermissionBody], ['TenantBase']);
  return w.grantProfile(userId, profileId);
}
