import { sql, type Tx } from '@italent/db';
import { PERSONNEL_OBJECT } from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { scopeSql } from '../permission/module-access.js';
import { rows } from './context.js';
import { employeeScope } from './sync.js';

/**
 * 确认链接候选人范围（F-648，DEC-1176）：令牌持有人没有会话，候选只按“确认人本人”挂接账号的员工信息数据范围给，
 * 与管理端 .list 同一口径（AGENTS §2：数据范围默认为空）。确认人没有挂接账号、账号没有员工信息查看权、范围为空，
 * 一律返回 null（候选为空，响应形状与状态码不变，不暴露范围外人员或其存在性）。
 */
export async function confirmerCandidateFilter(
  tx: Tx,
  deps: Pick<TenantRouteDeps, 'authorize' | 'clock'>,
  tenant: Pick<TenantContext, 'tenantId' | 'timezone'>,
  confirmerPersonId: string,
  alias: SQL = sql`p`,
): Promise<SQL | null> {
  const [link] = rows<{ user_id: string }>(
    await tx.execute(sql`SELECT l.user_id FROM survey360_people c
      JOIN permission_user_person_links l ON l.tenant_id = c.tenant_id AND l.employee_id = c.employee_id
      WHERE c.id = ${confirmerPersonId}::uuid`),
  );
  if (!link) return null;
  const scope = await employeeScope(
    tx,
    deps,
    { tenantId: tenant.tenantId, userId: link.user_id, timezone: tenant.timezone },
    `${PERSONNEL_OBJECT}.list`,
  );
  return scope
    ? sql`(${alias}.employee_id IS NOT NULL AND ${scopeSql(scope, { person: sql`${alias}.employee_id` })})`
    : null;
}
