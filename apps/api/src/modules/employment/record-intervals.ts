import { isUuid, sql, withTenant, type Db } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import type { EmploymentContext, EmploymentRecord, EmploymentScope } from './types.js';
import { employmentCreator, employmentVisibilitySql } from './visibility.js';

/** DEC-177：先取可读的主职时间轴，调用方的业务筛选、行选择与分页在区间投影之后。 */
export function visibleTimelineRows(tenantId: string, scope?: EmploymentScope, employeeIds?: readonly string[]): SQL {
  const department = sql`CASE WHEN snap.present THEN snap.department_id ELSE r.department_id END`;
  const visible = employmentVisibilitySql(scope, {
    employee: sql`r.employee_id`,
    department,
    creator: employmentCreator(tenantId, sql`r.id`, true),
  });
  const employees = employeeIds ? sql`AND r.employee_id=ANY(${`{${employeeIds.join(',')}}`}::uuid[])` : sql``;
  return sql`
    SELECT r.id,r.employee_id,r.created_at,r.is_inserted AS stored_inserted,t.start_date,t.sort_order,t.valid_during,
      ${department} AS department_id,
      CASE WHEN snap.present THEN snap.employee_status ELSE r.employee_status END AS employee_status
    FROM employment_records r
    JOIN employment_timeline t ON t.tenant_id=r.tenant_id AND t.record_id=r.id
    LEFT JOIN LATERAL (
      SELECT p.department_id,p.employee_status,true AS present
      FROM employment_payload_versions p
      WHERE p.tenant_id=r.tenant_id AND p.employee_id=r.employee_id AND p.business_id=r.id AND p.is_record_snapshot
      ORDER BY p.version_no DESC LIMIT 1
    ) snap ON true
    WHERE r.tenant_id=${tenantId} AND r.service_type='primary' AND ${visible} ${employees}
  `;
}

/** F-036 §11.17：以读者可见的记录为区间边界；列表筛选、任职读口和回执共用这份计算。 */
export function projectTimelineSql(rows: SQL, asOf: string, restricted: boolean): SQL {
  const order = sql`PARTITION BY employee_id ORDER BY start_date,sort_order`;
  const interval = restricted ? sql`daterange(start_date,lead(start_date) OVER (${order}),'[)')` : sql`valid_during`;
  // 只用可见的后继证明插入。创建时间同刻时无法证明后继早已落地，按未证明处理。
  const inserted = restricted
    ? sql`COALESCE(min(created_at) OVER (${order} ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING)<created_at,false)`
    : sql`stored_inserted`;
  return sql`
    SELECT intervals.*,
      CASE WHEN isempty(reader_interval) THEN (start_date-1)::text
        WHEN upper_inf(reader_interval) THEN '9999-12-31' ELSE (upper(reader_interval)-1)::text END AS stop_date,
      reader_interval @> ${asOf}::date AS is_current, upper_inf(reader_interval) AS is_latest
    FROM (SELECT visible.*, ${interval} AS reader_interval, ${inserted} AS is_inserted FROM (${rows}) visible) intervals
  `;
}

type Metadata = Pick<EmploymentRecord, 'stopDate' | 'isCurrent' | 'isLatest' | 'isInserted'>;
type RecordNode = Record<string, unknown> & Pick<EmploymentRecord, 'id' | 'employeeId' | 'effectiveDate'>;
const intervalFields = ['stopDate', 'isCurrent', 'isLatest', 'isInserted'] as const;

function isRecordNode(row: Record<string, unknown>): row is RecordNode {
  return (
    row.serviceType === 'primary' &&
    typeof row.id === 'string' &&
    isUuid(row.id) &&
    typeof row.employeeId === 'string' &&
    isUuid(row.employeeId) &&
    typeof row.effectiveDate === 'string' &&
    intervalFields.some((field) => Object.hasOwn(row, field))
  );
}

/** 沿统一任职裁剪形状处理详情、列表与命令回执，不遍历业务字段或冻结内容。 */
function copyRestrictedResponse(node: unknown, records: RecordNode[]): unknown {
  if (Array.isArray(node)) return node.map((entry) => copyRestrictedResponse(entry, records));
  if (!node || typeof node !== 'object') return node;
  const result = { ...(node as Record<string, unknown>) };
  for (const key of ['items', 'record'] as const)
    if (key in result) result[key] = copyRestrictedResponse(result[key], records);
  // DEC-1190：前驱身份与快照统一收口。
  if ('before' in result) result.before = null;
  if ('previousRecordId' in result) result.previousRecordId = null;
  if (isRecordNode(result)) records.push(result);
  return result;
}

type ProjectedRow = Metadata & { readonly id: string; readonly startDate: string };

/** 回执台账保存真值；出数时用当前权限与同一批可见行重算。 */
export async function projectRestrictedEmploymentResponse(
  db: Db,
  ctx: EmploymentContext,
  value: unknown,
  asOf = tenantLocalDate(ctx.now, ctx.timezone),
): Promise<unknown> {
  if (!ctx.scope || ctx.scope.all) return value;
  const records: RecordNode[] = [];
  const body = copyRestrictedResponse(value, records);
  if (!records.length) return body;
  const employees = [...new Set(records.map(({ employeeId }) => employeeId))];
  const ids = `{${records.map(({ id }) => id).join(',')}}`;
  const timeline = projectTimelineSql(visibleTimelineRows(ctx.tenantId, ctx.scope, employees), asOf, true);
  const rows = (await withTenant(db, ctx.tenantId, (tx) =>
    tx.execute(sql`
      SELECT id,start_date::text AS "startDate",stop_date AS "stopDate",
        is_current AS "isCurrent",is_latest AS "isLatest",is_inserted AS "isInserted"
      FROM (${timeline}) projected WHERE id=ANY(${ids}::uuid[])
    `),
  )) as ProjectedRow[] | { rows: ProjectedRow[] };
  const byId = new Map((Array.isArray(rows) ? rows : rows.rows).map((row) => [row.id, row]));
  for (const record of records) {
    const stored = byId.get(record.id);
    // 同单例外或缓存回执可以持有单条快照。缺少同日起点的可见轨迹时，只从获准返回的起点投影。
    const metadata =
      stored?.startDate === record.effectiveDate
        ? stored
        : { stopDate: '9999-12-31', isCurrent: record.effectiveDate <= asOf, isLatest: true, isInserted: false };
    for (const field of intervalFields) if (Object.hasOwn(record, field)) record[field] = metadata[field];
  }
  return body;
}
