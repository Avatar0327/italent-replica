import { sql, type Tx } from '@italent/db';
import type { SQL } from 'drizzle-orm';
import type { ModuleScope } from '../permission/scope-types.js';
import { STALE_DEPARTED_FAILURE } from './activation-store.js';
import { employmentCreator } from './context.js';
import { partTimeRequestCreator } from './part-time/creator-sql.js';
import { currentDepartment, latestSnapshot } from './part-time/store.js';
import { rowsOf } from './read-model.js';
import { employmentVisibilitySql } from './visibility.js';

/**
 * F-036 §6.4「g／h 回退门禁的回执口径」（DEC-1147）的单一入口：某个任职业务（申请单或已落地记录）对给定范围是否可见，
 * 与通用详情 `loadEmploymentBusiness` 同一口径——部门取最新载荷：快照 / 未落地取载荷部门，否则取落地行部门，
 * 再套 DEC-177 的可见谓词。受限操作人能感知隐藏对象的所有出口（迟到离职回执、离职 / 退休详情 effects 汇总、
 * 历史失败原因）都只经这里判定，不各自复刻谓词。
 * scope 三种取值的行为：`undefined`（可信系统端口）与 `all`（看全部）都不设限，恒真；真实空范围（没有任何授权项）
 * 一律不可见，恒假（fail-closed）；其余按 DEC-177 的部门 / 人员 / 使用用户维度求值。
 */
export function businessVisibleSql(tenantId: string, scope: ModuleScope | undefined, employee: SQL, id: SQL): SQL {
  const department = sql`(SELECT CASE WHEN p.is_record_snapshot OR r.id IS NULL THEN p.department_id
      ELSE r.department_id END
    FROM employment_payload_versions p
    LEFT JOIN employment_records r ON r.tenant_id=p.tenant_id AND r.id=p.business_id
    WHERE p.tenant_id=${tenantId} AND p.business_id=${id} ORDER BY p.version_no DESC LIMIT 1)`;
  return employmentVisibilitySql(scope, { employee, department, creator: employmentCreator(tenantId, id, true) });
}

/**
 * 兼职申请（离职作废台账的 part-time-request 目标）对给定范围是否可见：与兼职申请列表同口径——
 * 部门取申请最新版本（新增）或目标兼职记录的当前部门（延长 / 结束），使用用户维度取申请发起人；找不到申请不可见。
 */
function partTimeRequestVisibleSql(tenantId: string, scope: ModuleScope | undefined, employee: SQL, id: SQL): SQL {
  const visible = employmentVisibilitySql(scope, {
    employee,
    department: sql`(CASE WHEN q.record_id IS NULL THEN v.department_id ELSE ${currentDepartment} END)`,
    creator: partTimeRequestCreator(tenantId, id),
  });
  return sql`(SELECT ${visible} FROM part_time_requests q
    JOIN LATERAL (SELECT department_id FROM part_time_request_versions
      WHERE tenant_id=q.tenant_id AND request_id=q.id ORDER BY version_no DESC LIMIT 1) v ON true
    LEFT JOIN employment_records r ON r.tenant_id=q.tenant_id AND r.id=q.record_id
    ${latestSnapshot}
    WHERE q.tenant_id=${tenantId} AND q.id=${id})`;
}

/**
 * 离职 / 退休作废台账里一行效果对读者是否可见（按台账目标类型取对象自己的部门与发起人）：任职业务 / 记录走
 * `businessVisibleSql`，兼职申请走申请版本；其余目标（兼职记录、合同等）不是被隐藏的在途申请，照旧计入。
 */
export function effectVisibleSql(
  tenantId: string,
  scope: ModuleScope | undefined,
  columns: { readonly type: SQL; readonly employee: SQL; readonly target: SQL },
): SQL {
  const { type, employee, target } = columns;
  const business = businessVisibleSql(tenantId, scope, employee, target);
  const request = partTimeRequestVisibleSql(tenantId, scope, employee, target);
  return sql`(CASE
    WHEN ${type} IN ('employment-business','employment-record') THEN ${business}
    WHEN ${type}='part-time-request' THEN COALESCE(${request}, false)
    ELSE true END)`;
}

/**
 * 离职 / 退休单最近一次迟到回退失败（REBUILD_REQUIRED，条件 h）的原因，对读者当前范围是否仍可给出：
 * 尝试记录里的拦路项是按办理人当时的可见集合写的，读者之后可能撤了权或本来就不同；他当前一条拦路项都看不到时，
 * 原因码本身就在告诉他“那里有他看不见的在途申请”，读侧不再给出（内部尝试与授权 HR 的读取不变）。
 * 判定只对“失败当时纳入的拦路成员”投影（F-036 §6.4，DEC-1147）：detail.members 是门禁那条 SQL 同时返回的完整
 * 标识集合（不截断、同一快照）；明细样本 blockers 是它的前 LATE_WINDOW_LIMIT 条。不按最新状态或计划日对窗口重查——失败之后新增
 * 的申请不是这次的成员，成员改期后仍是成员，读者能否看到原因只随这份集合与他当前的范围变化。没有 members 的历史尝试
 * （本字段之前写入，不回填，DEC-402）只按样本判定。范围不设限（undefined / all）与非离职 / 退休单（条件 g 的失败，
 * 归 S6′）原样给出。
 */
export async function rebuildFailureVisible(
  tx: Tx,
  tenantId: string,
  scope: ModuleScope | undefined,
  businessId: string,
): Promise<boolean> {
  if (!scope || scope.all) return true;
  const [row] = rowsOf<{ exit: boolean | null; visible: boolean }>(
    await tx.execute(sql`
    WITH last AS (SELECT a.detail FROM employment_activation_attempts a
        WHERE a.tenant_id=${tenantId} AND a.business_id=${businessId}::uuid AND NOT ${STALE_DEPARTED_FAILURE}
        ORDER BY a.attempt_no DESC LIMIT 1),
      members AS (
        SELECT member.id FROM last
          CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(last.detail->'members', '[]'::jsonb)) member(id)
        UNION
        SELECT blocker.item->>'id' FROM last
          CROSS JOIN LATERAL jsonb_array_elements(COALESCE(last.detail->'blockers', '[]'::jsonb)) blocker(item))
    SELECT (SELECT p.kind IN ('leave','retirement') FROM employment_payload_versions p
        WHERE p.tenant_id=${tenantId} AND p.business_id=${businessId}::uuid ORDER BY p.version_no DESC LIMIT 1) AS exit,
      EXISTS (
        SELECT 1 FROM members
          JOIN employment_business_objects b ON b.tenant_id=${tenantId} AND b.id=members.id::uuid
        WHERE ${businessVisibleSql(tenantId, scope, sql`b.employee_id`, sql`b.id`)}) AS visible
  `),
  );
  return row?.exit !== true || row.visible;
}
