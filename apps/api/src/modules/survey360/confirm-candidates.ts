import { sql, type Tx } from '@italent/db';
import { PERSONNEL_OBJECT } from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { scopeSql } from '../permission/module-access.js';
import { firstCreatorSql } from '../permission/scope-audit.js';
import { rows } from './context.js';
import { employeeScope } from './sync.js';

/**
 * 确认人当前可用的挂接账号（F-648，DEC-1176）：令牌持有人没有会话，只能经确认人本人的员工挂接找到账号。
 * 成员关系已撤销、或“链接发出之后确认人才（重新）挂接员工”（旧链接不继承后来账号的范围）一律返回 null。
 * 账号是否停用在平台表里、租户事务读不到，由调用方在事务外补核（租户状态由链接入口先核）。
 */
export async function confirmerAccount(
  tx: Tx,
  tenant: Pick<TenantContext, 'tenantId'>,
  link: { readonly id: string },
): Promise<string | null> {
  const [bound] = rows<{ user_id: string }>(
    await tx.execute(sql`SELECT l.user_id FROM survey360_links k
      JOIN survey360_people c ON c.tenant_id = k.tenant_id AND c.id = k.person_id
      JOIN permission_user_person_links l ON l.tenant_id = c.tenant_id AND l.employee_id = c.employee_id
      JOIN tenant_memberships m ON m.tenant_id = l.tenant_id AND m.user_id = l.user_id AND m.status = 'active'
      WHERE k.id = ${link.id}::uuid AND k.tenant_id = ${tenant.tenantId}
        AND NOT EXISTS (SELECT 1 FROM survey360_person_link_logs g
          WHERE g.tenant_id = k.tenant_id AND g.person_id = c.id AND g.created_at > k.created_at)`),
  );
  return bound?.user_id ?? null;
}

/**
 * 确认链接候选人范围：只按确认人账号的员工信息数据范围给，与管理端 .list 同一口径（AGENTS §2：数据范围默认为空；
 * 创建人维度与员工列表同用 employment.employee.create）。账号没有员工信息查看权、范围为空返回 null
 * （候选为空，响应形状与状态码不变，不暴露范围外人员或其存在性）。
 */
export async function confirmerCandidateFilter(
  tx: Tx,
  deps: Pick<TenantRouteDeps, 'authorize' | 'clock'>,
  tenant: Pick<TenantContext, 'tenantId' | 'timezone'>,
  userId: string,
  alias: SQL = sql`p`,
): Promise<SQL | null> {
  const scope = await employeeScope(
    tx,
    deps,
    { tenantId: tenant.tenantId, userId, timezone: tenant.timezone },
    `${PERSONNEL_OBJECT}.list`,
  );
  if (!scope) return null;
  const columns = {
    person: sql`${alias}.employee_id`,
    creator: firstCreatorSql(tenant.tenantId, sql`${alias}.employee_id`, 'employment.employee.create'),
  };
  return sql`(${alias}.employee_id IS NOT NULL AND ${scopeSql(scope, columns)})`;
}
