/** A5 补充：users.email 是唯一键，核实真实改名与已有外键引用之间的行锁兼容性。 */
import './support/exit-gate-enforced.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { type Db, getUser, pgErrorCode, sql, upsertSystemSetting, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { holdTenant } from '../../apps/api/src/modules/auth/session-resolver.js';
import { waitUntilBlocked } from './support/auth-session.js';
import { overrideSetting } from '../../apps/api/src/modules/tenant-settings/service.js';
import { changeRehireLoginEmail, lockBoundAccount } from '../../apps/api/src/modules/permission/user-provisioning.js';
import { downstreamWorld } from './AC-EXIT-downstream-support.js';
import { insertSession, rowsOf } from './support/auth-s1a.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();

async function sessionOf(db: Db, userId: string) {
  return { userId, sessionId: await insertSession(db, userId), epoch: '0', lockNow: () => null };
}

it.skipIf(testDbMode() !== 'pg')('A5 重聘改邮箱 × 本人租户配置提交复核（真 PG，PGlite 跳过）', async () => {
  const { db } = testDb();
  const today = '2026-10-06';
  const w = await downstreamWorld(db, `s1c3a-${uniqueSuffix()}`, today);
  const now = new Date(`${today}T01:00:00Z`);
  const tenantId = w.session.tenant.id;
  const userId = await w.applicantAccount(w.employee.id);
  const session = await sessionOf(db, userId);
  const operator = await sessionOf(db, w.session.user.id);
  const email = `rename-${uniqueSuffix()}@example.com`;
  const key = 's1c3a.test';
  await upsertSystemSetting(
    db,
    { key, description: '测试', expectedVersion: 0, value: true, overridable: true },
    cmd(),
  );

  let entered!: (pid: number) => void;
  const started = new Promise<number>((done) => (entered = done));
  let release!: () => void;
  const allowCheck = new Promise<void>((done) => (release = done));
  const setting = withTenant(db, tenantId, async (tx) => {
    await overrideSetting(tx, { tenantId, userId, commandId: cmd().commandId, key, expectedRevision: 0, now }, false);
    entered(rowsOf<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid);
    await allowCheck;
    await holdTenant(tx, { userId, session });
  });
  const holder = await Promise.race([started, setting]);
  expect(typeof holder).toBe('number');
  let phase = 'prelock';
  const rename = withTenant(db, tenantId, async (tx) => {
    const write = { tenantId, userId: w.session.user.id, session: operator, commandId: cmd().commandId, now };
    await lockBoundAccount(tx, userId, write);
    phase = 'rename';
    const result = await changeRehireLoginEmail(tx, write, userId, email);
    expect(result).not.toBeNull();
    phase = 'done';
  });
  const both = Promise.allSettled([setting, rename]);
  let waitingAt: string | undefined;
  try {
    const until = performance.now() + 3000;
    while (performance.now() < until && String(phase) !== 'done') {
      const rows = await db.execute(sql`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
        AND ${Number(holder)}::int = ANY(pg_blocking_pids(pid))`);
      if (rowsOf(rows).length) {
        waitingAt = phase;
        break;
      }
      await sleep(10);
    }
  } finally {
    release();
  }
  const results = (await both).map((r) =>
    r.status === 'fulfilled' ? 'ok' : (pgErrorCode(r.reason) ?? String(r.reason)),
  );
  expect(results, `重聘等待位置 ${waitingAt ?? '未观察到'}（依次为配置、重聘）`).toEqual(['ok', 'ok']);
  expect((await getUser(db, userId))?.email).toBe(email);
});

it.skipIf(testDbMode() !== 'pg')('A11 重聘先改邮箱，本人保存配置等到提交（真 PG，PGlite 跳过）', async () => {
  const { db } = testDb();
  const today = '2026-10-06';
  const w = await downstreamWorld(db, uniqueSuffix(), today);
  const tenantId = w.session.tenant.id;
  const userId = await w.applicantAccount(w.employee.id);
  const session = await sessionOf(db, userId);
  const operator = await sessionOf(db, w.session.user.id);
  const now = new Date(`${today}T01:00:00Z`);
  const email = `reverse-${uniqueSuffix()}@example.com`;
  const key = 's1c3a.reverse';
  await upsertSystemSetting(
    db,
    { key, description: '测试', expectedVersion: 0, value: true, overridable: true },
    cmd(),
  );
  let signal!: (v: number) => void;
  const entered = new Promise<number>((done) => (signal = done));
  let unlock!: () => void;
  const hold = new Promise<void>((done) => (unlock = done));
  const rename = withTenant(db, tenantId, async (tx) => {
    const actor = { tenantId, userId: w.session.user.id, session: operator, now, commandId: cmd().commandId };
    await lockBoundAccount(tx, userId, actor);
    expect(await changeRehireLoginEmail(tx, actor, userId, email)).not.toBeNull();
    signal(rowsOf<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid);
    await hold;
  });
  const holder = await Promise.race([entered, rename]);
  expect(typeof holder).toBe('number');
  let wrote = false;
  const setting = withTenant(db, tenantId, async (tx) => {
    await overrideSetting(tx, { tenantId, userId, now, key, commandId: cmd().commandId, expectedRevision: 0 }, false);
    wrote = true;
    await holdTenant(tx, { userId, session });
  });
  let blockedAt: string | undefined;
  try {
    const until = performance.now() + 3000;
    while (performance.now() < until) {
      if (
        rowsOf(
          await db.execute(sql`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
        AND ${Number(holder)}::int=ANY(pg_blocking_pids(pid))`),
        ).length
      ) {
        blockedAt = wrote ? '提交复核' : '外键';
        break;
      }
      await sleep(10);
    }
  } finally {
    unlock();
  }
  const settled = await Promise.allSettled([rename, setting]);
  expect(settled.map((r) => (r.status === 'fulfilled' ? 'ok' : pgErrorCode(r.reason)))).toEqual(['ok', 'ok']);
  expect((await getUser(db, userId))?.email).toBe(email);
  expect(blockedAt).toBe('提交复核');
});

it.skipIf(testDbMode() !== 'pg')('A5/A11 两名操作者互为重聘目标，末尾仅重入（真 PG，PGlite 跳过）', async () => {
  const { db } = testDb();
  const today = '2026-10-06';
  const w = await downstreamWorld(db, uniqueSuffix(), today);
  const tenantId = w.session.tenant.id;
  const x = await w.applicantAccount(w.employee.id);
  const y = await w.applicantAccount((await w.hired('第二位')).employee.id);
  const suffix = uniqueSuffix();
  const email = (id: string) => `${id}-${suffix}@example.com`;
  const sx = await insertSession(db, x);
  const sy = await insertSession(db, y);
  let locked!: () => void;
  const held = new Promise<void>((done) => (locked = done));
  let release!: () => void;
  const resume = new Promise<void>((done) => (release = done));
  const rename = (userId: string, target: string, sessionId: string) =>
    withTenant(db, tenantId, async (tx) => {
      const session = { userId, sessionId, epoch: '0', lockNow: () => null };
      const write = { tenantId, userId, now: new Date(`${today}T01:00:00Z`), commandId: cmd().commandId, session };
      await lockBoundAccount(tx, target, write);
      if (userId === x) {
        locked();
        await resume;
      }
      expect(await changeRehireLoginEmail(tx, write, target, email(target))).not.toBeNull();
      await holdTenant(tx, write);
    });
  const first = rename(x, y, sx);
  await Promise.race([held, first]);
  const both = Promise.allSettled([first, rename(y, x, sy)]);
  const blocked = await waitUntilBlocked(db, 1, 3000).finally(release);
  const results = await both;
  expect(blocked).toBe(true);
  expect(results.map((r) => (r.status === 'fulfilled' ? 'ok' : pgErrorCode(r.reason)))).toEqual(['ok', 'ok']);
  for (const id of [x, y]) expect((await getUser(db, id))?.email).toBe(email(id));
});
