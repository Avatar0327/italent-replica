import { randomUUID } from 'node:crypto';
import { type Db, pgErrorCode, sql, withPlatform, withTenant } from '@italent/db';
import { createTestDb, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { migratorBypassesRls } from './support/migrator-role.js';

const database = useTestDb();
const rowsOf = (result: unknown): unknown[] => (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows);

async function fixture(db: Db) {
  const tenant = randomUUID();
  const user = randomUUID();
  await withPlatform(db, async (tx) => {
    await tx.execute(sql`INSERT INTO tenants (id, code, name) VALUES (${tenant}, ${tenant}, '合成租户')`);
    await tx.execute(sql`INSERT INTO users (id, email, display_name)
      VALUES (${user}, ${user + '@example.com'}, '合成用户')`);
  });
  const query = (statement: ReturnType<typeof sql>) =>
    withTenant(db, tenant, async (tx) => rowsOf(await tx.execute(statement)));
  await query(sql`INSERT INTO tenant_memberships (tenant_id, user_id) VALUES (${tenant}, ${user})`);
  const batch = async (kind: string, status: string, total: number, expires = false) => {
    const id = randomUUID();
    await query(sql`INSERT INTO exit_import_batches
      (tenant_id, id, command_id, submitted_by, file_name, kind, status, total, expires_at)
      VALUES (${tenant}, ${id}, ${id}, ${user}, 'test.xlsx', ${kind}, ${status}, ${total},
        ${expires ? sql`now() + interval '15 days'` : sql`NULL`})`);
    return id;
  };
  return { tenant, user, query, batch };
}

async function rejected(operation: Promise<unknown>, code = '23514') {
  expect(await operation.then(() => 'accepted', pgErrorCode)).toBe(code);
}

it('F-03 迁移前的离职批次保留原状态和总数，新计数默认清零', async () => {
  const handle = await createTestDb({ migrateBefore: '_f645_import_schema' });
  try {
    const { tenant, user, query } = await fixture(handle.db);
    await query(sql`INSERT INTO exit_import_batches (tenant_id, command_id, submitted_by, file_name, total)
      VALUES (${tenant}, 'legacy', ${user}, 'exit.xlsx', 1000)`);
    await handle.migrate();
    expect(
      await query(sql`SELECT kind, status, total, conflict_count, skipped_count, overwritten_count
      FROM exit_import_batches`),
    ).toEqual([
      { kind: 'exit', status: 'queued', total: 1000, conflict_count: 0, skipped_count: 0, overwritten_count: 0 },
    ]);
  } finally {
    await handle.close();
  }
});

it('B-05 仅四种终态允许设置保留期，包括 stopped', async () => {
  const { batch } = await fixture(database().db);
  for (const status of ['completed', 'failed', 'stopped', 'expired']) await batch('tenant', status, 1, true);
  for (const status of ['uploading', 'prechecking', 'prechecked', 'queued', 'running']) {
    await rejected(batch('tenant', status, 1, true));
  }
});

it('B-06 零行上传可直接过期，封存及其他状态不可为零', async () => {
  const { batch, query } = await fixture(database().db);
  const id = await batch('tenant', 'uploading', 0);
  await rejected(query(sql`UPDATE exit_import_batches SET status='prechecking' WHERE id=${id}`));
  await query(sql`UPDATE exit_import_batches SET status='expired' WHERE id=${id}`);
  const upload = await batch('tenant', 'uploading', 1);
  expect(await query(sql`UPDATE exit_import_batches SET total=0 WHERE id=${upload} RETURNING total`)).toEqual([
    { total: 0 },
  ]);
  await query(sql`UPDATE exit_import_batches SET status='expired' WHERE id=${upload}`);
  await batch('tenant', 'expired', 0);
  await rejected(batch('tenant', 'uploading', -1));
  for (const status of ['prechecking', 'prechecked', 'queued', 'running', 'completed', 'stopped', 'failed']) {
    await rejected(batch('tenant', status, 0));
  }
  await rejected(batch('tenant', 'unknown', 1));
  await rejected(batch('unknown', 'queued', 1));
});

it.each(['exit', 'onboard', 'assignment', 'tenant'])('B-06 %s 的上下限同时约束插入和更新', async (kind) => {
  const { batch, query } = await fixture(database().db);
  const max = kind === 'tenant' ? 20000 : 1000;
  await batch(kind, 'completed', 1);
  const id = await batch(kind, 'completed', max);
  await rejected(batch(kind, 'queued', max + 1));
  await rejected(batch(kind, 'queued', 0));
  await rejected(query(sql`UPDATE exit_import_batches SET total=${max + 1} WHERE id=${id}`));
});

it('AC-IMP-FW B-02/03 §7.2 每租户仅限一个非终态整租户批次，终态释放且不限制离职', async () => {
  const { batch, query } = await fixture(database().db);
  const other = await fixture(database().db);
  const id = await batch('tenant', 'uploading', 0);
  await other.batch('tenant', 'queued', 1);
  await batch('exit', 'running', 1);
  for (const kind of ['onboard', 'assignment']) {
    await batch(kind, 'queued', 1);
    await batch(kind, 'running', 1);
  }
  for (const status of ['completed', 'failed', 'stopped', 'expired']) await batch('tenant', status, 1);
  for (const status of ['uploading', 'prechecking', 'prechecked', 'queued', 'running']) {
    await rejected(batch('tenant', status, 1), '23505');
  }
  await query(sql`UPDATE exit_import_batches SET status='expired' WHERE id=${id}`);
  await batch('tenant', 'running', 1);
});

const tables = ['import_sheet_chunks', 'import_row_results', 'import_audit_links'];
function inserts(tenant: string, batch: string) {
  return [
    sql`INSERT INTO import_sheet_chunks (tenant_id,batch_id,sheet,chunk_no,rows,row_count)
      VALUES (${tenant},${batch},'人员',1,'[{}]',1)`,
    sql`INSERT INTO import_row_results (tenant_id,batch_id,sheet,row_no)
      VALUES (${tenant},${batch},'人员',1)`,
    sql`INSERT INTO import_audit_links (tenant_id,batch_id,sheet,row_no,seq,audit_event_id,target_type,target_id)
      VALUES (${tenant},${batch},'人员',1,1,gen_random_uuid(),'employee',gen_random_uuid())`,
  ];
}

it('T-07 三表均强制 RLS，有租户时只读本租户，受限角色裸读为零', async () => {
  const { db } = database();
  const a = await fixture(db);
  const b = await fixture(db);
  const id = await a.batch('tenant', 'completed', 1);
  for (const insert of inserts(a.tenant, id)) await a.query(insert);
  const bypass = await migratorBypassesRls(db);
  for (const table of tables) {
    const read = sql`SELECT * FROM ${sql.identifier(table)}`;
    expect(await a.query(read)).toHaveLength(1);
    expect(await b.query(read)).toHaveLength(0);
    expect(
      await a.query(sql`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid=${table}::regclass`),
    ).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    await db.transaction(async (tx) => {
      // app_owner 直接验裸连接；PGlite / 超级用户切换到受限角色。
      if (bypass) await tx.execute(sql`SET LOCAL ROLE app_user`);
      expect(rowsOf(await tx.execute(read))).toEqual([]);
    });
  }
});

it('T-09 自租户上下文引用他租户批次，三张表和续跑均被复合外键拒绝', async () => {
  const a = await fixture(database().db);
  const b = await fixture(database().db);
  const local = await a.batch('tenant', 'failed', 1);
  const foreign = await b.batch('tenant', 'failed', 1);
  for (const insert of inserts(a.tenant, foreign)) await rejected(a.query(insert), '23503');
  await rejected(a.query(sql`UPDATE exit_import_batches SET resume_of=${foreign} WHERE id=${local}`), '23503');
  const next = await a.batch('tenant', 'queued', 1);
  await a.query(sql`UPDATE exit_import_batches SET resume_of=${local} WHERE id=${next}`);
});

it('AC-IMP-FW §9.3 暂存块可置空，决定只能写入有冲突的行，行状态与归因值受约束', async () => {
  const { tenant, query, batch } = await fixture(database().db);
  const id = await batch('onboard', 'prechecked', 1);
  for (const insert of inserts(tenant, id)) await query(insert);
  await rejected(query(sql`UPDATE import_sheet_chunks SET chunk_no=0`));
  await rejected(query(sql`UPDATE import_sheet_chunks SET row_count=2`));
  await query(sql`UPDATE import_sheet_chunks SET rows=NULL`);
  await rejected(query(sql`UPDATE import_audit_links SET seq=2`), '42501');
  for (const field of ['conflict_count', 'skipped_count', 'overwritten_count']) {
    await rejected(query(sql`UPDATE exit_import_batches SET ${sql.identifier(field)}=-1 WHERE id=${id}`));
  }
  await rejected(query(sql`UPDATE import_row_results SET cause_row_no=0`));
  await rejected(query(sql`UPDATE import_row_results SET errors='{}'::jsonb`));
  await rejected(query(sql`UPDATE import_row_results SET row_no=0`));
  await rejected(query(sql`UPDATE import_row_results SET decision='skip'`));
  await query(sql`UPDATE import_row_results SET conflict_kind='employee', decision='overwrite'`);
  for (const field of ['status', 'decision', 'rollback_cause', 'gate_class', 'gate_source']) {
    await rejected(query(sql`UPDATE import_row_results SET ${sql.identifier(field)}='invalid'`));
  }
});
