/** DEC-1220：每态新连接首发请求，只取 auto_explain 顶层原执行计划。 */
import { createPgDb, sql, type Db } from '@italent/db';
import { expect } from 'vitest';

type Plan = {
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'Node Type': string;
  Plans?: Plan[];
};
export type Execution = { 'Query Text': string; Plan: Plan };

const readPages = (plan: Plan) => (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0);

export function phaseOf(query: string) {
  if (query.includes('public.f648_relation_counts(')) return 'model';
  if (query.includes('tenant_account_active(user_id)') || query.includes('tenant_account_active(l.user_id)'))
    return 'account';
  if (/permission_|personnel_fields/.test(query)) return 'configuration';
  if (query.includes('survey360_people p') && query.includes('ILIKE')) return 'candidate';
  return 'other';
}

export async function measureExecution<T>(db: Db, run: (origin: Db) => Promise<T>) {
  const [catalog] = (await db.execute(sql`SELECT current_database() AS name`)) as unknown as { name: string }[];
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `/${catalog!.name}`;
  const executions: Execution[] = [];
  let collecting = false;
  const connection = createPgDb(url.toString(), {
    max: 1,
    onNotice(message) {
      if (!collecting) return;
      const raw = /^duration: .*? plan:\n([\s\S]+)$/.exec(message)?.[1];
      if (raw) executions.push(JSON.parse(raw) as Execution);
    },
  });
  try {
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
