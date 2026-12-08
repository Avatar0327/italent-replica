import { sql } from '@italent/db';
import type { SQL } from 'drizzle-orm';
import type { ModuleScope } from '../permission/scope-types.js';
import { employmentCreator } from './context.js';
import { employmentVisibilitySql } from './visibility.js';

/**
 * F-036 §6.4「g／h 回退门禁的回执口径」（DEC-1147）的单一入口：某个任职业务（申请单或已落地记录）对给定范围是否可见，
 * 与通用详情 `loadEmploymentBusiness` 同一口径——部门取最新载荷：快照 / 未落地取载荷部门，否则取落地行部门，
 * 再套 DEC-177 的可见谓词。受限操作人能感知隐藏对象的所有出口（迟到离职回执、离职详情 effects 汇总）都只经这里判定，
 * 不各自复刻谓词。scope 为空（看全部 / 可信端口）时恒真，由调用方决定要不要传。
 */
export function businessVisibleSql(tenantId: string, scope: ModuleScope | undefined, employee: SQL, id: SQL): SQL {
  const department = sql`(SELECT CASE WHEN p.is_record_snapshot OR r.id IS NULL THEN p.department_id
      ELSE r.department_id END
    FROM employment_payload_versions p
    LEFT JOIN employment_records r ON r.tenant_id=p.tenant_id AND r.id=p.business_id
    WHERE p.tenant_id=${tenantId} AND p.business_id=${id} ORDER BY p.version_no DESC LIMIT 1)`;
  return employmentVisibilitySql(scope, { employee, department, creator: employmentCreator(tenantId, id, true) });
}
