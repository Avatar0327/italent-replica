/** DEC-1469：双方都未看到成员行时，不能一方持 state 等唯一键，另一方持唯一键等 state。 */
import { setTimeout as sleep } from 'node:timers/promises';
import { type Db, grantMembershipIn, pgErrorCode, runPlatformCommand, sql, type Tx, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { registerExternalUser } from '../../apps/api/src/modules/permission/tenant-users.js';
import { insertSession, member, newTenant, newUser, rowsOf, stateOf } from './support/auth-s1a.js';
import { cmd } from './support/tenant-api.js';

const testDb = useTestDb();

function barrier<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

async function pid(tx: Tx) {
  return rowsOf<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid;
}

async function waiting(db: Db, holder: number) {
  const until = performance.now() + 3000;
  while (performance.now() < until) {
    const waiters = await db.execute(sql`SELECT pid FROM pg_stat_activity
      WHERE datname=current_database() AND ${holder}::int = ANY(pg_blocking_pids(pid))`);
    if (rowsOf(waiters).length) return true;
    await sleep(10);
  }
  return false;
}

async function observe(run: () => Promise<unknown>) {
  try {
    await run();
    return 'ok';
  } catch (error) {
    return pgErrorCode(error) ?? (error as { code?: string }).code ?? 'unexpected';
  }
}

describe.skipIf(testDbMode() !== 'pg')('A10 补③ 无成员行（真 PG，PGlite 跳过）', () => {
  it.each(['登记', '授予'])('%s先持锁，另一笔明确冲突，只有一条有效成员关系', async (first) => {
    const { db } = testDb();
    const { id: tenantId } = await newTenant(db);
    const actor = await newUser(db);
    const target = await newUser(db);
    await member(db, tenantId, actor.id);
    const sessionId = await insertSession(db, actor.id);
    const write = {
      tenantId,
      userId: actor.id,
      commandId: cmd().commandId,
      now: new Date(),
      session: { userId: actor.id, sessionId, epoch: '0', lockNow: () => null },
    };
    const input = { email: target.email!, displayName: target.displayName, businessIdentity: '顾问' };
    const held = barrier<number>();
    const release = barrier<void>();
    const pause = async (tx: Tx) => {
      held.resolve(await pid(tx));
      await release.promise;
    };
    const register = () =>
      withTenant(db, tenantId, async (tx) => {
        if (first === '登记') {
          // 在 0277 尚未安装的基线上也精确构造“租户方已预锁目标 state、尚未 INSERT”。
          await tx.execute(sql`SELECT tenant_lock_account(NULL)`);
          await tx.execute(sql`SET LOCAL ROLE app_platform`);
          await tx.execute(sql`SELECT auth_lock_accounts(ARRAY[${target.id}::uuid])`);
          await tx.execute(sql`SET LOCAL ROLE app_user`);
          await pause(tx);
        }
        return registerExternalUser(tx, write, input);
      });
    const meta = cmd();
    const change = { tenantId, userId: target.id, expectedRevision: 0 };
    let rawGrant: string | undefined;
    const grant = () =>
      runPlatformCommand(db, meta, 'tenant_membership.grant', change, async (ctx) => {
        try {
          const saved = await grantMembershipIn(ctx, change, meta);
          if (first === '授予') await pause(ctx.tx);
          return saved;
        } catch (error) {
          rawGrant = pgErrorCode(error);
          throw error;
        }
      });
    const [lead, follow] = first === '登记' ? ([register, grant] as const) : ([grant, register] as const);
    const one = observe(lead);
    const holder = await Promise.race([held.promise, one]);
    expect(typeof holder).toBe('number');
    const two = observe(follow);
    const blocked = await waiting(db, Number(holder)).finally(() => release.resolve());
    const results = await Promise.all([one, two]);
    expect(blocked).toBe(true);
    expect([rawGrant, ...results]).not.toContain('40P01');
    expect(results).toEqual(['ok', first === '登记' ? 'REVISION_CONFLICT' : 'CONFLICT']);
    const members = await withTenant(db, tenantId, (tx) =>
      tx.execute(sql`SELECT status FROM tenant_memberships
      WHERE tenant_id=${tenantId} AND user_id=${target.id}`),
    );
    expect(rowsOf(members)).toEqual([{ status: 'active' }]);
    expect((await stateOf(db, target.id))?.usable).toBe(1);
  });
});

it.skipIf(testDbMode() !== 'pg')('A8/A10 无会话登记同样先等 state，不占唯一键（真 PG，PGlite 跳过）', async () => {
  const { db } = testDb();
  const { id: tenantId } = await newTenant(db);
  const actor = await newUser(db),
    target = await newUser(db);
  await member(db, tenantId, actor.id);
  const meta = cmd();
  const change = { tenantId, userId: target.id, expectedRevision: 0 };
  const held = barrier<number>(),
    resume = barrier<void>();
  const platform = observe(() =>
    runPlatformCommand(db, meta, 'tenant_membership.grant', change, async (ctx) => {
      await ctx.tx.execute(sql`SET LOCAL lock_timeout='400ms'`);
      await ctx.tx.execute(sql`SELECT auth_lock_accounts(ARRAY[${target.id}::uuid])`);
      held.resolve(await pid(ctx.tx));
      await resume.promise;
      return grantMembershipIn(ctx, change, meta);
    }),
  );
  const holder = await Promise.race([held.promise, platform]);
  expect(typeof holder).toBe('number');
  const registration = observe(() =>
    withTenant(db, tenantId, (tx) =>
      registerExternalUser(
        tx,
        { tenantId, userId: actor.id, commandId: cmd().commandId, now: new Date() },
        { email: target.email!, displayName: target.displayName, businessIdentity: '顾问' },
      ),
    ),
  );
  const blocked = await waiting(db, Number(holder)).finally(() => resume.resolve());
  const results = await Promise.all([platform, registration]);
  expect(results).not.toContain('40P01');
  expect(blocked).toBe(true);
  expect(results).toEqual(['ok', 'CONFLICT']);
  expect((await stateOf(db, target.id))?.usable).toBe(1);
});
