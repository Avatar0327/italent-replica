/** A3/A5 交错：同租户异人同键，重聘不改邮箱。命令台账的主键不含发起人。 */
import './support/exit-gate-enforced.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { type Db, getUser, pgErrorCode, sql, type Tx, upsertSystemSetting } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { runCommand } from '../../apps/api/src/commands.js';
import { changeRehireLoginEmail, lockBoundAccount } from '../../apps/api/src/modules/permission/user-provisioning.js';
import { overrideSetting } from '../../apps/api/src/modules/tenant-settings/service.js';
import { downstreamWorld } from './AC-EXIT-downstream-support.js';
import { insertSession, rowsOf } from './support/auth-s1a.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();

// 记录原始事务异常，防止失败后回查把死锁替换成正常的同键冲突。只在第一笔事务中展开拟新增的末尾锁。
function trace(db: Db, states: string[], beforeCommit?: (tx: Tx) => Promise<void>) {
  const wrapped: Db = Object.create(db);
  let first = true;
  wrapped.transaction = async (fn, config) => {
    if (!first) return db.transaction(fn, config);
    first = false;
    return db.transaction(async (tx) => {
      try {
        const result = await fn(tx);
        await beforeCommit?.(tx);
        return result;
      } catch (error) {
        const code = pgErrorCode(error);
        if (code) states.push(code);
        throw error;
      }
    }, config);
  };
  return wrapped;
}

it.skipIf(testDbMode() !== 'pg')('A3/A5 同键重聘与本人保存配置不互等（真 PG，PGlite 跳过）', async () => {
  const { db } = testDb();
  const today = '2026-10-06';
  const now = new Date(`${today}T01:00:00Z`);
  const w = await downstreamWorld(db, uniqueSuffix(), today);
  const { id: tenantId, timezone } = w.session.tenant;
  const x = await w.applicantAccount(w.employee.id);
  const email = (await getUser(db, x))!.email!;
  expect(email).toBeTruthy();
  const context = async (userId: string) => ({
    tenantId,
    timezone,
    userId,
    session: { userId, sessionId: await insertSession(db, userId), epoch: '0', lockNow: () => null },
  });
  const actor = await context(w.session.user.id);
  const owner = await context(x);
  expect(actor.userId).not.toBe(x);
  const key = 's1c3a.ledger';
  await upsertSystemSetting(
    db,
    { key, description: '测试', expectedVersion: 0, value: true, overridable: true },
    cmd(),
  );
  const id = cmd().commandId;
  const raw: string[] = [];
  let signal!: (pid: number) => void;
  const held = new Promise<number>((done) => (signal = done));
  let release!: () => void;
  const allowInsert = new Promise<void>((done) => (release = done));

  // B 的重聘联系人邮箱等于原登录名，0184 返回 unchanged，不存在唯一邮箱 UPDATE 升锁。
  const rehire = runCommand(trace(db, raw), actor, {
    id,
    fingerprint: { op: 'rehire', employeeId: w.employee.id },
    execute: async (tx, commandId) => {
      const write = { ...actor, now, commandId };
      const lock: (tx: Tx, target: string, ctx: typeof write) => Promise<void> = lockBoundAccount;
      await lock(tx, x, write);
      expect(await changeRehireLoginEmail(tx, write, x, email)).toBeNull();
      signal(rowsOf<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid);
      await allowInsert;
      return { status: 200, body: { id: w.employee.id } };
    },
  });
  const holder = await Promise.race([held, rehire]);
  expect(typeof holder).toBe('number');

  // A 完成真实业务写、审计、台账 INSERT 后，在同一事务用已有函数按卡片取租户与本人 users SHARE。
  const settingDb = trace(db, raw, async (tx) => {
    await tx.execute(sql`SELECT tenant_lock_account(${x}::uuid)`);
  });
  const setting = runCommand(settingDb, owner, {
    id,
    fingerprint: { op: 'override', key, expectedRevision: 0, value: false },
    execute: async (tx, commandId) => ({
      status: 200,
      body: await overrideSetting(tx, { ...owner, now, key, commandId, expectedRevision: 0 }, false),
    }),
  });
  const both = Promise.allSettled([setting, rehire]);
  let waiting = false;
  try {
    const until = performance.now() + 3000;
    while (performance.now() < until) {
      const blocked = await db.execute(sql`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
        AND ${Number(holder)}::int=ANY(pg_blocking_pids(pid)) AND query LIKE '%tenant_lock_account%'`);
      if (rowsOf(blocked).length) {
        waiting = true;
        break;
      }
      await sleep(10);
    }
  } finally {
    release();
  }
  const outcomes = (await both).map((r) => (r.status === 'fulfilled' ? 'ok' : r.reason.code));
  expect(waiting).toBe(true);
  expect(raw, `回查后结果 ${JSON.stringify(outcomes)}`).not.toContain('40P01');
  expect(outcomes.sort()).toEqual(['IDEMPOTENCY_CONFLICT', 'ok']);
});
