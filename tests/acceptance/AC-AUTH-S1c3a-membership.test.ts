/** DEC-1469：双方都未看到成员行时，不能一方持 state 等唯一键，另一方持唯一键等 state。 */
import { setTimeout as sleep } from 'node:timers/promises';
import { type Db, grantMembershipIn, pgErrorCode, runPlatformCommand, sql, type Tx, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { downstreamWorld } from './AC-EXIT-downstream-support.js';
import { uniqueSuffix } from './support/unique.js';
import { holdTenant } from '../../apps/api/src/modules/auth/session-resolver.js';
import { provisionEmployeeUser } from '../../apps/api/src/modules/permission/user-provisioning.js';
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
          // DEC-1564：按真实登记入口预锁目标账号和 state，在插入成员前暂停。
          await holdTenant(tx, write, undefined, target.email!);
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

describe.skipIf(testDbMode() !== 'pg')('A8/A10 无会话登记与平台授予串行（真 PG，PGlite 跳过）', () => {
  it.each([
    ['登记', '外部登记'],
    ['授予', '外部登记'],
    ['登记', 'Offer 同步建号'],
    ['授予', 'Offer 同步建号'],
  ])('%s先持锁，%s双方均无死锁，最终只有一条有效成员关系', async (first, source) => {
    const { db } = testDb();
    const w = await downstreamWorld(db, uniqueSuffix(), '2026-10-06');
    const tenantId = w.session.tenant.id;
    const actor = w.session.user;
    const employeeId = source === 'Offer 同步建号' ? (await w.session.employee('待同步')).id : '';
    const target = await newUser(db);
    const meta = cmd();
    const change = { tenantId, userId: target.id, expectedRevision: 0 };
    const held = barrier<number>(),
      resume = barrier<void>();
    const raw: string[] = [];
    let loser: unknown;
    const track = async <T>(op: () => Promise<T>) => {
      try {
        return await op();
      } catch (e) {
        const code = pgErrorCode(e);
        if (code) raw.push(code);
        loser = e;
        throw e;
      }
    };
    const platform = () =>
      runPlatformCommand(db, meta, 'tenant_membership.grant', change, async (ctx) => {
        await ctx.tx.execute(sql`SET LOCAL lock_timeout='400ms'`);
        if (first === '授予') {
          await ctx.tx.execute(sql`SELECT auth_lock_accounts(ARRAY[${target.id}::uuid])`);
          held.resolve(await pid(ctx.tx));
          await resume.promise;
        }
        return track(() => grantMembershipIn(ctx, change, meta));
      });
    const registration = () =>
      withTenant(db, tenantId, async (tx) => {
        const write = { tenantId, userId: actor.id, commandId: cmd().commandId, now: new Date() };
        // offer/sync.ts 的无会话建号端口，使用尚未绑定的员工。
        const row = await track<unknown>(() =>
          source === 'Offer 同步建号'
            ? provisionEmployeeUser(tx, write, {
                employeeId,
                loginEmail: target.email!,
                displayName: target.displayName,
                accountRequired: true,
              })
            : registerExternalUser(tx, write, {
                email: target.email!,
                displayName: target.displayName,
                businessIdentity: '顾问',
              }),
        );
        if (first === '登记') {
          held.resolve(await pid(tx));
          await resume.promise;
        }
        return row;
      });
    const [lead, follow] = first === '登记' ? ([registration, platform] as const) : ([platform, registration] as const);
    const one = observe(lead);
    const holder = await Promise.race([held.promise, one]);
    expect(typeof holder).toBe('number');
    const two = observe(follow);
    const blocked = await waiting(db, Number(holder)).finally(() => resume.resolve());
    const results = await Promise.all([one, two]);
    expect(results).not.toContain('40P01');
    expect(raw).not.toContain('40P01');
    expect(blocked).toBe(true);
    if (first === '授予' && source === 'Offer 同步建号') {
      expect(results).toEqual(['ok', 'ok']);
      const accounts = await db.execute(sql`SELECT id FROM users WHERE lower(email)=lower(${target.email})`);
      expect(rowsOf(accounts)).toEqual([{ id: target.id }]);
      const bound = await withTenant(db, tenantId, (tx) =>
        tx.execute(sql`SELECT m.user_type, m.revision, l.employee_id FROM tenant_memberships m
          JOIN permission_user_person_links l USING (tenant_id, user_id)
          WHERE m.tenant_id=${tenantId} AND m.user_id=${target.id}`),
      );
      expect(rowsOf(bound)).toEqual([{ user_type: 'internal', revision: 2, employee_id: employeeId }]);
    } else if (first === '授予') {
      expect(results).toEqual(['ok', 'CONFLICT']);
      expect(loser).toMatchObject({ status: 409, details: { reason: 'USER_ALREADY_MEMBER' } });
    } else {
      expect(results).toEqual(['ok', 'REVISION_CONFLICT']);
      expect(loser).toMatchObject({ code: 'REVISION_CONFLICT', expectedRevision: 0 });
    }
    const rows = await withTenant(db, tenantId, (tx) =>
      tx.execute(sql`SELECT status FROM tenant_memberships
    WHERE tenant_id=${tenantId} AND user_id=${target.id}`),
    );
    expect(rowsOf(rows)).toEqual([{ status: 'active' }]);
    expect((await stateOf(db, target.id))?.usable).toBe(1);
  });
});

it('DEC-1475 同一成员唯一键冲突跳过 INSERT，资格计数不变', async () => {
  const { db } = testDb();
  const { id: tenantId } = await newTenant(db);
  const { id: userId } = await newUser(db);
  await member(db, tenantId, userId);
  const before = await stateOf(db, userId);
  expect(before?.usable).toBe(1);
  const inserted = await withTenant(db, tenantId, (tx) =>
    tx.execute(sql`INSERT INTO tenant_memberships (tenant_id,user_id)
    VALUES (${tenantId}, ${userId}) ON CONFLICT (tenant_id,user_id) DO NOTHING RETURNING id`),
  );
  expect(rowsOf(inserted)).toEqual([]);
  expect(await stateOf(db, userId)).toEqual(before);
});
