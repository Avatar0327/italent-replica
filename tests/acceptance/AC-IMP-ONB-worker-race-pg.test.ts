/**
 * F-645 S1b-5b C8 真 PostgreSQL 双连接（普通角色 app_owner）：导入给已有账号补成员关系，同时别处也在加这个成员。
 * 两边都先锁账号行（tenant_provision_account、tenant_prelock_membership_insert），所以总是一前一后，导入这边
 * 不会撞上 BUSY。撞上唯一键之后怎么处理，见 worker.test.ts 里用触发器模拟的那一条。
 */
import { createUser, pgErrorCode, sql, type Db, type Tx } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { row } from './AC-IMP-ONB-precheck-support.js';
import { OK, workerWorld, type WorkerWorld } from './AC-IMP-ONB-worker-support.js';
import { withHeldLock } from './support/pg-interleave.js';
import { cmd } from './support/tenant-api.js';

const database = useTestDb();
const onPg = it.skipIf(testDbMode() !== 'pg');

const pidOf = async (tx: Tx) => rowsOf<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid;

/** 等到有会话确实被 blocker 这个进程挡住，且挡在指定语句上。 */
async function waitBlockedBy(db: Db, blocker: number, statement: string) {
  for (let i = 0; i < 400; i += 1) {
    const rows = rowsOf(
      await db.execute(sql`SELECT a.pid FROM pg_stat_activity a WHERE a.datname=current_database()
        AND ${blocker}::int = ANY(pg_blocking_pids(a.pid)) AND a.query ILIKE ${`%${statement}%`}`),
    );
    if (rows.length) return rows.length;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`没有会话等在 ${statement} 上`);
}

const join = (w: WorkerWorld, tx: Tx, userId: string) =>
  tx.execute(sql`INSERT INTO tenant_memberships(tenant_id,user_id) VALUES (${w.ctx.tenantId},${userId})`);

/** 导入的人绑到原来那个账号，成员关系只有一份。 */
async function expectBound(w: WorkerWorld, code: string, userId: string) {
  expect((await w.person(await w.idOf(code))).accounts).toMatchObject([{ userId }]);
  const query = sql`SELECT status FROM tenant_memberships WHERE user_id=${userId}`;
  expect(rowsOf(await w.run((tx) => tx.execute(query)))).toEqual([{ status: 'active' }]);
}

onPg('AC-IMP-ONB 5b C8 别处先加了这个成员：导入等它提交后接着绑定，不失败也不重复加', async () => {
  const { db } = database();
  const w = await workerWorld(db);
  const user = await createUser(db, { email: 'u2@example.com', displayName: '合成成员' }, cmd());
  const batchId = await w.precheckRows([row(2), row(3)]);
  let blocker = 0;
  const take = async (tx: Tx) => {
    await join(w, tx, user.id);
    blocker = await pidOf(tx);
  };
  const done = await withHeldLock({ run: w.run, take }, async ({ track, release }) => {
    const running = track(w.execute(batchId));
    expect(await waitBlockedBy(db, blocker, 'tenant_provision_account')).toBe(1);
    await release();
    return running;
  });
  expect(done.results).toEqual({ 2: OK, 3: OK });
  await expectBound(w, 'C2', user.id);
});

onPg('AC-IMP-ONB 5b C8 导入先占住账号：别处等导入提交后才撞唯一键，导入不受影响', async () => {
  const { db } = database();
  const w = await workerWorld(db);
  const user = await createUser(db, { email: 'u12@example.com', displayName: '合成成员' }, cmd());
  const batchId = await w.precheckRows([row(12), row(13)]);
  let late: Promise<string | undefined> | undefined;
  w.hooks.after = async (rowNo, tx) => {
    if (rowNo !== 12) return;
    late = w.run((other) => join(w, other, user.id)).then(() => '加成功了', pgErrorCode);
    expect(await waitBlockedBy(db, await pidOf(tx), 'INSERT INTO tenant_memberships')).toBe(1);
  };
  const done = await w.execute(batchId);
  expect(await late).toBe('23505');
  expect(done.results).toEqual({ 12: OK, 13: OK });
  await expectBound(w, 'C12', user.id);
});
