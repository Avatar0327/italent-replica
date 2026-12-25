import {
  type Db,
  type PlatformCommandContext,
  getUser,
  pgErrorCode,
  revokePlatformOperator,
  grantPlatformOperator,
  setTenantStatus,
  setUserStatus,
  sql,
  withPlatform,
  runPlatformCommand,
} from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import * as platform from '../../apps/api/src/modules/platform/context.js';
import { provisionTenant } from '../../apps/api/src/modules/platform/provisioning.js';
import { makeOperator, newUser, rowsOf, stateOf } from './support/auth-s1a.js';
import { hashOf, HOUR, plantSession } from './support/auth-session.js';
import { settledOrBlocked } from './support/pg-interleave.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const denied = { status: 401, code: 'UNAUTHENTICATED' };
const forbidden = { status: 403, code: 'FORBIDDEN', details: { reason: 'PLATFORM_OPERATOR_REQUIRED' } };

async function operator(db: Db) {
  const { id: userId } = await newUser(db);
  await makeOperator(db, userId);
  const { id: sessionId, token } = await plantSession(db, userId, { createdAt: Date.now() });
  const session = { userId, sessionId, epoch: '0', lockNow: () => null };
  const meta = {
    commandId: cmd().commandId,
    actorUserId: userId,
    recheck: (ctx: PlatformCommandContext, targets?: string[]) =>
      platform.checkPlatformSession(ctx.tx, session, targets).catch((error: unknown) => {
        // 并发败者回查可能改报 401/403，保留首次复核的数据库错误作反向对照。
        expect.soft(pgErrorCode(error)).not.toBe('40P01');
        throw error;
      }),
  };
  const change = { userId, expectedRevision: 1 };
  const invalidate = {
    logout: () => withPlatform(db, (tx) => tx.execute(sql`SELECT auth_logout(decode(${hashOf(token)},'hex'),NULL)`)),
    disable: () => setUserStatus(db, { ...change, status: 'disabled' }, cmd()),
    revoke: () => revokePlatformOperator(db, change, cmd()),
  };
  return { session, meta, change, invalidate };
}

async function fixture(db: Db) {
  const actor = await operator(db);
  const { meta } = actor;
  const key = meta.commandId;
  const run = (after?: () => Promise<void>, input = key) =>
    runPlatformCommand(db, meta, 'system_setting.upsert', input, async (ctx) => {
      await ctx.tx.execute(sql`INSERT INTO system_settings(key,value,description) VALUES(${key},'true','测试')`);
      await ctx.auditPlatform({
        action: 'system_setting.upsert',
        objectType: 'system_setting',
        objectId: key,
        before: null,
        after: true,
      });
      await after?.();
      return { value: key };
    });
  const counts = async () =>
    rowsOf(
      await db.execute(sql`SELECT
    (SELECT count(*)::int FROM platform_command_ledger WHERE command_id=${key}) AS ledger,
    (SELECT count(*)::int FROM platform_audit_events WHERE command_id=${key}) AS audit,
    (SELECT count(*)::int FROM system_settings WHERE key=${key}) AS business,
    (SELECT count(*)::int FROM platform_command_failures WHERE command_id=${key}) AS failures`),
    )[0];
  return { ...actor, run, counts, key };
}
const rolledBack = { ledger: 0, audit: 0, business: 0, failures: 1 };

it('B3 同键重放和异内容冲突均优先复核，失效会话也不能首次执行', async () => {
  const { db } = database();
  const f = await fixture(db);
  expect(await f.run()).toEqual({ value: f.key });
  expect(await f.run()).toEqual({ value: f.key });
  await expect(f.run(undefined, 'other')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  await f.invalidate.logout();
  await expect(f.run()).rejects.toMatchObject(denied);
  await expect(f.run(undefined, 'other')).rejects.toMatchObject(denied);
  let executed = false;
  const result = runPlatformCommand(db, { ...f.meta, commandId: cmd().commandId }, 'probe', {}, async () => {
    executed = true;
  });
  await expect(result).rejects.toMatchObject(denied);
  expect(executed).toBe(false);
});

it('B10 系统、脚本、种子无会话可执行及重放，指纹不含会话', async () => {
  const { db } = database();
  const f = await fixture(db);
  await f.run();
  const meta = { actorUserId: f.meta.actorUserId, commandId: f.key };
  const replay = await runPlatformCommand(db, meta, 'system_setting.upsert', f.key, async () => {
    throw new Error('重复');
  });
  expect(replay).toEqual({ value: f.key });
  const { id: userId } = await newUser(db);
  const system = cmd();
  const register = () => grantPlatformOperator(db, { userId, expectedRevision: 0 }, system);
  expect(await register()).toEqual(await register());
  expect((await setUserStatus(db, { userId, expectedRevision: 1, status: 'disabled' }, cmd())).status).toBe('disabled');
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

type Actor = Awaited<ReturnType<typeof operator>>;
type Operation = (meta: Actor['meta']) => Promise<unknown>;

// 第一笔在执行结束、末次复核之前暂停。去掉提前合锁时双方各持对方的目标锁，放行即互等。
async function compete(db: Db, actor: Actor, first: Operation, second: () => Promise<unknown>) {
  const arrived = gate();
  const resume = gate();
  const observe = (p: Promise<unknown>) =>
    p.then(
      () => 'ok',
      (e: unknown) => pgErrorCode(e) ?? (e as { code?: string }).code,
    );
  const one = observe(
    first({
      ...actor.meta,
      recheck: async (ctx, targets) => {
        if (targets?.length === 0) {
          arrived.release();
          await resume.wait;
        }
        await actor.meta.recheck(ctx, targets);
      },
    }),
  );
  const reached = await Promise.race([arrived.wait.then(() => true), one.then(() => false)]);
  const two = observe(second());
  let order;
  try {
    order = await settledOrBlocked(db, two, 1);
  } finally {
    resume.release();
  }
  const outcomes = await Promise.all([one, two]);
  expect(outcomes).not.toContain('40P01');
  expect({ reached, order }).toEqual({ reached: true, order: 'blocked' });
  return outcomes;
}

describe.skipIf(testDbMode() !== 'pg')('平台命令双连接', () => {
  for (const [op, error] of [
    ['logout', denied],
    ['disable', denied],
    ['revoke', forbidden],
  ] as const) {
    it('B1 执行后 ' + op + ' 先提交，业务与双账回滚', async () => {
      const { db } = database();
      const f = await fixture(db);
      const check = f.meta.recheck;
      let invalidated = false;
      f.meta.recheck = async (ctx, targets) => {
        if (targets?.length === 0 && !invalidated) {
          await f.invalidate[op]();
          invalidated = true;
        }
        await check(ctx, targets);
      };
      await expect(f.run()).rejects.toMatchObject(error);
      expect(invalidated).toBe(true);
      expect(await f.counts()).toEqual(rolledBack);
    });
    it('B2 持锁后 ' + op + ' 等到命令提交', async () => {
      const { db } = database();
      const f = await fixture(db);
      const check = f.meta.recheck;
      let other: Promise<unknown> | undefined;
      f.meta.recheck = async (ctx, targets) => {
        await check(ctx, targets);
        if (targets?.length === 0 && !other) {
          other = f.invalidate[op]();
          expect(await settledOrBlocked(db, other, 1)).toBe('blocked');
        }
      };
      await f.run();
      expect(other).toBeDefined();
      await other;
      expect(await f.counts()).toEqual({ business: 1, audit: 1, ledger: 1, failures: 0 });
      await expect(f.run()).rejects.toMatchObject(error);
    });
  }

  it.each([false, true])('B3 并发败者失败回查不披露，异内容 %s', async (different) => {
    const { db } = database();
    const f = await fixture(db);
    const result = runPlatformCommand(db, f.meta, 'system_setting.upsert', different ? 'other' : f.key, async () => {
      await f.run();
      await f.invalidate.logout();
      throw new Error('并发败者');
    });
    await expect(result).rejects.toMatchObject(denied);
    expect(await f.counts()).toEqual({ business: 1, audit: 1, ledger: 1, failures: 1 });
  });

  it.each(['绝对', '空闲'])('B4 等待 state 时跨过%s期限，按锁后时间回滚', async (kind) => {
    const { db } = database();
    const f = await fixture(db);
    const deadline = Date.now() + 1500;
    const last = kind === '绝对' ? Date.now() : deadline - 2 * HOUR;
    await db.execute(sql`UPDATE auth_sessions SET created_at=${new Date(last - 1000).toISOString()},
      last_seen_at=${new Date(last).toISOString()},
      absolute_expires_at=${new Date(kind === '绝对' ? deadline : deadline + HOUR).toISOString()}
      WHERE id=${f.session.sessionId}`);
    let result!: Promise<unknown>;
    let order;
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM auth_account_state WHERE user_id=${f.session.userId} FOR UPDATE`);
      result = f.run();
      order = await settledOrBlocked(db, result, 1);
      expect(Date.now()).toBeLessThan(deadline);
      await tx.execute(sql`SELECT pg_sleep(greatest(0,${deadline / 1000}-extract(epoch from clock_timestamp())))`);
    });
    await expect(result).rejects.toMatchObject(denied);
    expect(order).toBe('blocked');
    expect(await f.counts()).toEqual(rolledBack);
  });

  it.each(['停用', '撤销'])('B5 B12 运营互相%s，后取得锁的一方按新身份被拒', async (kind) => {
    const { db } = database();
    const a = await operator(db);
    const b = await operator(db);
    const act = (target: Actor, meta: Actor['meta']) =>
      kind === '停用'
        ? setUserStatus(db, { ...target.change, status: 'disabled' }, meta)
        : revokePlatformOperator(db, target.change, meta);
    expect(
      await compete(
        db,
        a,
        (meta) => act(b, meta),
        () => act(a, b.meta),
      ),
    ).toEqual(['ok', kind === '停用' ? 'UNAUTHENTICATED' : 'FORBIDDEN']);
  });

  it('B6 同人锁合并，自己停用失败回滚；同目标并发只成功一次', async () => {
    const { db } = database();
    const a = await operator(db);
    const b = await operator(db);
    const target = await operator(db);
    await expect(setUserStatus(db, { ...a.change, status: 'disabled' }, a.meta)).rejects.toMatchObject(denied);
    expect((await getUser(db, a.change.userId))?.status).toBe('active');
    await expect(revokePlatformOperator(db, a.change, a.meta)).rejects.toMatchObject(forbidden);
    const disable = (meta: Actor['meta']) => setUserStatus(db, { ...target.change, status: 'disabled' }, meta);
    expect(await compete(db, a, disable, () => disable(b.meta))).toEqual(['ok', 'REVISION_CONFLICT']);
  });

  it('B8 独立操作者排在两位管理员之前，开通从 users 第一步就一起排序', async () => {
    const { db } = database();
    const actors = [await operator(db), await operator(db), await operator(db)];
    actors.sort((a, b) => a.session.userId.localeCompare(b.session.userId));
    const actor = actors[0]!;
    const first = actors[1]!.session.userId;
    const second = actors[2]!.session.userId;
    const input = {
      code: uniqueSuffix(),
      name: '三人开通',
      firstAdminUserId: second,
      exceptionAdminUserId: first,
    };
    let pending!: ReturnType<typeof provisionTenant>;
    const free = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM users WHERE id=${actor.session.userId} FOR NO KEY UPDATE`);
      pending = provisionTenant(db, input, actor.meta, new Date());
      expect(await settledOrBlocked(db, pending, 1)).toBe('blocked');
      return rowsOf(
        await tx.execute(sql`SELECT id FROM users
        WHERE id IN (${first},${second}) FOR NO KEY UPDATE SKIP LOCKED`),
      );
    });
    const { tenant } = await pending;
    expect(free).toHaveLength(2);
    const change = { tenantId: tenant.id, status: 'suspended' as const, expectedRevision: tenant.revision };
    const meta = { ...actor.meta, commandId: cmd().commandId };
    expect((await setTenantStatus(db, change, meta)).status).toBe('suspended');
    for (const id of [first, second]) expect((await stateOf(db, id))?.usable).toBe(0);
  });

  it.each([true, false])('B8 B6 两位管理员之一是操作者，开通先行 %s', async (provisionFirst) => {
    const { db } = database();
    const a = await operator(db);
    const b = await operator(db);
    const target = await newUser(db);
    const input = {
      code: uniqueSuffix(),
      name: '测试开通',
      firstAdminUserId: a.change.userId,
      exceptionAdminUserId: target.id,
    };
    const provision = (meta: Actor['meta']) => provisionTenant(db, input, meta, new Date());
    const disable = (meta: Actor['meta']) =>
      setUserStatus(db, { userId: target.id, expectedRevision: 1, status: 'disabled' }, meta);
    const outcomes = provisionFirst
      ? await compete(db, a, provision, () => disable(b.meta))
      : await compete(db, b, disable, () => provision(a.meta));
    expect(outcomes).toEqual(['ok', provisionFirst ? 'REVISION_CONFLICT' : 'VALIDATION_FAILED']);
    expect((await getUser(db, target.id))?.status).toBe(provisionFirst ? 'active' : 'disabled');
    expect(rowsOf(await db.execute(sql`SELECT id FROM tenants WHERE code=${input.code}`))).toHaveLength(
      provisionFirst ? 1 : 0,
    );
  });
});
