import './support/exit-gate-enforced.js';
import { type Db, sql, withPlatform, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as commands from '../../apps/api/src/commands.js';
import * as sessions from '../../apps/api/src/modules/auth/session-resolver.js';
import { settledOrBlocked, withRelease } from './support/pg-interleave.js';
import { SYSTEM_USER_ID, auditActor } from '../../apps/api/src/system-actor.js';
import * as handovers from '../../apps/api/src/modules/employment/exit-handover-launch.js';
import * as integrations from '../../apps/api/src/modules/onboarding/integration-commands.js';
import * as preparations from '../../apps/api/src/modules/onboarding/preparation-work-access.js';
import { BASE, json, prepWorld } from './AC-EN-BE16-06-support.js';
import { FUTURE_LAST_WORK_DATE, handoverWorld, TODAY } from './AC-EXIT-handover-support.js';
import { member, newTenant, newUser, rowsOf } from './support/auth-s1a.js';
import { hashOf, plantSession, SAME_ORIGIN, sessionApp } from './support/auth-session.js';
import { base, now, world } from './support/integration-plans-world.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
afterEach(() => {
  vi.restoreAllMocks();
});

const logout = (db: Db, token: string, at = now) =>
  withPlatform(db, (tx) =>
    tx.execute(sql`SELECT auth_logout(decode(${hashOf(token)},'hex'),${at.toISOString()}::timestamptz)`),
  );

async function ledger(db: Db, code: string, system = false) {
  const { id: tenantId, timezone } = await newTenant(db);
  const userId = system ? SYSTEM_USER_ID : (await newUser(db)).id;
  if (!system) await member(db, tenantId, userId);
  const actor = { tenantId, userId, timezone };
  const id = cmd().commandId;
  const fingerprint = uniqueSuffix();
  const requestHash = commands.commandHash(userId, fingerprint);
  const voided = code === 'COMMAND_VOIDED';
  const body = voided ? { code, rollbackHttpStatus: 500 } : { saved: true };
  await withTenant(db, tenantId, (tx) =>
    tx.execute(sql`INSERT INTO command_ledger
    (tenant_id,command_id,request_hash,response_status,response_body,actor_user_id)
    VALUES(${tenantId},${id},${voided ? requestHash : commands.commandHash(userId, 'old')},
      ${voided ? 409 : 200},${JSON.stringify(body)}::jsonb,${auditActor(userId)})`),
  );
  const execute = vi.fn(async () => ({ status: 200 as const, body: {} }));
  return { actor, command: { id, fingerprint, execute }, requestHash };
}

for (const code of ['IDEMPOTENCY_CONFLICT', 'COMMAND_VOIDED']) {
  it('C4 无会话保留 ' + code, async () => {
    const { db } = database();
    const { actor, command } = await ledger(db, code, true);
    await expect(commands.runCommand(db, actor, command)).rejects.toMatchObject({ status: 409, code });
    expect(command.execute).not.toHaveBeenCalled();
  });

  describe.skipIf(testDbMode() !== 'pg')('C1/C2 ' + code, () => {
    for (const direct of [true, false]) {
      it.each([true, false])((direct ? '首次' : '失败回查') + '，登出先提交=%s', async (early) => {
        const { db } = database();
        const { actor, command, requestHash } = await ledger(db, code);
        const { id: sessionId, token } = await plantSession(db, actor.userId, { createdAt: now.getTime() });
        const ctx = {
          ...actor,
          session: { sessionId, userId: actor.userId, epoch: '0', lockNow: () => now.toISOString() },
        };
        const observed: Db = Object.create(db);
        // runCommand 捕获首次拒绝会再回查一次，单看最终 401 会漏掉首次出口。
        const errors: unknown[] = [];
        observed.transaction = (fn, config) =>
          db.transaction(fn, config).catch((error: unknown) => {
            errors.push(error);
            throw error;
          });
        const conflicted = vi.fn(async () => {
          if (early) await logout(db, token);
        });
        const guard = { before: async () => {}, conflicted };
        const result = direct
          ? commands.runCommand(observed, ctx, { ...command, guard })
          : commands.replayAfterFailure(
              observed,
              actor.tenantId,
              { ctx, commandId: command.id, requestHash },
              new Error('败者'),
              guard,
            );
        const expected = early ? { status: 401, code: 'UNAUTHENTICATED' } : { status: 409, code };
        await expect(result).rejects.toMatchObject(expected);
        if (!early) await logout(db, token);
        expect(conflicted).toHaveBeenCalled();
        expect(errors[0]).toMatchObject(expected);
        if (early) expect(JSON.stringify(errors)).not.toContain(code);
        expect(command.execute).not.toHaveBeenCalled();
      });
    }
  });
}

async function handover(db: Db) {
  const w = await handoverWorld(db, uniqueSuffix());
  await w.addSettingItems();
  await w.publishHandoverProcess();
  const person = await w.colleague('合成交接员工');
  await w.applicantAccount(person.id);
  const exit = await w.createdExit(person.id, FUTURE_LAST_WORK_DATE, 'direct', {
    exitTypeCode: 'voluntary',
    handoverEmployeeId: w.workOwner.employeeId,
  });
  return {
    tenant: w.tenantId,
    user: w.session.user.id,
    at: new Date(TODAY + 'T01:00:00Z'),
    path: '/api/tenant/employment/exits/handover/batch-submit',
    body: { items: [{ exitRequestId: exit.id, revision: exit.revision }] },
    item: { exitRequestId: exit.id, outcome: 'launched' },
    status: 200,
  };
}
async function preparation(db: Db) {
  const w = await prepWorld(db, uniqueSuffix());
  const actor = await w.member('合成办理人');
  await w.configure([{ kind: 'member', id: actor.id }]);
  const date = new Date(w.clock.now);
  date.setUTCDate(date.getUTCDate() + 3);
  await w.pending('合成待入职', date.toISOString().slice(0, 10));
  await w.poll();
  type Target = { id: string; revision: number; businessId: string; businessRevision: number };
  const { items } = await json<{ items: Target[] }>(await actor.request('GET', '/my/preparations'));
  const { id, revision, businessId, businessRevision } = items[0]!;
  return {
    tenant: w.tenant,
    user: actor.id,
    at: w.clock.now,
    path: BASE + '/my/preparations/complete-batch',
    body: { targets: [{ id, revision, businessId, businessRevision }], values: { remark: '合成办理结果' } },
    item: { id, status: 'completed' },
    status: 202,
  };
}
async function integration(db: Db) {
  const w = await world(() => ({ db }), uniqueSuffix());
  const { cycleId: id } = await w.hire('合成融入人员', w.orgA);
  const page = await w.json<{ items: { cycleId: string; revision: number }[] }>(await w.get('/views/not-started'));
  const revision = page.items.find((row) => row.cycleId === id)!.revision;
  return {
    ...w.as,
    at: now,
    path: base + '/plans/start-batch',
    body: { targets: [{ id, revision }] },
    item: { id, revision: expect.any(Number) },
    status: 200,
  };
}

describe.skipIf(testDbMode() !== 'pg')('C3/C4 总回执与独立投影', () => {
  for (const setup of [handover, preparation, integration]) {
    it.each(['投影前', '投影中', '无会话'])(setup.name + ' %s', async (when) => {
      const { db } = database();
      const { tenant, user, at, path, body, item, status } = await setup(db);
      const key = cmd().commandId;
      const clock = { now: at.getTime() };
      const { app, name } = await sessionApp(db, { clock });
      const dev = tenantApi(db, { clock: () => at });
      const send = async (token?: string) =>
        token === undefined
          ? dev.request('POST', path, { tenant, user, body, ifMatch: 0, idempotencyKey: key })
          : app.request(path, {
              method: 'POST',
              headers: {
                ...SAME_ORIGIN,
                cookie: name + '=' + token,
                'x-tenant-id': tenant,
                'content-type': 'application/json',
                'if-match': '"0"',
                'idempotency-key': key,
              },
              body: JSON.stringify(body),
            });
      const login = async () => (await plantSession(db, user, { createdAt: clock.now })).token;
      const token = when === '无会话' ? undefined : await login();
      const run = commands.runCommand;
      const childIds: string[] = [];
      let saved: unknown;
      let projected = false;
      vi.spyOn(commands, 'runCommand').mockImplementation(async (conn, ctx, command) => {
        const result = await run(conn, ctx, command);
        if (command.id === key) {
          saved = result.body;
          if (token && when === '投影前') await logout(db, token, at);
        } else if (command.id) childIds.push(command.id);
        return result;
      });
      // 等最后一项的业务可见性查询返回，再让另一连接登出。此时总回执已提交。
      const afterRead = async () => {
        if (!saved || projected) return;
        projected = true;
        if (token && when === '投影中') await logout(db, token, at);
      };
      const visible = preparations.isPreparationReceiptVisible;
      const submit = handovers.requireHandoverSubmit;
      const target = integrations.integrationCommandTarget;
      vi.spyOn(preparations, 'isPreparationReceiptVisible').mockImplementation(async (...args) => {
        const result = await visible(...args);
        await afterRead();
        return result;
      });
      vi.spyOn(handovers, 'requireHandoverSubmit').mockImplementation(async (...args) => {
        const result = await submit(...args);
        await afterRead();
        return result;
      });
      vi.spyOn(integrations, 'integrationCommandTarget').mockImplementation(async (...args) => {
        const result = await target(...args);
        await afterRead();
        return result;
      });
      const first = await send(token);
      expect(saved).toMatchObject({ items: [item] });
      expect(childIds).toHaveLength(2);
      const child = childIds[1]!;
      if (token) {
        expect(first.status).toBe(401);
        const error = await first.json();
        expect(error).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
        expect(JSON.stringify(error)).not.toContain('items');
        expect(projected).toBe(when === '投影中');
      } else {
        expect(await json(first, status)).toEqual(saved);
        expect(projected).toBe(true);
      }
      const snapshot = () =>
        withTenant(db, tenant, async (tx) =>
          rowsOf(
            await tx.execute(sql`
        SELECT command_id,response_body,created_at FROM command_ledger
        WHERE command_id IN (${key},${child}) ORDER BY command_id`),
          ),
        );
      const before = await snapshot();
      expect(before).toHaveLength(2);
      const replay = await send(token ? await login() : undefined);
      expect(await json(replay, status)).toEqual(saved);
      expect(childIds.filter((id) => id === child)).toHaveLength(1);
      expect(await snapshot()).toEqual(before);
      const unknown = await withTenant(db, tenant, (tx) =>
        tx.execute(sql`
        SELECT 1 FROM audit_command_failures WHERE command_id=${key} AND outcome='unknown'`),
      );
      expect(rowsOf(unknown)).toEqual([]);
    });
  }
});

describe.skipIf(testDbMode() !== 'pg')('DEC-1476 C1/C2 持锁披露与登出竞争', () => {
  it.each(['IDEMPOTENCY_CONFLICT', 'COMMAND_VOIDED'])('%s 抛出后、事务回滚前登出必须等锁', async (code) => {
    const { db } = database();
    const { actor, command, requestHash } = await ledger(db, code);
    const { id: sessionId, token } = await plantSession(db, actor.userId, { createdAt: now.getTime() });
    const ctx = {
      ...actor,
      session: { sessionId, userId: actor.userId, epoch: '0', lockNow: () => now.toISOString() },
    };
    const observed: Db = Object.create(db);
    let held!: () => void;
    let resume!: () => void;
    const rejected = new Promise<void>((resolve) => {
      held = resolve;
    });
    const release = new Promise<void>((resolve) => {
      resume = resolve;
    });
    // 在真实事务回调内截住出口抛出的 409，不依赖被测代码调用哪种复核函数。
    observed.transaction = (fn, config) =>
      db.transaction(async (tx) => {
        try {
          return await fn(tx);
        } catch (error) {
          expect(error).toMatchObject({ status: 409, code });
          held();
          await release;
          throw error;
        }
      }, config);
    await withRelease(resume, async ({ track }) => {
      const receipt = track(
        commands.replayAfterFailure(
          observed,
          actor.tenantId,
          { ctx, commandId: command.id, requestHash },
          new Error('败者'),
        ),
      );
      await Promise.race([rejected, receipt]);
      const other = track(logout(db, token));
      expect(await settledOrBlocked(db, other, 1)).toBe('blocked');
      resume();
      await expect(receipt).rejects.toMatchObject({ status: 409, code });
      await other;
    });
  });
});

describe.skipIf(testDbMode() !== 'pg')('DEC-1476 P2-3 总回执失败审计边界', () => {
  for (const setup of [handover, preparation, integration]) {
    it.each(['提交前', '首次投影', '重放投影', '投影断连'])(setup.name + ' %s', async (stage) => {
      const { db } = database();
      const { tenant, user, at, path, body, status } = await setup(db);
      const key = cmd().commandId;
      const clock = { now: at.getTime() };
      const { app, name } = await sessionApp(db, { clock });
      const { token } = await plantSession(db, user, { createdAt: clock.now });
      const send = () =>
        app.request(path, {
          method: 'POST',
          headers: {
            ...SAME_ORIGIN,
            cookie: name + '=' + token,
            'x-tenant-id': tenant,
            'content-type': 'application/json',
            'if-match': '"0"',
            'idempotency-key': key,
          },
          body: JSON.stringify(body),
        });
      if (stage === '重放投影') expect((await send()).status).toBe(status);
      const run = commands.runCommand;
      const project = vi.spyOn(commands, 'projectBatchReceipt');
      const check = sessions.recheckTenant;
      vi.spyOn(commands, 'runCommand').mockImplementation(async (conn, ctx, command) => {
        if (stage === '提交前' && command.id === key) await logout(db, token, at);
        return run(conn, ctx, command);
      });
      vi.spyOn(sessions, 'recheckTenant').mockImplementation(async (...args) => {
        await check(...args);
        if (!project.mock.calls.length) return;
        if (stage === '投影断连') throw Object.assign(new Error('模拟投影断连'), { code: 'ECONNRESET' });
        await logout(db, token, at);
      });
      const res = await send();
      const lost = stage === '投影断连';
      const before = stage === '提交前';
      expect(res.status).toBe(lost ? 503 : 401);
      expect(await res.json()).toMatchObject({
        error: lost ? { details: { reason: 'RESULT_UNKNOWN', commandId: key } } : { code: 'UNAUTHENTICATED' },
      });
      expect(project).toHaveBeenCalledTimes(before ? 0 : 1);
      const read = (query: ReturnType<typeof sql>) =>
        withTenant(db, tenant, async (tx) => rowsOf(await tx.execute(query)));
      const saved = await read(sql`SELECT response_status FROM command_ledger WHERE command_id=${key}`);
      expect(saved).toEqual(before ? [] : [{ response_status: status }]);
      const failures = await read(sql`SELECT outcome FROM audit_command_failures WHERE command_id=${key}`);
      if (before) expect(failures).toContainEqual({ outcome: 'business_failed' });
      else if (lost) expect(failures).toEqual([{ outcome: 'unknown' }]);
      else expect(failures).toEqual([]);
    });
  }
});
