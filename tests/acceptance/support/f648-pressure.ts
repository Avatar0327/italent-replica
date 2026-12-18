/** DEC-1220：每态新连接首发请求，只取 auto_explain 顶层原执行计划。 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { createPgDb, sql, type Db } from '@italent/db';
import { MIGRATION_QUIET_LOCK } from '@italent/testkit';
import { expect } from 'vitest';

/** DEC-1256：Vitest 可隐藏通过用例的控制台输出，保留同一份合成场景的页数。 */
export function recordPressure(label: string, metrics: object): void {
  const directory = 'coverage/f648-pressure';
  mkdirSync(directory, { recursive: true });
  const json = JSON.stringify(metrics);
  appendFileSync(`${directory}/diagnostics.jsonl`, JSON.stringify({ label, ...metrics }) + '\n');
  process.stdout.write(`${label} ${json}\n`);
}

type Plan = {
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'Node Type': string;
  Plans?: Plan[];
};
export type Execution = { 'Query Text': string; Plan: Plan };

export const readPages = (plan: Pick<Plan, 'Shared Hit Blocks' | 'Shared Read Blocks'>) =>
  (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0);

export function phaseOf(query: string) {
  if (query.includes('public.f648_relation_counts(')) return 'model';
  if (query.includes('tenant_account_active(user_id)') || query.includes('tenant_account_active(l.user_id)'))
    return 'account';
  if (/permission_|personnel_fields/.test(query)) return 'configuration';
  if (query.includes('survey360_people p') && query.includes('ILIKE')) return 'candidate';
  return 'other';
}

/** 计量期间不许别的测试文件跑迁移：迁移提交会重置在读连接的缓存，读模型阶段凭空多出几十到几百页（F-648 r19）。 */
async function whileMigrationQuiet<T>(run: () => Promise<T>): Promise<T> {
  const lock = createPgDb(process.env.TEST_DATABASE_URL!, { max: 1 });
  try {
    await lock.db.execute(sql.raw(`SELECT pg_advisory_lock(${MIGRATION_QUIET_LOCK})`));
    return await run();
  } finally {
    await lock.close(); // 断开连接即释放
  }
}

export const measureExecution = <T>(db: Db, run: (origin: Db) => Promise<T>) =>
  whileMigrationQuiet(() => measureLocked(db, run));

async function measureLocked<T>(db: Db, run: (origin: Db) => Promise<T>) {
  const [catalog] = (await db.execute(sql`SELECT current_database() AS name`)) as unknown as { name: string }[];
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `/${catalog!.name}`;
  // 只有计量连接在启动参数里预载 auto_explain；角色级不预载，普通会话不装执行器钩子（DEC-1295）。
  url.searchParams.set('session_preload_libraries', 'auto_explain');
  // 先用同参数的一次性连接只连上即断开：库内 autovacuum 刚更新过目录后，首个新后端要重建关系缓存，目录读页会落进
  // 它首个请求的读模型阶段（PG16 实测 +5 页）。每次计量前都做，启用 / 停用两路口径一致，计量的读本身不变。
  const warm = createPgDb(url.toString(), { max: 1 });
  await warm.db.execute(sql`SELECT 1`);
  await warm.close();
  const executions: Execution[] = [];
  let collecting = false;
  const connection = createPgDb(url.toString(), {
    max: 1,
    onNotice(message) {
      if (!collecting) return;
      const raw = /^duration: .*? plan:\n([\s\S]+)$/.exec(message)?.[1];
      if (!raw) return;
      const execution = JSON.parse(raw) as Execution;
      if (process.env.F742_DIAG === '1') Object.assign(execution, { durationMs: parseFloat(message.slice(10)) });
      executions.push(execution);
    },
  });
  try {
    const [server] = (await connection.db.execute(sql`
      SELECT current_setting('auto_explain.log_min_duration', true) IS NULL AS missing
    `)) as unknown as { missing: boolean }[];
    expect(server!.missing, '计量连接必须经启动参数预载 auto_explain').toBe(false);
    await connection.db.execute(sql`SET auto_explain.log_format = 'json'`);
    await connection.db.execute(sql`SET auto_explain.log_analyze = on`);
    await connection.db.execute(sql`SET auto_explain.log_buffers = on`);
    await connection.db.execute(sql`SET auto_explain.log_timing = off`);
    await connection.db.execute(sql`SET auto_explain.log_nested_statements = off`);
    await connection.db.execute(sql`SET auto_explain.log_parameter_max_length = 0`);
    await connection.db.execute(sql`SET auto_explain.log_level = notice`);
    await connection.db.execute(sql`SET client_min_messages = notice`);
    await connection.db.execute(sql`SET auto_explain.log_min_duration = 0`);
    collecting = true;
    const result = await run(connection.db);
    expect(executions.length, '必须采集实际顶层原执行计划').toBeGreaterThan(0);
    const stages: Record<string, number> = {};
    for (const execution of executions) {
      const phase = phaseOf(execution['Query Text']);
      stages[phase] = (stages[phase] ?? 0) + readPages(execution.Plan);
    }
    const total = Object.values(stages).reduce((n, count) => n + count, 0);
    return { total, stages, executions, result };
  } finally {
    await connection.close();
  }
}

export async function withTrace<T>(db: Db, run: () => Promise<T>) {
  const raw = await db.execute(sql`
    SELECT pg_get_functiondef('public.f648_relation_counts(uuid,uuid,date)'::regprocedure) AS definition`);
  const [original] = (Array.isArray(raw) ? raw : (raw as { rows: unknown[] }).rows) as { definition: string }[];
  const definition = original!.definition;
  // 只改隔离库的收口函数，保留真实钥匙和租户核对。物理监测先执行生产函数。
  const traced = definition.replace("false) - 'trace'", 'true)');
  expect(traced).not.toBe(definition);
  await db.execute(sql.raw(traced));
  try {
    return await run();
  } finally {
    await db.execute(sql.raw(definition));
  }
}

export type Point = { operation: string; key: unknown };

export function assertModelPoints(trace: Point[], tenant: string) {
  const suffixes = ['selector', 'oid0', 'xid0', 'oid1', 'xid1'];
  expect(trace.slice(0, 5)).toEqual(
    suffixes.map((suffix) => ({ operation: 'handle', key: `s_${tenant.replaceAll('-', '')}_${suffix}` })),
  );
  expect(trace.slice(5, 10).map((point) => point.operation)).toEqual(['selector', ...Array(4).fill('slot')]);
  expect(trace.slice(5, 10).every(({ key }) => typeof key === 'string' && /^[1-9]\d*$/.test(key))).toBe(true);
  expect(trace.slice(10, 12).map(({ operation }) => operation)).toEqual(['status', 'status']);
  expect(trace.slice(10, 12).every(({ key }) => typeof key === 'string' && /^\d+$/.test(key))).toBe(true);
  const pages = trace.slice(12);
  expect(pages.map(({ operation }) => operation)).toEqual([
    'head',
    'head',
    ...Array(32).fill('directory'),
    ...Array(32).fill('date'),
  ]);
  expect(pages.every(({ key }) => Array.isArray(key) && key.length === 2 && key.every(Number.isInteger))).toBe(true);
  for (const { key } of pages.slice(0, 2)) expect((key as number[])[1]).toBe(0);
}

export async function withOldSnapshot<T>(db: Db, run: () => Promise<T>) {
  let announce!: () => void;
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    announce = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holding = db.transaction(async (tx) => {
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`);
    await tx.execute(sql`SELECT pg_current_snapshot()`);
    announce();
    await released;
  });
  await Promise.race([opened, holding]);
  try {
    return await run();
  } finally {
    release();
    await holding;
  }
}

export async function growUnrelatedObjects(db: Db) {
  await db.execute(sql`
    DO $grow$
    DECLARE object_id oid := lo_create(0);
    BEGIN
      PERFORM lo_put(object_id, g::bigint * 2048, decode(repeat('a7', 2048), 'hex'))
      FROM generate_series(0, 159999) g;
    END
    $grow$`);
}

export async function rollbackPublications(db: Db, tenantId: string, count: number) {
  // 每次真实发布两个新块、复用未改的子树，切槽后由测试回滚顶层事务。
  await db.execute(sql`
    CREATE OR REPLACE FUNCTION f648_relation.test_publish_then_rollback(p_tenant uuid) RETURNS void
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
    DECLARE
      object_id oid;
      draft record;
    BEGIN
      PERFORM set_config('app.tenant_id', p_tenant::text, true);
      PERFORM FROM public.tenants WHERE id = p_tenant FOR KEY SHARE;
      PERFORM pg_advisory_xact_lock(f648_relation.gate_key(p_tenant));
      object_id := lo_create(0);
      SELECT * INTO draft FROM f648_relation.start_publish(p_tenant, object_id, false);
      PERFORM f648_relation.write_page(p_tenant, object_id, 1, '{"kind":"empty"}');
      PERFORM f648_relation.write_page(p_tenant, object_id, 0,
        draft.root || jsonb_build_object('xid', pg_current_xact_id()::text));
      PERFORM f648_relation.finish_publish(p_tenant, object_id, draft.handles, draft.active);
    END
    $$`);
  const rollback = new Error('合成发布写过页与槽后回滚');
  for (let i = 0; i < count; i++) {
    try {
      await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT f648_relation.test_publish_then_rollback(${tenantId})`);
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
  }
}
