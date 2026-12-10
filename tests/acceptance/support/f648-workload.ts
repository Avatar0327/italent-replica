/**
 * F-648 第 7 轮 P2-4：工作量守卫的公共件。第 4～6 轮只对齐“可见指标”（状态码、条数、读哪些表），同一条语句在两条路径上
 * 扫多少行没人比；这里造一份大规模合成数据，把路径实际发出的 SELECT 原样用 EXPLAIN (ANALYZE) 重跑，汇总指定表的实际读取行数
 * （扫描启动次数 + 读到的行 + 被过滤的行）。只比读取行数，不比耗时，不受机器负载影响。合成数据，不含真实人员。
 */
import { sql, withTenant, type Db } from '@italent/db';

export interface Call {
  sql: string;
  params: unknown[];
}

const literal = (value: unknown): string => {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value instanceof Date) return `'${value.toISOString()}'`;
  return `'${String(value).replaceAll("'", "''")}'`;
};

/** 把 $n 占位换成字面量，供 EXPLAIN 直接执行（同一占位出现多次也行）。 */
export const inlineParams = (call: Call): string =>
  call.sql.replace(/\$(\d+)/g, (_m, n: string) => literal(call.params[Number(n) - 1]));

interface PlanNode {
  'Relation Name'?: string;
  'Actual Loops'?: number;
  'Actual Rows'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
}

function addExamined(node: PlanNode, out: Record<string, number>) {
  const table = node['Relation Name'];
  if (table && table in out)
    // 每启动一次扫描算 1（点查没命中也是一次读取），再加上读到的行与被过滤掉的行
    out[table]! +=
      (node['Actual Loops'] ?? 0) *
      (1 +
        (node['Actual Rows'] ?? 0) +
        (node['Rows Removed by Filter'] ?? 0) +
        (node['Rows Removed by Index Recheck'] ?? 0));
  for (const child of node.Plans ?? []) addExamined(child, out);
}

const rowsOf = (result: unknown) =>
  (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as Record<string, unknown>[];

/**
 * 重跑 calls 里引用了 tables 的只读 SELECT，返回每张表的实际读取行数合计。
 * 带 FOR UPDATE / FOR SHARE 的语句与非 SELECT 语句不重跑（EXPLAIN ANALYZE 会真执行，不能重放写入）。
 */
export async function examinedRows(
  db: Db,
  tenantId: string,
  calls: readonly Call[],
  tables: readonly string[],
): Promise<Record<string, number>> {
  const out = Object.fromEntries(tables.map((t) => [t, 0])) as Record<string, number>;
  const readOnly = calls.filter(
    (c) =>
      /^\s*(select|with)\b/i.test(c.sql) &&
      !/\bfor\s+(update|share|no\s+key\s+update)\b/i.test(c.sql) &&
      tables.some((t) => new RegExp(`\\b${t}\\b`).test(c.sql)),
  );
  await withTenant(db, tenantId, async (tx) => {
    for (const call of readOnly) {
      const [row] = rowsOf(await tx.execute(sql.raw(`EXPLAIN (ANALYZE, FORMAT JSON) ${inlineParams(call)}`)));
      const raw = row?.['QUERY PLAN'];
      const plan = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { Plan: PlanNode }[];
      addExamined(plan[0]!.Plan, out);
    }
  });
  for (const t of tables) out[t] = Math.round(out[t]!);
  return out;
}

export interface SyntheticSeed {
  tenantId: string;
  /** 被克隆的样本员工（须已有一条主职任职）。 */
  sampleEmployeeId: string;
  /** 样本组织，合成组织挂在它下面。 */
  sampleOrgId: string;
  /** 本批合成数据的序号区间 (offset, offset + count]，序号用于造 ID，不同批互不冲突。 */
  offset: number;
  count: number;
  /** 序号 → 直线经理员工 ID（任职记录与快照一致）；不在表里的序号没有直线经理。 */
  managerAt?: Record<number, string>;
  /** 序号 → 组织负责人员工 ID；不在表里的组织没有负责人。 */
  chargeAt?: Record<number, string>;
}

/**
 * 克隆样本员工的整条任职链（员工、周期、业务对象、快照、记录、时间轴）与样本组织，造 count 个合成员工和合成组织。
 * 全部走原表约束与触发器（不绕过外键、不关触发器），普通角色下可执行。
 */
export async function seedSyntheticTenant(db: Db, s: SyntheticSeed): Promise<void> {
  const managerAt = JSON.stringify(s.managerAt ?? {});
  const chargeAt = JSON.stringify(s.chargeAt ?? {});
  await withTenant(db, s.tenantId, async (tx) => {
    const tid = s.tenantId;
    const g = sql`g`;
    const range = sql`generate_series(${s.offset + 1}::int, ${s.offset + s.count}::int) g`;
    await tx.execute(sql`INSERT INTO org_objects(id,tenant_id)
      SELECT md5(${tid}::text||'worg'||${g})::uuid,${tid} FROM ${range}`);
    await tx.execute(sql`INSERT INTO org_versions(id,tenant_id,org_id,version_no,start_date,code,name,full_name,
        person_in_charge_id)
      SELECT md5(${tid}::text||'worgv'||${g})::uuid,${tid},md5(${tid}::text||'worg'||${g})::uuid,1,'2025-01-01',
        'WL'||${g},'合成部门'||${g},'合成部门'||${g},(${chargeAt}::jsonb ->> ${g}::text)::uuid FROM ${range}`);
    await tx.execute(sql`INSERT INTO org_hierarchy_links(tenant_id,version_id,dimension,parent_org_id)
      SELECT ${tid},md5(${tid}::text||'worgv'||${g})::uuid,'admin',${s.sampleOrgId}::uuid FROM ${range}`);
    for (const table of [
      'employment_employees',
      'employment_cycles',
      'employment_business_objects',
      'employment_payload_versions',
      'employment_records',
      'employment_timeline',
    ] as const) {
      const tableSql = sql.identifier(table);
      const ownKey = table === 'employment_employees' ? sql`id` : sql`employee_id`;
      const idPrefix = {
        employment_employees: 'wperson',
        employment_cycles: 'wstaff',
        employment_business_objects: 'wbusiness',
        employment_payload_versions: 'wpayload',
        employment_records: 'wbusiness',
        employment_timeline: 'wtimeline',
      }[table];
      const patch = sql`jsonb_build_object('id',md5(${tid}::text||${idPrefix}::text||g)::uuid,'tenant_id',${tid}::uuid,
        'employee_id',md5(${tid}::text||'wperson'||g)::uuid,'business_id',md5(${tid}::text||'wbusiness'||g)::uuid,
        'payload_version_id',md5(${tid}::text||'wpayload'||g)::uuid,'staff_id',md5(${tid}::text||'wstaff'||g)::uuid,
        'record_id',md5(${tid}::text||'wbusiness'||g)::uuid,'code','WL'||g,
        'direct_manager_id',(${managerAt}::jsonb ->> g::text))`;
      await tx.execute(sql`INSERT INTO ${tableSql}
        SELECT (jsonb_populate_record(NULL::${tableSql},to_jsonb(sample)||${patch})).*
        FROM (SELECT * FROM ${tableSql} WHERE tenant_id=${tid} AND ${ownKey}=${s.sampleEmployeeId} LIMIT 1) sample
        CROSS JOIN ${range}`);
    }
  });
}

/** 给任职与组织相关的表做统计，保证规划器按真实行数选计划（普通角色是这些表的属主，可执行）。 */
export async function analyzeSynthetic(db: Db): Promise<void> {
  await db.execute(sql`ANALYZE employment_records, employment_payload_versions, employment_timeline, org_versions`);
}
