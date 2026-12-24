import {
  type Db,
  setTenantStatus,
  setUserStatus,
  sql,
  upsertSystemSetting,
  withPlatform,
  withTenant,
} from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { commandHash, replayAfterFailure, runCommand } from '../../apps/api/src/commands.js';
import { readOwnCommandResult } from '../../apps/api/src/modules/command-result/service.js';
import { readEmploymentTypeDeleteResult } from '../../apps/api/src/modules/employment/employment-type-delete-result.js';
import { overrideSetting } from '../../apps/api/src/modules/tenant-settings/service.js';
import { hashOf, plantSession, sessionApp, waitUntilBlocked } from './support/auth-session.js';
import { member, newTenant, newUser, rowsOf, unmember } from './support/auth-s1a.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const denied = { status: 401, code: 'UNAUTHENTICATED' };

async function fixture(db: Db) {
  const { id: tenantId, timezone, revision } = await newTenant(db);
  const user = await newUser(db);
  const userId = user.id;
  const membership = await member(db, tenantId, userId);
  const { id: sessionId, token } = await plantSession(db, userId, { createdAt: Date.now() });
  const id = cmd().commandId;
  const ctx = {
    tenantId,
    userId,
    timezone,
    commandId: id,
    expectedRevision: 0,
    now: new Date(),
    session: { sessionId, userId, epoch: '0', lockNow: () => null },
  };
  const key = 's1c3a.' + uniqueSuffix();
  await upsertSystemSetting(
    db,
    { key, description: '边界', expectedVersion: 0, value: true, overridable: true },
    cmd(),
  );
  const command = {
    id,
    fingerprint: key,
    execute: async (tx: Parameters<typeof overrideSetting>[0]) => ({
      status: 200 as const,
      body: await overrideSetting(tx, { ...ctx, key }, false),
    }),
  };
  const invalidate = {
    logout: () => withPlatform(db, (tx) => tx.execute(sql`SELECT auth_logout(decode(${hashOf(token)},'hex'),NULL)`)),
    disable: () => setUserStatus(db, { userId, status: 'disabled', expectedRevision: user.revision }, cmd()),
    revoke: () => unmember(db, tenantId, userId, membership.revision),
    suspend: () => setTenantStatus(db, { tenantId, status: 'suspended', expectedRevision: revision }, cmd()),
  };
  const counts = () =>
    withTenant(
      db,
      tenantId,
      async (tx) =>
        rowsOf(
          await tx.execute(sql`SELECT
    (SELECT count(*)::int FROM command_ledger WHERE command_id=${id}) AS ledger,
    (SELECT count(*)::int FROM tenant_setting_overrides WHERE key=${key}) AS business,
    (SELECT count(*)::int FROM audit_events WHERE command_id=${id}) AS audit`),
        )[0],
    );
  return { ctx, command, counts, invalidate, token };
}

it('A3 会话失效优先于 guard、同键重放、并发败者回查、作废回执与两处直接披露', async () => {
  const { db } = database();
  const { ctx, command, invalidate } = await fixture(db);
  await runCommand(db, ctx, command);
  const { id, fingerprint } = command;
  const guard = { before: vi.fn(async () => {}) };
  const key = { ctx, commandId: id, requestHash: commandHash(ctx.userId, fingerprint) };
  await invalidate.logout();
  await expect(runCommand(db, ctx, { ...command, guard })).rejects.toMatchObject(denied);
  await expect(replayAfterFailure(db, ctx.tenantId, key, new Error('败者'), guard)).rejects.toMatchObject(denied);
  expect(guard.before).not.toHaveBeenCalled();
  await expect(withTenant(db, ctx.tenantId, (tx) => readOwnCommandResult(tx, ctx, id))).rejects.toMatchObject(denied);
  await expect(
    withTenant(db, ctx.tenantId, (tx) => readEmploymentTypeDeleteResult(tx, ctx, ctx.userId, id, 1)),
  ).rejects.toMatchObject(denied);
  const voidId = cmd().commandId;
  await withTenant(db, ctx.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO command_ledger
    (tenant_id,command_id,request_hash,response_status,response_body,actor_user_id)
    VALUES(${ctx.tenantId},${voidId},${key.requestHash},409,
      '{"code":"COMMAND_VOIDED","rollbackHttpStatus":500}',${ctx.userId})`),
  );
  await expect(runCommand(db, ctx, { ...command, id: voidId })).rejects.toMatchObject(denied);
});

describe.skipIf(testDbMode() !== 'pg')('提交边界（真 PG，PGlite 跳过）', () => {
  for (const [op, error] of [
    ['logout', denied],
    ['disable', denied],
    ['revoke', { status: 403, code: 'TENANT_NOT_MEMBER' }],
    ['suspend', { status: 403, code: 'TENANT_UNAVAILABLE' }],
  ] as const) {
    it('A1 业务完成后 ' + op + ' 先提交，整笔回滚', async () => {
      const { db } = database();
      const { ctx, command, invalidate, counts } = await fixture(db);
      let revoked = false;
      const attempt = runCommand(db, ctx, {
        ...command,
        execute: async (tx) => {
          const value = await command.execute(tx);
          await invalidate[op]();
          revoked = true;
          return value;
        },
      });
      await expect(attempt).rejects.toMatchObject(error);
      expect(revoked).toBe(true);
      expect(await counts()).toEqual({ ledger: 0, business: 0, audit: 0 });
    });
    it('A2 先持有复核锁，' + op + ' 等待到提交', async () => {
      const { db } = database();
      const { ctx, command, invalidate, counts } = await fixture(db);
      let other: Promise<unknown> | undefined;
      const wrapped: Db = Object.create(db);
      wrapped.transaction = (fn, config) =>
        db.transaction(async (tx) => {
          const result = await fn(tx);
          other = invalidate[op]();
          expect(await waitUntilBlocked(db, 1, 3000)).toBe(true);
          return result;
        }, config);
      await expect(runCommand(wrapped, ctx, command)).resolves.toMatchObject({ status: 200 });
      await other;
      expect(await counts()).toEqual({ ledger: 1, business: 1, audit: 1 });
      await expect(runCommand(db, ctx, command)).rejects.toMatchObject(error);
    });
  }

  it.each(['绝对过期', '空闲两小时'])('A4 等锁中到达%s，锁后判时', async (kind) => {
    const { db } = database();
    const { ctx, command, counts } = await fixture(db);
    const absolute = kind === '绝对过期';
    const deadline = Date.now() + 1500;
    const last = absolute ? Date.now() : deadline - 7200000;
    await db.execute(sql`UPDATE auth_sessions SET created_at=${new Date(last - 1000).toISOString()},
      last_seen_at=${new Date(last).toISOString()},
      absolute_expires_at=${new Date(absolute ? deadline : deadline + 60000).toISOString()}
      WHERE id=${ctx.session.sessionId}`);
    let attempt!: Promise<unknown>;
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT user_id FROM auth_account_state WHERE user_id=${ctx.userId} FOR UPDATE`);
      attempt = expect(runCommand(db, ctx, command)).rejects.toMatchObject(denied);
      expect(await waitUntilBlocked(db, 1, 1000)).toBe(true);
      expect(Date.now()).toBeLessThan(deadline);
      await tx.execute(sql`SELECT pg_sleep(greatest(0,${deadline / 1000} - extract(epoch FROM clock_timestamp())))`);
    });
    await attempt;
    expect(await counts()).toEqual({ ledger: 0, business: 0, audit: 0 });
  });

  it('A7 同一会话并发写和普通读，执行中仍可刷新活动', async () => {
    const { db } = database();
    const { ctx, command, token } = await fixture(db);
    const api = await sessionApp(db, { wallClock: true });
    const writes = [0, 1, 2].map((i) =>
      runCommand(db, ctx, {
        ...command,
        id: cmd().commandId,
        execute: async () => {
          expect((await api.probe(token, ctx.tenantId)).status).toBe(200);
          return { status: 200, body: { i } };
        },
      }),
    );
    expect((await Promise.all(writes)).map((r) => r.body)).toEqual([{ i: 0 }, { i: 1 }, { i: 2 }]);
  });
});

it('A8 无会话的非成员系统任务保留执行、回执和指纹', async () => {
  const { db } = database();
  const { id: tenantId, timezone } = await newTenant(db);
  const { id: userId } = await newUser(db);
  const ctx = { tenantId, userId, timezone };
  const id = cmd().commandId;
  const fingerprint = { task: 'batch' };
  const value = { status: 200 as const, body: { processed: 1 } };
  const execute = vi.fn(async () => value);
  const command = { id, fingerprint, execute };
  expect(await runCommand(db, ctx, command)).toEqual(value);
  expect(await runCommand(db, ctx, command)).toEqual(value);
  expect(execute).toHaveBeenCalledTimes(1);
  const rows = await withTenant(db, tenantId, (tx) =>
    tx.execute(sql`SELECT request_hash FROM command_ledger WHERE command_id=${id}`),
  );
  expect(rowsOf(rows)).toEqual([{ request_hash: commandHash(userId, fingerprint) }]);
});

it('A8 真实身份随请求复核，切换会话可同键重放，台账与审计不含内部引用', async () => {
  const { db } = database();
  const { ctx, command, token } = await fixture(db);
  const second = await plantSession(db, ctx.userId, { createdAt: Date.now() });
  const { app, name } = await sessionApp(db, { wallClock: true });
  const key = command.fingerprint;
  const put = (secret: string, id: string) =>
    app.request('/api/tenant/settings/' + key, {
      method: 'PUT',
      headers: {
        origin: 'http://localhost',
        'sec-fetch-site': 'same-origin',
        cookie: name + '=' + secret,
        'x-tenant-id': ctx.tenantId,
        'content-type': 'application/json',
        'if-match': '"0"',
        'idempotency-key': id,
      },
      body: JSON.stringify({ value: false }),
    });
  const first = await put(token, command.id);
  expect(first.status).toBe(200);
  const other = await put(second.token, command.id);
  expect(other.status).toBe(200);
  expect(await other.json()).toStrictEqual(await first.json());
  const failed = await put(second.token, cmd().commandId);
  expect(failed.status).toBe(409);
  const stored = await withTenant(db, ctx.tenantId, async (tx) =>
    rowsOf<{ hash: string; payload: unknown }>(
      await tx.execute(sql`SELECT request_hash AS hash, jsonb_build_array(to_jsonb(l),
      (SELECT jsonb_agg(a) FROM audit_events a),(SELECT jsonb_agg(f) FROM audit_command_failures f),
      (SELECT jsonb_agg(b) FROM tenant_setting_overrides b)) AS payload FROM command_ledger l
      WHERE command_id=${command.id}`),
    ),
  );
  expect(stored[0]?.hash).toBe(commandHash(ctx.userId, { op: 'override', key, expectedRevision: 0, value: false }));
  for (const value of [ctx.session.sessionId, second.id, token, second.token, 'sessionId', 'lockNow']) {
    expect(JSON.stringify(stored).includes(value)).toBe(false);
  }
});
