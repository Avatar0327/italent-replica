import { sql, type Tx } from '@italent/db';
import { EMPLOYEE_STATUS, MODULE_OBJECTS, tenantLocalDate } from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import { columnName, jobTables } from '../job/metadata.js';
import {
  authorizeInTransaction,
  resolveModuleScopeInTransaction,
  scopeSql,
  type ModuleScope,
} from '../permission/module-access.js';
import { JOB_OBJECT_CODES } from '../permission/module-route-access.js';
import { creatorSql } from '../permission/scope-audit.js';
import { EMPLOYEE_OBJECT, employmentCreator, employmentScopePredicate } from './context.js';
import type { ImportReader, ImportSourceRow } from './import-kind.js';
import { parseOnboardRows } from './onboard-import.js';
import { rowsOf } from './record-store.js';

type Parsed = Awaited<ReturnType<typeof parseOnboardRows>>[number];
type Reference = 'departmentId' | 'positionId' | 'postId' | 'levelId' | 'employmentType' | 'directManagerId';
export type ResolvedOnboardRow = Parsed & {
  ids: Partial<Record<Reference, string>>;
  /** 本行填写了员工类型（Z 列去掉首尾空白后非空）。没填时 data 里也是默认的内部员工，单看 data 分不出来。 */
  employTypeFilled: boolean;
  /** 写入时由职位带出的职务、由所填职务带出的序列（DEC-1617）。不是填写值，只供引用哈希用。 */
  derived?: { postId?: string; sequenceId?: string };
  /** 只含提交人可见范围内的人员，空值不代表工号未被占用。 */
  byCode?: string;
  /** 只含提交人可见范围内的人员，空值不代表原系统编码未被占用。 */
  bySource?: string;
};

const objects = [
  ['organization', 'departmentCode', 'F', 'departmentId'],
  ['positions', 'positionCode', 'H', 'positionId'],
  ['posts', 'postCode', 'I', 'postId'],
  ['levels', 'levelCode', 'J', 'levelId'],
] as const;
type Kind = (typeof objects)[number][0];
type Hit = {
  n: number;
  id: string;
  active: boolean;
  complete?: boolean;
  org_id?: string;
  post_id?: string;
  post_available?: boolean;
  sequence_id?: string;
};

export async function view(tx: Tx, ctx: ImportReader, resource: string): Promise<ModuleScope | undefined> {
  const authorize = authorizeInTransaction(ctx.authorize, tx);
  if (!(await authorize({ ...ctx, action: 'object.view', resource }))) return;
  return resolveModuleScopeInTransaction(ctx, ctx, tx, resource);
}

export async function lowerCodes(tx: Tx, codes: string[]): Promise<string[]> {
  const result = await tx.execute(sql`SELECT lower(code) AS key
    FROM jsonb_array_elements_text(${JSON.stringify(codes)}::jsonb) WITH ORDINALITY AS input(code,pos)
    ORDER BY pos`);
  return rowsOf<{ key: string }>(result).map((r) => r.key);
}

function keys(rows: ResolvedOnboardRow[], key: keyof NonNullable<Parsed['data']>) {
  const input = rows.map(({ rowNo, data }) => ({ n: rowNo, code: data![key], day: data!.entryDate }));
  return sql`jsonb_to_recordset(${JSON.stringify(input)}::jsonb) AS i(n int,code text,day date)`;
}

// DEC-139：和 employmentDepartmentDisable 一致，入职日起不得有停用段或失效空档。
const departmentAvailable = sql`NOT EXISTS (
  SELECT 1 FROM (
    SELECT enabled,stop_date,lead(start_date) OVER (ORDER BY start_date) AS next_start
    FROM (
      SELECT DISTINCT ON (start_date) start_date,stop_date,enabled FROM org_versions
      WHERE tenant_id=v.tenant_id AND org_id=v.org_id AND start_date>=v.start_date
      ORDER BY start_date,version_no DESC
    ) daily
  ) periods
  WHERE NOT enabled OR (stop_date<'9999-12-31' AND (next_start IS NULL OR stop_date+1<next_start))
)`;

// §2、§8.0：编码只认入职日版本；尚未设立时仅用首版辨认对象，不能据此放行。
function versions(tenant: string, kind: Kind, scope: ModuleScope, input: SQL) {
  const job = kind === 'organization' ? undefined : jobTables(kind);
  const table = sql.identifier(job?.versionTable ?? 'org_versions');
  const id = sql.identifier(job ? 'object_id' : 'org_id');
  const mapping = sql.identifier(job ? 'job_import_mappings' : 'org_import_mappings');
  const target = sql.identifier(job ? columnName(job.importTarget) : 'org_id');
  const position = kind === 'positions';
  const visible = scopeSql(scope, {
    ...(!job || position ? { org: sql`v.org_id` } : {}),
    creator: creatorSql(tenant, sql`v.${id}`, job ? 'job.create' : 'org.create', kind),
  });
  // DEC-1602②：自带职务只判能否任职，先选入职日版本再看启用和失效日，不依赖职务查看权。
  const postCheck = sql`, (
    SELECT p.enabled AND p.stop_date >= checked.day FROM job_post_versions p
    WHERE p.tenant_id=${tenant} AND p.object_id=checked.post_id AND p.start_date<=checked.day
    ORDER BY p.start_date DESC,p.version_no DESC LIMIT 1
  ) IS TRUE AS post_available`;
  // DEC-1602①：编码占用只看版本期间。DEC-1456 的全部可见须在剔除过期或未来的同码对象前计算。
  return sql`WITH input AS (SELECT * FROM ${input} WHERE i.code IS NOT NULL),
    mappings AS (
      SELECT i.n, m.${target} AS id FROM input i JOIN ${mapping} m ON m.tenant_id=${tenant} AND m.source_code=i.code
        ${job ? sql`AND m.kind=${kind}` : sql``}
    ),
    candidates AS (
      SELECT i.n, v.${id} AS id FROM input i JOIN ${table} v ON v.tenant_id=${tenant} AND v.code=i.code
      UNION
      SELECT n,id FROM mappings
    ), hits AS (
      SELECT i.n,c.id,(${visible}) IS TRUE AS visible,
        m.id IS NOT NULL AS mapped,
        v.code=i.code AND i.day BETWEEN v.start_date AND v.stop_date AS holder,
        v.enabled AND i.day BETWEEN v.start_date AND v.stop_date
          ${job ? sql`` : sql`AND ${departmentAvailable}`} AS active
        ${position ? sql`,v.org_id,v.post_id,i.day` : sql``}
        ${kind === 'posts' ? sql`,v.sequence_id` : sql``}
      FROM candidates c JOIN input i USING(n)
      LEFT JOIN mappings m ON m.n=c.n AND m.id=c.id
      JOIN LATERAL (
        SELECT * FROM ${table} b WHERE b.tenant_id=${tenant} AND b.${id}=c.id
        ORDER BY CASE WHEN b.start_date<=i.day THEN b.start_date END DESC NULLS LAST,
          b.start_date, b.version_no DESC LIMIT 1
      ) v ON true
      WHERE v.code=i.code OR m.id IS NOT NULL
    ), checked AS (
      SELECT *,bool_and(visible) OVER (PARTITION BY n) AS complete,
        bool_or(visible AND holder) OVER (PARTITION BY n) AS has_holder
      FROM hits
    ) SELECT * ${position ? postCheck : sql``} FROM checked
      WHERE visible AND (mapped OR holder OR NOT has_holder)`;
}

function pick(row: ResolvedOnboardRow, hits: Hit[], column: string, field: Reference) {
  const found = hits.filter((h) => h.n === row.rowNo);
  const [hit] = found;
  if (hit && found.length === 1 && hit.active) {
    row.ids[field] = hit.id;
    return hit;
  }
  // DEC-1456：只有所有命中都可见时才区分歧义和停用。
  if (!hit || hit.complete === false) row.errors.push({ column, reason: 'REF_NOT_FOUND' });
  else if (found.length > 1) row.errors.push({ column, reason: 'REF_AMBIGUOUS' });
  else row.errors.push({ column, reason: column === 'AB' ? 'VALIDATION_FAILED' : 'REF_DISABLED' });
}

async function resolveObjects(tx: Tx, ctx: ImportReader, rows: ResolvedOnboardRow[]) {
  const positions = new Map<number, Hit>();
  for (const [kind, key, column, field] of objects) {
    const code = kind === 'organization' ? MODULE_OBJECTS.organization.code : JOB_OBJECT_CODES[kind];
    const scope = await view(tx, ctx, code);
    const hits = scope ? rowsOf<Hit>(await tx.execute(versions(ctx.tenantId, kind, scope, keys(rows, key)))) : [];
    for (const row of rows) {
      if (!row.data![key] || (kind === 'positions' && !row.ids.departmentId)) continue;
      const hit = pick(row, hits, column, field);
      if (!hit) continue;
      if (kind === 'positions') {
        const unavailable = !row.data!.postCode && hit.post_id && !hit.post_available;
        if (hit.org_id !== row.ids.departmentId || unavailable)
          row.errors.push({ column, reason: 'VALIDATION_FAILED' });
        else positions.set(row.rowNo, hit);
        if (!row.data!.postCode && hit.post_id) row.derived = { postId: hit.post_id };
      }
      // 与写入端 post-sequence 派生同口径：只有填了职务才带出序列。
      if (kind === 'posts' && hit.sequence_id) row.derived = { sequenceId: hit.sequence_id };
      const post = positions.get(row.rowNo)?.post_id;
      if (kind === 'posts' && post && post !== hit.id) row.errors.push({ column, reason: 'VALIDATION_FAILED' });
    }
  }
}

async function dictionaries(tx: Tx, tenant: string, rows: ResolvedOnboardRow[]) {
  const types = rowsOf<Hit>(
    await tx.execute(sql`SELECT i.n,t.id,t.enabled AS active
    FROM ${keys(rows, 'employmentType')} JOIN employment_types t
      ON t.tenant_id=${tenant} AND t.name=i.code AND t.deleted_at IS NULL`),
  );
  const codes = rows.flatMap(({ data }) => [data!.placeRegionCode, data!.nativeRegionCode]);
  const provinces = rowsOf<{ code: string }>(
    await tx.execute(sql`SELECT code FROM admin_regions
    WHERE level=1 AND code IN (SELECT jsonb_array_elements_text(${JSON.stringify(codes)}::jsonb))`),
  );
  const valid = new Set(provinces.map((p) => p.code));
  for (const row of rows) {
    const { placeRegionCode, nativeRegionCode, employmentType } = row.data!;
    if (placeRegionCode && !valid.has(placeRegionCode)) row.errors.push({ column: 'M', reason: 'REF_NOT_FOUND' });
    if (nativeRegionCode && !valid.has(nativeRegionCode)) row.errors.push({ column: 'W', reason: 'REF_NOT_FOUND' });
    if (employmentType) pick(row, types, 'AA', 'employmentType');
  }
}

/** 某日的在册状态：在职为 true，已离职或退休为 false，当日没有任职为 null。 */
export const servingOn = (tenant: string, employee: SQL, date: SQL) => sql`(
  SELECT bool_or(b.kind NOT IN ('leave','retirement'))
  FROM employment_timeline h JOIN employment_records b ON b.tenant_id=h.tenant_id AND b.id=h.record_id
  WHERE h.tenant_id=${tenant} AND h.employee_id=${employee} AND h.valid_during @> ${date}
)`;

/** DEC-1611：能否当上级。在 servingOn 之上再排除待入职（含已取消），看覆盖当日那条记录自己的状态。 */
export const managerServingOn = (tenant: string, employee: SQL, date: SQL) => sql`EXISTS (
  SELECT 1 FROM employment_timeline h
  JOIN employment_records b ON b.tenant_id=h.tenant_id AND b.id=h.record_id
  CROSS JOIN LATERAL employment_record_status(b.tenant_id,b.id) st
  WHERE h.tenant_id=${tenant} AND h.employee_id=${employee} AND h.valid_during @> ${date}
    AND b.kind NOT IN ('leave','retirement') AND st.employee_status<>${EMPLOYEE_STATUS.pendingEntry}
)`;

/** 提交人按当日范围能否看见某人，没有查看权时为空。文件内外的上级都按这一份判断（DEC-1624⑤）。 */
export async function employeeVisibility(tx: Tx, ctx: ImportReader, today: string) {
  const scope = await view(tx, ctx, EMPLOYEE_OBJECT);
  if (!scope) return;
  const creator = employmentCreator(ctx.tenantId, sql`e.id`);
  const visible = employmentScopePredicate(scope, sql`e.id`, sql`r.department_id`, creator);
  return (employee: SQL) => sql`EXISTS (
    SELECT 1 FROM employment_employees e
    LEFT JOIN employment_timeline t ON t.tenant_id=e.tenant_id AND t.employee_id=e.id
      AND t.valid_during @> ${today}::date
    LEFT JOIN employment_records r ON r.tenant_id=t.tenant_id AND r.id=t.record_id
    WHERE e.tenant_id=${ctx.tenantId} AND e.id=${employee} AND ${visible}
  )`;
}

// §6.1 的两种命中分开交给 4b；上级的两种命中按员工去重。范围按当日，任职按下属入职日。
async function employees(tx: Tx, ctx: ImportReader, rows: ResolvedOnboardRow[], today: string) {
  const visible = await employeeVisibility(tx, ctx, today);
  const tenant = ctx.tenantId;
  const input = rows.map(({ rowNo, data, managerRowNo }) => ({
    n: rowNo,
    day: data!.entryDate,
    code: data!.code,
    source: data!.sourceCode,
    manager: managerRowNo === null ? data!.directManagerCode : null,
  }));
  type Match = Hit & { field: 'byCode' | 'bySource' | 'manager' };
  let matches: Match[] = [];
  if (visible) {
    matches = rowsOf<Match>(
      await tx.execute(sql`WITH input AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(input)}::jsonb)
          AS i(n int,day date,code text,source text,manager text)
      ), candidates AS (
        SELECT i.n,k.field,e.id FROM input i
        CROSS JOIN LATERAL (VALUES ('byCode',i.code),('manager',i.manager)) k(field,code)
        JOIN employment_employees e ON e.tenant_id=${tenant} AND lower(e.code)=lower(k.code)
        UNION
        SELECT i.n,k.field,m.employee_id FROM input i
        CROSS JOIN LATERAL (VALUES ('bySource',i.source),('manager',i.manager)) k(field,code)
        JOIN employee_import_mappings m ON m.tenant_id=${tenant} AND m.source_code=k.code
      )
      SELECT c.*,${managerServingOn(tenant, sql`c.id`, sql`i.day`)} AS active
      FROM candidates c JOIN input i USING(n) WHERE ${visible(sql`c.id`)}`),
    );
  }
  const managers = matches.filter((m) => m.field === 'manager');
  for (const row of rows) {
    for (const m of matches) {
      if (m.n === row.rowNo && m.field !== 'manager') row[m.field] = m.id;
    }
    if (row.data!.directManagerCode && row.managerRowNo === null) pick(row, managers, 'AB', 'directManagerId');
  }
}

// §3.4：跨组传播。成环或上级歧义时整条下游链都没有层级，环自身只保留 MANAGER_CYCLE。
// DEC-1610：上级行在库内已有人时，serving 按下属行号给出其在下属入职日是否在职；没给的才比文件里的入职日期。
export function checkManagers(rows: ResolvedOnboardRow[], serving: ReadonlyMap<number, boolean> = new Map()) {
  const byNumber = new Map(rows.map((row) => [row.rowNo, row]));
  for (const row of [...rows].sort((a, b) => (a.level ?? 0) - (b.level ?? 0))) {
    if (!row.managerRowNo || row.errors.some((e) => e.reason === 'MANAGER_CYCLE')) continue;
    const manager = byNumber.get(row.managerRowNo)!;
    if (row.level === null || manager.errors.length) row.errors.push({ column: 'AB', reason: 'MANAGER_ROW_FAILED' });
    else if (row.data && !(serving.get(row.rowNo) ?? manager.data!.entryDate! <= row.data.entryDate!)) {
      row.errors.push({ column: 'AB', reason: 'VALIDATION_FAILED' });
    }
  }
}

/** 只解析引用，不判文件内上级：冲突分类要先得出上级行的结论，再沿链检查一次。 */
export async function resolveReferences(
  tx: Tx,
  ctx: ImportReader,
  input: unknown,
): Promise<{ rows: ResolvedOnboardRow[]; today: string }> {
  const now = ctx.clock();
  const reader = { ...ctx, clock: () => now };
  const today = tenantLocalDate(now, ctx.timezone);
  const parsed = await parseOnboardRows(input, today, (codes) => lowerCodes(tx, codes));
  // 解析通过说明 input 就是原始行数组，且与 parsed 逐行对应
  const source = input as ImportSourceRow[];
  const rows: ResolvedOnboardRow[] = parsed.map((row, i) => {
    return { ...row, ids: {}, employTypeFilled: !!source[i]!.values.Z?.trim() };
  });
  for (let i = 0; i < rows.length; i += 200) {
    const batch = rows.slice(i, i + 200).filter((row) => row.data);
    if (!batch.length) continue;
    await resolveObjects(tx, reader, batch);
    await dictionaries(tx, ctx.tenantId, batch);
    await employees(tx, reader, batch, today);
  }
  return { rows, today };
}

export async function resolveOnboardRows(tx: Tx, ctx: ImportReader, input: unknown): Promise<ResolvedOnboardRow[]> {
  const { rows } = await resolveReferences(tx, ctx, input);
  checkManagers(rows);
  return rows;
}
