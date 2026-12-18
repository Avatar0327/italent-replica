/**
 * F-648 第 7 轮 P2-4：工作量守卫的公共件。第 4～6 轮只对齐“可见指标”（状态码、条数、读哪些表），同一条语句在两条路径上
 * 扫多少行没人比；这里造一份大规模合成数据，把路径实际发出的 SELECT 原样用 EXPLAIN (ANALYZE) 重跑，汇总指定表的实际读取行数
 * （扫描启动次数 + 读到的行 + 被过滤的行）。只比读取行数，不比耗时，不受机器负载影响。合成数据，不含真实人员。
 * 第 8 轮（DEC-385③）：所有表都计分（含索引节点、任职记录与时间轴），另加“读取页数”抓索引内部扫过的条目；
 * 合成数据加“历史改挂”批次（已改挂给别人的组织版本、任职快照与已结束的任职）。
 */
import { sql, withPlatform, withTenant, type Db } from '@italent/db';
import { testDbMode } from '@italent/testkit';
import { expect } from 'vitest';
import { measureExecution, readPages } from './f648-pressure.js';
import { countStatements } from './statement-counter.js';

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
  'Index Name'?: string;
  'Actual Loops'?: number;
  'Actual Rows'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: PlanNode[];
}

export interface Workload {
  /** 表 → 实际读取行数：每启动一次扫描算 1，再加读到的行与被过滤 / 复核剔除的行（含 Bitmap Index Scan 这类索引节点）。 */
  rows: Record<string, number>;
  /** 表 → 读取页数：该表（含其索引）扫描节点自身触及的共享缓冲区块数（命中 + 读入，减去子节点），索引内部跳过的条目也算在内。 */
  pages: Record<string, number>;
  /** 每个执行计划只取一次顶层缓冲区计数，包含无表名的函数调用。 */
  executionPages: number;
}

function addWork(node: PlanNode, indexTable: Map<string, string>, out: Workload) {
  // 第 8 轮：索引节点（Bitmap Index Scan）没有 Relation Name，按索引名归到所属表
  const table = node['Relation Name'] ?? indexTable.get(node['Index Name'] ?? '');
  const children = node.Plans ?? [];
  if (table) {
    out.rows[table] =
      (out.rows[table] ?? 0) +
      (node['Actual Loops'] ?? 0) *
        (1 +
          (node['Actual Rows'] ?? 0) +
          (node['Rows Removed by Filter'] ?? 0) +
          (node['Rows Removed by Index Recheck'] ?? 0));
    out.pages[table] = (out.pages[table] ?? 0) + readPages(node) - children.reduce((n, c) => n + readPages(c), 0);
  }
  for (const child of children) addWork(child, indexTable, out);
}

const rowsOf = (result: unknown) =>
  (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as Record<string, unknown>[];

function planOf(row: Record<string, unknown> | undefined): PlanNode {
  const raw = row?.['QUERY PLAN'];
  return ((typeof raw === 'string' ? JSON.parse(raw) : raw) as { Plan: PlanNode }[])[0]!.Plan;
}

const isModelCall = (call: Pick<Call, 'sql'>) => /\bpublic\.f648_relation_counts\(/i.test(call.sql);

export async function observeWorkload<T>(db: Db, run: (origin: Db) => Promise<T>) {
  const parameters: unknown[][] = [];
  const values: unknown[] = [];
  let diagnosticPages: number | undefined;
  const perform = async (origin: Db) => {
    const counter = countStatements(origin, {
      matches: isModelCall,
      ...(testDbMode() === 'pglite' && {
        plan: (raw: unknown) => (diagnosticPages = readPages(planOf(rowsOf(raw)[0]))),
      }),
      result: (call, raw) => {
        parameters.push(call.params);
        values.push(rowsOf(raw)[0]?.counts);
      },
    });
    return { result: await run(counter.db), calls: counter.calls() };
  };
  const measured = testDbMode() === 'pg' ? await measureExecution(db, perform) : undefined;
  const actual = measured?.result ?? (await perform(db));
  const modelPlans = measured?.executions.filter((p) => isModelCall({ sql: p['Query Text'] }));
  if (modelPlans) expect(modelPlans, '原执行计划中必须出现且只出现一次读模型调用').toHaveLength(1);
  expect(parameters, '实际请求必须执行一次读模型调用').toHaveLength(1);
  const modelPages = modelPlans ? readPages(modelPlans[0]!.Plan) : diagnosticPages;
  expect(modelPages, '模型根共享执行读页必须有非零证据').toBeGreaterThan(0);
  return {
    ...actual,
    modelPages: modelPages!,
    totalPages: measured?.total,
    stages: measured?.stages,
    parameters,
    values,
  };
}

/** DEC-1220：只比较真 PG 顶层原执行页数。PGlite 的 EXPLAIN 用于诊断。 */
export function assertPageBudget(label: string, pair: { enabled: number; disabled: number }, baseline: number) {
  expect(Math.abs(pair.enabled - pair.disabled), `${label} 两路之差`).toBeLessThanOrEqual(8);
  for (const [path, pages] of Object.entries(pair))
    expect(pages, `${label} ${path} 单路总页数`).toBeLessThanOrEqual(baseline + 256);
}

/** DEC-1339：首读只受单路 baseline + 256 约束；两路之差只比已预热的第 2、3 次读（每对仍走 assertPageBudget）。 */
export function assertWarmedBudget(
  label: string,
  first: number[],
  warmed: { enabled: number; disabled: number }[],
  baseline: number,
) {
  for (const pages of first) expect(pages, `${label} 首读单路总页数`).toBeLessThanOrEqual(baseline + 256);
  for (const pair of warmed) assertPageBudget(label, pair, baseline);
}

/** 能安全重放的只读语句：SELECT / WITH 开头，不加锁、不写数据、不改会话设置、不取咨询锁。 */
const replayable = (text: string) =>
  /^\s*(select|with)\b/i.test(text) &&
  !/\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b/i.test(text) &&
  !/\b(insert\s+into|update\s+"?\w+"?\s+set|delete\s+from)\b/i.test(text) &&
  !/\b(set_config|pg_advisory\w*|nextval|pg_notify)\s*\(/i.test(text);

/**
 * 第 8 轮（DEC-385③）：重跑 calls 里全部可安全重放的只读 SELECT，按表汇总读取行数与读取页数——所有表都计分
 * （任职记录、时间轴、权限表、派生表都在内），不再只看两张表。写语句与加锁语句不重跑（EXPLAIN ANALYZE 会真执行）。
 */
export async function workload(
  db: Db,
  tenantId: string,
  calls: readonly Call[],
  planMode: 'default' | 'index-diagnostic' = 'index-diagnostic',
  firstPlans: readonly unknown[] = [],
): Promise<Workload> {
  const out: Workload = { rows: {}, pages: {}, executionPages: 0 };
  const indexes = await withTenant(db, tenantId, async (tx) =>
    rowsOf(await tx.execute(sql`SELECT indexname, tablename FROM pg_indexes WHERE schemaname='public'`)),
  );
  const indexTable = new Map(indexes.map((r) => [String(r.indexname), String(r.tablename)]));
  const addPlan = (row: Record<string, unknown> | undefined) => {
    const plan = planOf(row);
    out.executionPages += readPages(plan);
    addWork(plan, indexTable, out);
  };
  for (const first of firstPlans) addPlan(rowsOf(first)[0]);
  // 模型由 observeWorkload 捕获原执行，避免回放重复计分或掩盖首发计划。
  for (const call of calls.filter((c) => !isModelCall(c) && replayable(c.sql)))
    addPlan(await explainAsCaller(db, tenantId, inlineParams(call), planMode));
  for (const metric of [out.rows, out.pages]) for (const t of Object.keys(metric)) metric[t] = Math.round(metric[t]!);
  return out;
}

const deniedRead = (error: unknown) =>
  [(error as { code?: string }).code, (error as { cause?: { code?: string } }).cause?.code].includes('42501');

/**
 * 按原调用方的角色回放：先按租户路径（租户角色 + 租户上下文）；租户角色读不了的平台表（租户、用户等，请求里走平台路径
 * withPlatform 读）报 42501 时改按平台路径回放一次。每次回放各用一个事务：postgres.js 事务里任何一条语句失败都会在事务
 * 结束时重新抛出（即使被捕获、即使用了保存点），只能用独立事务隔离。
 * 索引诊断模式关掉顺序扫描（只是抬高代价，没有可用索引时仍走顺序扫描并照样计分）：测试库里权限、成员等小表只有几十行，
 * 规划器会改走顺序扫描、把同库其他租户的行也读进来（PG16 实测启用 / 停用之差因此多出 60 余行），与历史规模无关；
 * 真实租户里这些表很大，走的是索引。按索引计划量，读到的行只反映请求本身的检索范围。
 */
async function explainAsCaller(db: Db, tenantId: string, text: string, planMode: 'default' | 'index-diagnostic') {
  const explain = async (tx: Tx) => {
    if (planMode === 'index-diagnostic') await tx.execute(sql.raw('SET LOCAL enable_seqscan = off'));
    return rowsOf(await tx.execute(sql.raw(`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${text}`)))[0];
  };
  try {
    return await withTenant(db, tenantId, explain);
  } catch (error) {
    if (!deniedRead(error)) throw error;
  }
  return withPlatform(db, explain);
}

/** 两次读取逐表的行数差（a − b），只列不为 0 的表。 */
export const rowDiff = (a: Workload, b: Workload): Record<string, number> =>
  Object.fromEntries(
    [...new Set([...Object.keys(a.rows), ...Object.keys(b.rows)])]
      .sort()
      .map((t) => [t, (a.rows[t] ?? 0) - (b.rows[t] ?? 0)] as const)
      .filter(([, d]) => d !== 0),
  );

export const tablePages = (w: Workload) => Object.values(w.pages).reduce((n, v) => n + v, 0);
export const totalPages = (w: Workload) => w.executionPages;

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
  /**
   * 第 8 轮历史改挂反例：本批全部合成组织与任职先由 managerId 负责，再改挂给 reassignedTo，到 asOf 已不是 managerId 的。
   * 组织：第 1 版负责人 = managerId，追加 2025-06-01 生效的第 2 版改挂给 reassignedTo。
   * 任职：记录与原快照直线经理 = managerId；偶数序号先追加一版直线经理 = managerId 的记录快照，再追加一版改挂给
   * reassignedTo 的记录快照；奇数序号追加一条 2025-06-01 起
   * 直线经理为 reassignedTo 的后续任职（原任职已结束）。与 managerAt / chargeAt 不同时用。
   */
  history?: { managerId: string; reassignedTo: string };
  /**
   * 不在 managerAt / chargeAt 里的序号由这名员工负责（组织负责人、直线经理都是他），模拟“租户里还有别的负责人”：
   * 负责关系派生表随规模同步增长，被测员工只占其中极少数。不设则这些序号没有负责人。与 history 不同时用。
   */
  otherManagerId?: string;
}

/**
 * 克隆样本员工的整条任职链（员工、周期、业务对象、快照、记录、时间轴）与样本组织，造 count 个合成员工和合成组织。
 * 全部走原表约束与触发器（不绕过外键、不关触发器），普通角色下可执行。
 */
export async function seedSyntheticTenant(db: Db, s: SyntheticSeed): Promise<void> {
  await seedInBatches(s, (batch) => seedSyntheticBatch(db, batch));
}

async function seedInBatches<T extends Pick<SyntheticSeed, 'offset' | 'count'>>(
  seed: T,
  insert: (batch: T) => Promise<void>,
) {
  // 0267 组装日期树的事务内 tuplestore 会耗尽 PGlite 的内存。分批提交夹具仍保留原规模、
  // 当前关系数及所有行页断言。真 PG 保留同一批刚提交的压力窗口。
  const batchSize = testDbMode() === 'pglite' ? 384 : seed.count;
  for (let start = 0; start < seed.count; start += batchSize)
    await insert({ ...seed, offset: seed.offset + start, count: Math.min(batchSize, seed.count - start) });
}

async function seedSyntheticBatch(db: Db, s: SyntheticSeed) {
  const managerAt = JSON.stringify(s.managerAt ?? {});
  const chargeAt = JSON.stringify(s.chargeAt ?? {});
  // 历史批次：没在表里的序号一律取 managerId（第 1 版 / 原快照由他负责）
  const fallback = s.history?.managerId ?? s.otherManagerId ?? null;
  await withTenant(db, s.tenantId, async (tx) => {
    const tid = s.tenantId;
    const g = sql`g`;
    const range = sql`generate_series(${s.offset + 1}::int, ${s.offset + s.count}::int) g`;
    await tx.execute(sql`INSERT INTO org_objects(id,tenant_id)
      SELECT md5(${tid}::text||'worg'||${g})::uuid,${tid} FROM ${range}`);
    await tx.execute(sql`INSERT INTO org_versions(id,tenant_id,org_id,version_no,start_date,code,name,full_name,
        person_in_charge_id)
      SELECT md5(${tid}::text||'worgv'||${g})::uuid,${tid},md5(${tid}::text||'worg'||${g})::uuid,1,'2025-01-01',
        'WL'||${g},'合成部门'||${g},'合成部门'||${g},
        COALESCE((${chargeAt}::jsonb ->> ${g}::text)::uuid,${fallback}::uuid) FROM ${range}`);
    await tx.execute(sql`INSERT INTO org_hierarchy_links(tenant_id,version_id,dimension,parent_org_id)
      SELECT ${tid},md5(${tid}::text||'worgv'||${g})::uuid,'admin',${s.sampleOrgId}::uuid FROM ${range}`);
    // 复合值直接展开会按列重复解析整条快照。把函数放在 FROM 中，每个合成行只求值一次。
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
        'direct_manager_id',COALESCE(${managerAt}::jsonb ->> g::text,${fallback}::text))`;
      await tx.execute(sql`INSERT INTO ${tableSql}
        SELECT cloned.*
        FROM (SELECT * FROM ${tableSql} WHERE tenant_id=${tid} AND ${ownKey}=${s.sampleEmployeeId} LIMIT 1) sample
        CROSS JOIN ${range}
        CROSS JOIN LATERAL jsonb_populate_record(NULL::${tableSql},to_jsonb(sample)||${patch}) cloned`);
    }
    if (s.history) await reassignHistory(tx, s, s.history.reassignedTo);
    if (s.history && testDbMode() === 'pglite') {
      // DEC-1365：空统计下 0192 先按日期连接路径与所有组织，再逐对查父级，单批重算随组织数平方增长。
      // 按 SQL 原顺序先用版本 ID 关联层级。只为这两个延迟触发器单独规划，不沿用或留下缓存计划。
      await tx.execute(sql`SET LOCAL plan_cache_mode = force_custom_plan`);
      await tx.execute(sql`SET LOCAL join_collapse_limit = 1`);
      await tx.execute(sql`SET LOCAL enable_nestloop = off`);
      await tx.execute(sql`SET CONSTRAINTS personnel_org_ranks_flush, personnel_org_link_ranks_flush IMMEDIATE`);
      await tx.execute(sql`SET LOCAL enable_nestloop = DEFAULT`);
      await tx.execute(sql`SET LOCAL join_collapse_limit = DEFAULT`);
      await tx.execute(sql`SET LOCAL plan_cache_mode = DEFAULT`);
    }
  });
}

/** 只增加未来组织关系，当前组织和任职不动。 */
export async function seedFutureCharge(
  db: Db,
  s: Pick<SyntheticSeed, 'tenantId' | 'sampleOrgId' | 'offset' | 'count'> & { managerId: string },
) {
  await seedInBatches(s, (batch) => seedFutureBatch(db, batch));
}

async function seedFutureBatch(
  db: Db,
  s: Pick<SyntheticSeed, 'tenantId' | 'sampleOrgId' | 'offset' | 'count'> & { managerId: string },
) {
  await withTenant(db, s.tenantId, async (tx) => {
    const tid = s.tenantId;
    const range = sql`generate_series(${s.offset + 1}::int, ${s.offset + s.count}::int) g`;
    const id = sql`md5(${tid}::text || 'future-org' || g)::uuid`;
    const version = sql`md5(${tid}::text || 'future-version' || g)::uuid`;
    await tx.execute(sql`INSERT INTO org_objects(id, tenant_id) SELECT ${id}, ${tid} FROM ${range}`);
    await tx.execute(sql`INSERT INTO org_versions(id, tenant_id, org_id, version_no, start_date, code, name,
        full_name, person_in_charge_id)
      SELECT ${version}, ${tid}, ${id}, 1, '2027-01-01', 'FW'||g, '未来部门'||g, '未来部门'||g,
        ${s.managerId}::uuid FROM ${range}`);
    await tx.execute(sql`INSERT INTO org_hierarchy_links(tenant_id, version_id, dimension, parent_org_id)
      SELECT ${tid}, ${version}, 'admin', ${s.sampleOrgId}::uuid FROM ${range}`);
  });
}

type Tx = Parameters<Parameters<typeof withTenant>[2]>[0];

/** 把本批合成组织与任职改挂给 reassignedTo（见 SyntheticSeed.history）：只追加版本 / 快照、收窄时间轴，不改原行。 */
async function reassignHistory(tx: Tx, s: SyntheticSeed, reassignedTo: string) {
  const tid = s.tenantId;
  const g = sql`g`;
  const range = sql`generate_series(${s.offset + 1}::int, ${s.offset + s.count}::int) g`;
  await tx.execute(sql`INSERT INTO org_versions(id,tenant_id,org_id,version_no,start_date,code,name,full_name,
      person_in_charge_id)
    SELECT md5(${tid}::text||'worgv-history:'||${g})::uuid,${tid},md5(${tid}::text||'worg'||${g})::uuid,2,'2025-06-01',
      'WL'||${g},'合成部门'||${g},'合成部门'||${g},${reassignedTo}::uuid FROM ${range}`);
  await tx.execute(sql`INSERT INTO org_hierarchy_links(tenant_id,version_id,dimension,parent_org_id)
    SELECT ${tid},md5(${tid}::text||'worgv-history:'||${g})::uuid,'admin',${s.sampleOrgId}::uuid FROM ${range}`);
  // 偶数序号：先追加一版直线经理仍为 managerId 的记录快照（历史快照值），再追加一版改挂给 reassignedTo 的记录快照
  for (const [step, manager] of [
    [1, s.history!.managerId],
    [2, reassignedTo],
  ] as const)
    await tx.execute(sql`INSERT INTO employment_payload_versions
    SELECT cloned.* FROM ${range} JOIN employment_payload_versions p
      ON p.tenant_id=${tid} AND p.id=md5(${tid}::text||'wpayload'||g)::uuid
    CROSS JOIN LATERAL jsonb_populate_record(NULL::employment_payload_versions,to_jsonb(p)||jsonb_build_object(
      'id',md5(${tid}::text||${`wpayload-history${step}:`}::text||g)::uuid,'version_no',p.version_no+${step}::int,
      'previous_version_id',p.id,'is_record_snapshot',true,'command_id',${`wl-history${step}:`}::text||g,
      'trigger_business_id',p.business_id,'direct_manager_id',${manager}::uuid)) cloned
    WHERE g % 2 = 0`);
  // 奇数序号：追加一条 2025-06-01 起、直线经理为 reassignedTo 的后续任职（业务对象、快照、记录、时间轴），原任职在时间轴上
  // 截止于 2025-06-01（时间轴须连续覆盖到无穷，不能只截断不接续）
  const next = (prefix: string) => sql`md5(${tid}::text||${prefix}::text||g)::uuid`;
  const odd = sql`FROM (SELECT g FROM ${range} WHERE g % 2 = 1) o`;
  await tx.execute(sql`INSERT INTO employment_business_objects
    SELECT cloned.*
    ${odd} JOIN employment_business_objects b ON b.tenant_id=${tid} AND b.id=md5(${tid}::text||'wbusiness'||g)::uuid
    CROSS JOIN LATERAL jsonb_populate_record(NULL::employment_business_objects,to_jsonb(b)||jsonb_build_object(
      'id',${next('wbusiness-next:')})) cloned`);
  await tx.execute(sql`INSERT INTO employment_payload_versions
    SELECT cloned.*
    ${odd} JOIN employment_payload_versions p ON p.tenant_id=${tid} AND p.id=md5(${tid}::text||'wpayload'||g)::uuid
    CROSS JOIN LATERAL jsonb_populate_record(NULL::employment_payload_versions,to_jsonb(p)||jsonb_build_object(
      'id',${next('wpayload-next:')},'business_id',${next('wbusiness-next:')},'previous_version_id',NULL,
      'effective_date','2025-06-01','planned_effective_date','2025-06-01',
      'direct_manager_id',${reassignedTo}::uuid)) cloned`);
  await tx.execute(sql`INSERT INTO employment_records
    SELECT cloned.*
    ${odd} JOIN employment_records r ON r.tenant_id=${tid} AND r.id=md5(${tid}::text||'wbusiness'||g)::uuid
    CROSS JOIN LATERAL jsonb_populate_record(NULL::employment_records,to_jsonb(r)||jsonb_build_object(
      'id',${next('wbusiness-next:')},'payload_version_id',${next('wpayload-next:')},'start_date','2025-06-01',
      'direct_manager_id',${reassignedTo}::uuid)) cloned`);
  await tx.execute(sql`UPDATE employment_timeline SET valid_during=daterange(start_date,'2025-06-01')
    WHERE tenant_id=${tid} AND record_id IN (SELECT md5(${tid}::text||'wbusiness'||g)::uuid ${odd})`);
  await tx.execute(sql`INSERT INTO employment_timeline
    SELECT cloned.*
    ${odd} JOIN employment_timeline t ON t.tenant_id=${tid} AND t.record_id=md5(${tid}::text||'wbusiness'||g)::uuid
    CROSS JOIN LATERAL jsonb_populate_record(NULL::employment_timeline,to_jsonb(t)||jsonb_build_object(
      'record_id',${next('wbusiness-next:')},'start_date','2025-06-01','valid_during','[2025-06-01,)')) cloned`);
}

/**
 * 给全部业务表做 VACUUM + 统计：规划器按真实行数选计划；批量造数时派生表触发器改写区间留下的死元组先清掉（线上由
 * autovacuum 清理），读取页数只反映存活数据。第 8 轮：不只统计任职 / 组织表——权限包等小表的统计若留给 autovacuum
 * 随时刷新，两次测量之间计划会翻转（PG16 上实测 permission_profiles 一次读 2 行、一次读 18 行），与历史规模无关。
 * 普通角色是这些表的属主。
 */
export async function analyzeSynthetic(db: Db): Promise<void> {
  const tables = rowsOf(await db.execute(sql`SELECT tablename FROM pg_tables WHERE schemaname='public'`));
  await db.execute(sql.raw(`VACUUM (ANALYZE) ${tables.map((r) => `"${String(r.tablename)}"`).join(', ')}`));
}

/**
 * 负责关系派生表与“按原表整租户重算”逐行比较，返回两边各自多出的行（都为空才一致）。口径同迁移 0261 的回填语句，
 * 用来核对触发器增量维护（含改挂、任职结束、追加快照）与存量回填的结果。
 */
export async function spanDrift(db: Db, tenantId: string): Promise<{ extra: string[]; missing: string[] }> {
  return withTenant(db, tenantId, async (tx) => {
    const lines = async (query: ReturnType<typeof sql>) =>
      new Set(rowsOf(await tx.execute(query)).map((r) => String(r.line)));
    const stored = await lines(sql`
      SELECT concat_ws('|','org',version_id,person_in_charge_id,start_date,until_date) AS line FROM org_charge_spans
      UNION ALL
      SELECT concat_ws('|','emp',record_id,direct_manager_id,start_date,until_date) FROM employment_manager_spans`);
    const wanted = await lines(sql`
      SELECT concat_ws('|','org',s.id,s.person_in_charge_id,s.start_date,s.until_date) AS line FROM (
        SELECT v.id, v.person_in_charge_id, v.start_date,
          COALESCE(lead(v.start_date) OVER (PARTITION BY v.org_id ORDER BY v.start_date, v.version_no),
            'infinity'::date) AS until_date
        FROM org_versions v WHERE v.enabled) s
      WHERE s.person_in_charge_id IS NOT NULL AND s.until_date > s.start_date
      UNION ALL
      SELECT concat_ws('|','emp',t.record_id,m.manager_id,lower(t.valid_during),
          COALESCE(upper(t.valid_during),'infinity'::date))
      FROM employment_timeline t
      JOIN employment_records r ON r.tenant_id=t.tenant_id AND r.id=t.record_id
      LEFT JOIN LATERAL (SELECT p.id, p.direct_manager_id FROM employment_payload_versions p
        WHERE p.tenant_id=r.tenant_id AND p.business_id=r.id AND p.employee_id=r.employee_id AND p.is_record_snapshot
        ORDER BY p.version_no DESC LIMIT 1) p ON true
      CROSS JOIN LATERAL (SELECT CASE WHEN p.id IS NULL THEN r.direct_manager_id ELSE p.direct_manager_id END
        AS manager_id) m
      WHERE NOT isempty(t.valid_during) AND m.manager_id IS NOT NULL`);
    return {
      extra: [...stored].filter((l) => !wanted.has(l)).sort(),
      missing: [...wanted].filter((l) => !stored.has(l)).sort(),
    };
  });
}
