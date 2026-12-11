/** Q-M0-71：负责人自助是即时派生身份，不写授权行，不改变用户 × 应用的显式范围。 */
import { sql, type Tx } from '@italent/db';
import { MODULE_OBJECTS, type GrantedObjectPermission } from '@italent/domain';
import { expandScopeOrgSet, scopeRows } from './scope-hierarchy.js';

export const MANAGER_PROFILE_CODE = 'department_manager_self_service';
export interface ManagerQuery {
  tenantId: string;
  userId: string;
  asOf: string;
}

/** F-648：确认链接只读取当日计数，组织成员页留给通过授权的范围解析。 */
export async function managerRelationCounts(
  tx: Tx,
  tenantId: string,
  employeeId: string,
  day: string,
): Promise<{ organizations: number; reports: number } | null> {
  const [row] = scopeRows<{ counts: { organizations: number; reports: number } | null }>(
    await tx.execute(sql`SELECT public.f648_relation_counts(${tenantId}::uuid, ${employeeId}::uuid, ${day}::date)
      AS counts`),
  );
  return row?.counts ?? null;
}

/**
 * 负责人自助身份判定：负责组织（按 asOf 当天组织版本）或有直属下级即为活跃，**不展开组织**。
 * 每次鉴权都会走（对象权限、本人快照），展开下级与身份判定拆开，负责链深的员工不因展开上限在范围解析前被拒（F-161 / DEC-516）。
 */
export async function managerIdentity(tx: Tx, q: ManagerQuery) {
  const [binding] = scopeRows<{ employeeId: string }>(
    await tx.execute(sql`
    SELECT l.employee_id AS "employeeId" FROM permission_user_person_links l
    JOIN tenant_memberships m ON m.tenant_id=l.tenant_id AND m.user_id=l.user_id AND m.status='active'
    WHERE l.tenant_id=${q.tenantId} AND l.user_id=${q.userId}::uuid LIMIT 1
  `),
  );
  if (!binding) return { active: false, employeeId: null, rootIds: [] as string[] };
  return managerIdentityOf(tx, q, binding.employeeId);
}

/**
 * 按员工判定负责人身份的两次只读查询（负责组织、直属下级）；占位身份补读时也走这里，读到的表与真实账号一致。
 * F-648 第 8 轮（DEC-1143②）：候选从负责关系的生效区间派生表取（迁移 0261），只取 asOf 当天仍生效的关系
 * （until_date > asOf，索引范围扫描），已改挂给别人的组织版本、已改挂或已结束的任职不进候选；读取量只随该员工在 asOf
 * 生效的负责关系数增长，与租户历史版本数、总人数、命中位置无关（占位员工候选为空，只有一次索引下探）。
 * 候选仍回原表核对 asOf 当天的有效值，派生表只决定从哪些行开始查，不决定真值：取 asOf 当天最新启用的组织版本；
 * 取当前任职的最新快照（无快照用任职记录自身）。
 */
async function managerIdentityOf(tx: Tx, q: ManagerQuery, employeeId: string) {
  const roots = scopeRows<{ id: string }>(
    await tx.execute(sql`
    SELECT c.org_id AS id
    FROM org_charge_spans c
    JOIN LATERAL (SELECT v.person_in_charge_id FROM org_versions v
      WHERE v.tenant_id=c.tenant_id AND v.org_id=c.org_id AND v.enabled AND v.start_date<=${q.asOf}::date
      ORDER BY v.start_date DESC, v.version_no DESC LIMIT 1) l ON true
    WHERE c.tenant_id=${q.tenantId} AND c.person_in_charge_id=${employeeId}::uuid
      AND c.until_date>${q.asOf}::date AND c.start_date<=${q.asOf}::date
      AND l.person_in_charge_id=${employeeId}::uuid
    ORDER BY c.org_id LIMIT 201
  `),
  );
  const reports = scopeRows(
    await tx.execute(sql`
    SELECT 1 FROM employment_manager_spans c
    JOIN employment_timeline t ON t.tenant_id=c.tenant_id AND t.record_id=c.record_id
      AND t.valid_during @> ${q.asOf}::date
    JOIN employment_records r ON r.tenant_id=t.tenant_id AND r.id=t.record_id
    LEFT JOIN LATERAL (SELECT p.id,p.direct_manager_id
      FROM employment_payload_versions p WHERE p.tenant_id=r.tenant_id AND p.business_id=r.id
        AND p.employee_id=r.employee_id AND p.is_record_snapshot ORDER BY p.version_no DESC LIMIT 1) p ON true
    WHERE c.tenant_id=${q.tenantId} AND c.direct_manager_id=${employeeId}::uuid
      AND c.until_date>${q.asOf}::date AND c.start_date<=${q.asOf}::date
      AND (CASE WHEN p.id IS NULL THEN r.direct_manager_id ELSE p.direct_manager_id END)=${employeeId}::uuid
      AND r.employee_id<>${employeeId}::uuid AND r.kind NOT IN ('leave','retirement') LIMIT 1
  `),
  );
  return {
    active: roots.length > 0 || reports.length > 0,
    employeeId,
    rootIds: roots.map((r) => r.id),
  };
}

/** 负责人自助身份在租户里登记的同编码身份（没有则用默认权限）。 */
export async function managerProfileId(tx: Tx, tenantId: string): Promise<string | undefined> {
  const [profile] = scopeRows<{ id: string }>(
    await tx.execute(sql`
    SELECT id FROM permission_profiles WHERE tenant_id=${tenantId} AND code=${MANAGER_PROFILE_CODE}
  `),
  );
  return profile?.id;
}

/**
 * 身份判定 + 负责组织及全部下级（行政维度）。只给需要负责组织集合的经理自助查询用。
 * 链上多层都由同一人负责时子树互相重叠，按去重后的组织数计上限（比照 F-107）；超过 20,000 个组织或 200 个负责组织仍 413。
 */
export async function managerIdentityWithOrgs(tx: Tx, q: ManagerQuery) {
  const identity = await managerIdentity(tx, q);
  const roots = identity.rootIds.map((orgId) => ({ orgId, dimension: 'admin', includeDescendants: true }));
  return { ...identity, orgIds: [...(await expandScopeOrgSet(tx, q.tenantId, q.asOf, roots))] };
}

/** 默认值是身份配置的后备；租户创建同编码身份后，完全使用其对象/字段配置，不叠加默认字段。 */
export function defaultManagerPermissions(): GrantedObjectPermission[] {
  const editable = new Set([
    'kind',
    'mode',
    'initiator',
    'transferTypeCode',
    'reasonCode',
    'effectiveDate',
    'formId',
    'directManagerId',
    'postId',
    'departmentId',
    'positionId',
    'levelId',
    'gradeId',
    'sequenceId',
    'professionalLineId',
    'dottedManagerId',
  ]);
  const viewable = new Set([
    ...editable,
    'id',
    'revision',
    'employeeId',
    'employeeRevision',
    'status',
    'entryDate',
    'serviceType',
    'createdAt',
    'updatedAt',
    // DEC-225：默认可查看下属的人员状态、入职状态（系统字段，只读）；租户建同编码身份后可收回
    'employeeStatus',
    'entryStatus',
  ]);
  return [
    {
      objectCode: MODULE_OBJECTS.employmentRecord.code,
      profileApps: ['TenantBase'],
      dataOperations: { create: true, update: true, delete: false },
      fields: MODULE_OBJECTS.employmentRecord.fields.map((f) => ({
        fieldCode: f.code,
        view: viewable.has(f.code),
        edit: editable.has(f.code),
      })),
      buttons: ['Transfer.Manager', 'Employment.Preview', 'Employment.Submit'].map((buttonCode) => ({
        buttonCode,
        level: 'detail' as const,
      })),
    },
    {
      objectCode: MODULE_OBJECTS.employee.code,
      profileApps: ['TenantBase'],
      dataOperations: { create: false, update: false, delete: false },
      fields: MODULE_OBJECTS.employee.fields.map((f) => ({ fieldCode: f.code, view: true, edit: false })),
      buttons: [],
    },
  ];
}
