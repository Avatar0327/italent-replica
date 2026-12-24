/**
 * 组织模块读取的在职人员投影（F-005）：DEC-135 负责人等字段的候选与保存校验、DEC-129 停用组织前的整支在职人数。
 * 只读，不按调用方数据范围过滤；由组织模块决定返回哪些字段（DEC-057 最少字段）。
 */
import { sql, type Tx } from '@italent/db';
import { exitOccupancy, type TimelineSegment } from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import { businessDate } from './fields.js';
import { loadExitStates } from './exit-occupancy-store.js';
import { partTimeCurrentEndSql, partTimeEmptySql } from './part-time/span-sql.js';
import { personnelHooks } from './personnel-hooks.js';
import { checkPage, rowsOf } from './read-model.js';

export interface OrgPersonCandidate {
  readonly id: string;
  readonly name: string;
  readonly code: string | null;
  readonly departmentId: string | null;
  readonly departmentName: string | null;
}

const uuidArray = (ids: readonly string[]) => sql`${`{${ids.join(',')}}`}::uuid[]`;

/** 记录的当前快照：被向后更新改写过的生效记录以最新快照为准（与人员读取同一口径）。 */
const latestSnapshot = sql`LEFT JOIN LATERAL (
    SELECT p.id, p.department_id FROM employment_payload_versions p
    WHERE p.tenant_id=r.tenant_id AND p.employee_id=r.employee_id AND p.business_id=r.id AND p.is_record_snapshot
    ORDER BY p.version_no DESC LIMIT 1
  ) latest ON true`;
const currentDepartment = sql`CASE WHEN latest.id IS NULL THEN r.department_id ELSE latest.department_id END`;

/**
 * DEC-135 / DEC-128：生效日在职的“内部员工”= 有人员档案、当天任职不是离职 / 退休。外部用户没有人员档案，
 * 不会出现在这里（DEC-128）；同日多条取最后一次操作（DEC-108，同日在前的记录区间为空）。
 */
export function activeEmployees(tenantId: string, asOf: string): SQL {
  return sql`
    SELECT e.id, e.code, ${personnelHooks.currentName(tenantId, sql`e.id`, sql`e.name`)} AS name,
      ${currentDepartment} AS department_id
    FROM employment_employees e
    JOIN employment_timeline t ON t.tenant_id=e.tenant_id AND t.employee_id=e.id
      AND t.valid_during @> ${asOf}::date
    JOIN employment_records r ON r.tenant_id=t.tenant_id AND r.id=t.record_id
    ${latestSnapshot}
    WHERE e.tenant_id=${tenantId} AND r.kind NOT IN ('leave','retirement') AND r.service_type='primary'
  `;
}

function likePattern(keyword: string): string {
  return `%${keyword.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
}

/** DEC-135 人员选择器：全租户生效日在职员工，按工号排序；关键字匹配姓名或工号。 */
export async function listOrgPersonCandidates(
  tx: Tx,
  input: { tenantId: string; asOf: string; keyword?: string; limit: number; offset: number },
): Promise<OrgPersonCandidate[]> {
  businessDate(input.asOf);
  checkPage(input);
  const keyword = input.keyword?.trim();
  const filter = keyword
    ? sql`(c.name ILIKE ${likePattern(keyword)} ESCAPE '\\' OR c.code ILIKE ${likePattern(keyword)} ESCAPE '\\')`
    : sql`true`;
  return rowsOf<OrgPersonCandidate>(
    await tx.execute(sql`
      SELECT c.id, c.name, c.code, c.department_id AS "departmentId", d.name AS "departmentName"
      FROM (${activeEmployees(input.tenantId, input.asOf)}) c
      LEFT JOIN LATERAL (
        SELECT v.name FROM org_versions v
        WHERE v.tenant_id=${input.tenantId} AND v.org_id=c.department_id AND v.start_date <= ${input.asOf}::date
        ORDER BY v.start_date DESC, v.version_no DESC LIMIT 1
      ) d ON true
      WHERE ${filter}
      ORDER BY c.code, c.id LIMIT ${input.limit} OFFSET ${input.offset}
    `),
  );
}

/** DEC-135 保存校验：返回不是本租户生效日在职员工的 ID（不区分原因，不泄露人员状态）。 */
export async function ineligibleOrgPeople(
  tx: Tx,
  tenantId: string,
  ids: readonly string[],
  asOf: string,
): Promise<string[]> {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  businessDate(asOf);
  const eligible = new Set(
    rowsOf<{ id: string }>(
      await tx.execute(
        sql`SELECT c.id FROM (${activeEmployees(tenantId, asOf)}) c WHERE c.id = ANY(${uuidArray(unique)})`,
      ),
    ).map((row) => row.id),
  );
  return unique.filter((id) => !eligible.has(id));
}

/**
 * DEC-129：自 from 起（含 from 之后才生效的调入）仍在这些部门在职的任职记录条数（DEC-275②：按记录计，不按员工去重）。
 * 只计已生效的任职；审批中的申请生效时另按部门停用校验（DEC-125 申请只存单据）。离职的影响（设计 §6A.1 / §6B.1 O 投影）：
 * 审批通过未生效的离职，同任职周期的记录从生效日 E 起不计入——D ≥ E 不计、D < E 照计；审批中 / 草稿 / 已驳回 / 作废的离职不影响，
 * 已生效的离职时间轴已截断。是否计入由 domain exitOccupancy 判定（与编制预减同一实现），这里只取数。
 */
export async function countDepartmentStaff(
  tx: Tx,
  tenantId: string,
  orgIds: readonly string[],
  from: string,
): Promise<Map<string, number>> {
  if (!orgIds.length) return new Map();
  businessDate(from);
  const wanted = new Set(orgIds); // 记录数 × 部门数的 includes 扫描改 Set 查找（F-440），口径不变
  const records = rowsOf<TimelineSegment>(
    await tx.execute(sql`
      WITH candidates AS (
        SELECT id FROM employment_records WHERE tenant_id=${tenantId} AND department_id = ANY(${uuidArray(orgIds)})
        UNION
        SELECT business_id FROM employment_payload_versions
        WHERE tenant_id=${tenantId} AND department_id = ANY(${uuidArray(orgIds)}) AND is_record_snapshot
      )
      SELECT r.id AS "recordId", r.employee_id::text AS "employeeId", t.staff_id::text AS "staffId", r.kind,
        ${currentDepartment}::text AS "departmentId", NULL::text AS "positionId", NULL::text AS "capacityId",
        lower(t.valid_during)::text AS "from", upper(t.valid_during)::text AS "to"
      FROM candidates candidate
      JOIN employment_records r ON r.tenant_id=${tenantId} AND r.id=candidate.id
      JOIN employment_timeline t ON t.tenant_id=r.tenant_id AND t.record_id=r.id
      ${latestSnapshot}
      WHERE t.valid_during && daterange(${from}::date, NULL, '[)')
        AND r.kind NOT IN ('leave','retirement') AND r.service_type='primary'
    `),
  ).filter((record) => wanted.has(record.departmentId));
  const exits = await loadExitStates(
    tx,
    tenantId,
    [...new Set(records.map((record) => record.employeeId))],
    ['approved'],
  );
  const { o } = exitOccupancy({
    records,
    applications: [],
    exits,
    detachedTransfers: [],
    timings: { transferIn: 'submitted', transferOut: 'submitted' },
  });
  const counted = new Map<string, Set<string>>();
  for (const segment of o)
    if (segment.to === null || segment.to > from)
      counted.set(segment.departmentId, (counted.get(segment.departmentId) ?? new Set()).add(segment.sourceId));
  return new Map([...counted].map(([orgId, ids]) => [orgId, ids.size]));
}

/**
 * DEC-644 A-12：生效日在指定组织任职的人员——主职在职（同 activeEmployees），或兼职区间覆盖生效日（兼职计数同口径）。
 * 返回命中的 `员工ID:组织ID` 组合；只读、不按调用方范围过滤。
 */
export async function employeesInOrgs(
  tx: Tx,
  tenantId: string,
  pairs: readonly { readonly employeeId: string; readonly orgId: string }[],
  asOf: string,
  /** `partTime`：只取兼职命中（组织调整的“主职调出后兼职仍有效”判定，第 3 轮 P2-3）；默认主职 ∪ 兼职。 */
  scope: 'all' | 'partTime' = 'all',
  excludedPartTimeIds: readonly string[] = [],
): Promise<Set<string>> {
  if (!pairs.length) return new Set();
  businessDate(asOf);
  const employees = uuidArray([...new Set(pairs.map((pair) => pair.employeeId))]);
  const orgs = uuidArray([...new Set(pairs.map((pair) => pair.orgId))]);
  const rows = rowsOf<{ employeeId: string; orgId: string }>(
    await tx.execute(sql`
      ${
        scope === 'all'
          ? sql`SELECT c.id AS "employeeId", c.department_id AS "orgId" FROM (${activeEmployees(tenantId, asOf)}) c
      WHERE c.id = ANY(${employees}) AND c.department_id = ANY(${orgs})
      UNION`
          : sql``
      }
      SELECT p.employee_id AS "employeeId", p.department_id AS "orgId" FROM (
        SELECT r.employee_id, ${currentDepartment} AS department_id, r.start_date,
          ${partTimeCurrentEndSql(tenantId, sql`r.id`)} AS end_date
        FROM employment_records r ${latestSnapshot}
        WHERE r.tenant_id=${tenantId} AND r.service_type <> 'primary' AND r.employee_id = ANY(${employees})
          AND r.id <> ALL(${uuidArray(excludedPartTimeIds)})
      ) p
      WHERE p.department_id = ANY(${orgs}) AND p.start_date <= ${asOf}::date
        AND NOT ${partTimeEmptySql(sql`p.start_date`, sql`p.end_date`)}
        AND (p.end_date IS NULL OR p.end_date >= ${asOf}::date)
    `),
  );
  return new Set(rows.map((row) => `${row.employeeId}:${row.orgId}`));
}
