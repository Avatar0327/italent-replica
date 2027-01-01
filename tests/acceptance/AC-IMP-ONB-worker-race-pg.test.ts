/**
 * F-645 S1b-5b C8 真 PostgreSQL 双连接（普通角色 app_owner）：导入给已有账号补成员关系时，别的事务正在加同一个成员。
 * 导入那一行真的等在对方的唯一键上；对方提交后该行整行回滚，只记系统错误，后面的行照常成功。
 */
import { createUser, sql, type Db } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { row } from './AC-IMP-ONB-precheck-support.js';
import { OK, SYSTEM, workerWorld } from './AC-IMP-ONB-worker-support.js';
import { withHeldLock } from './support/pg-interleave.js';
import { cmd } from './support/tenant-api.js';

const database = useTestDb();

/** 等到有会话确实被 blocker 这个进程挡住，且挡在写成员关系上。 */
async function waitBlockedBy(db: Db, blocker: number) {
  for (let i = 0; i < 200; i += 1) {
    const rows = rowsOf(
      await db.execute(sql`SELECT a.pid FROM pg_stat_activity a WHERE a.datname=current_database()
        AND ${blocker}::int = ANY(pg_blocking_pids(a.pid)) AND a.query ILIKE '%insert into "tenant_memberships"%'`),
    );
    if (rows.length) return rows.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('没有会话等在写成员关系上');
}

it.skipIf(testDbMode() !== 'pg')(
  'AC-IMP-ONB 5b C8 账号正被别处加入本租户：只失败该行，放开后原样重导成功',
  async () => {
    const { db } = database();
    const w = await workerWorld(db);
    const { tenantId } = w.ctx;
    const user = await createUser(db, { email: 'u2@example.com', displayName: '合成成员' }, cmd());
    const batchId = await w.precheckRows([row(2, { X: '合成学校' }), row(3)]);
    const tried: number[] = [];
    w.hooks.before = (rowNo) => void tried.push(rowNo);
    let blocker = 0;
    const done = await withHeldLock(
      {
        run: w.run,
        take: async (tx) => {
          await tx.execute(sql`INSERT INTO tenant_memberships(tenant_id,user_id) VALUES (${tenantId},${user.id})`);
          blocker = rowsOf<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid;
        },
      },
      async ({ track, release }) => {
        const running = track(w.execute(batchId));
        expect(await waitBlockedBy(db, blocker)).toBe(1);
        await release();
        return running;
      },
    );
    expect(done.results).toEqual({ 2: SYSTEM, 3: OK });
    expect(done).toMatchObject({
      status: 'completed',
      lastError: null,
      attempts: 1,
      createdCount: 1,
      errorRowCount: 1,
    });
    expect(tried).toEqual([2, 3]);
    // 没有留下人员、任职和绑定；账号与成员关系是对方建的那一份
    const left = await w.run(async (tx) => {
      const count = async (query: ReturnType<typeof sql>) => rowsOf(await tx.execute(query)).length;
      return {
        people: await count(sql`SELECT id FROM employment_employees WHERE lower(code)='c2'`),
        names: await count(sql`SELECT id FROM employment_employees WHERE lower(code)='c3'`),
        records: await count(sql`SELECT id FROM employment_records`),
        links: await count(sql`SELECT user_id FROM permission_user_person_links WHERE user_id=${user.id}`),
        members: await count(sql`SELECT user_id FROM tenant_memberships WHERE user_id=${user.id}`),
        sources: await count(sql`SELECT source_code FROM employee_import_mappings WHERE source_code='src2'`),
      };
    });
    expect(left).toEqual({ people: 0, names: 1, records: 1, links: 0, members: 1, sources: 0 });

    const again = await w.importRows([row(2, { X: '合成学校' }), row(3)], { 3: 'skip' });
    expect(again.results).toEqual({ 2: OK, 3: 'skipped' });
    expect((await w.person(await w.idOf('C2'))).accounts).toMatchObject([{ userId: user.id }]);
  },
);
