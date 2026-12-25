import { bootstrapTenantAdmin } from '@italent/api';
import { getUser, setUserStatus, sql, withTenant, type PlatformCommandContext } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import * as platform from '../../apps/api/src/modules/platform/context.js';
import { SUCCESSION_PRODUCERS } from '../../apps/api/src/modules/succession/calc-jobs.js';
import { versionAutoVariableReferences } from '../../apps/api/src/modules/approval/source-usages.js';
import { approvalWorld, TRANSFER_NODES, transferScene, type InstanceView } from './AC-APV-support.js';
import { makeOperator, member, newTenant, newUser, rowsOf } from './support/auth-s1a.js';
import { plantSession, SAME_ORIGIN, sessionApp } from './support/auth-session.js';
import { pendingOf } from './support/f048.js';
import { settledOrBlocked, waitForBlocked } from './support/pg-interleave.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
type Api = Awaited<ReturnType<typeof sessionApp>>;
function post(api: Api, token: string, path: string, body: unknown, tenant = '', revision = 1, key = cmd().commandId) {
  return Promise.resolve(
    api.app.request(path, {
      method: 'POST',
      headers: {
        ...SAME_ORIGIN,
        'content-type': 'application/json',
        cookie: api.name + '=' + token,
        'idempotency-key': key,
        'if-match': '"' + revision + '"',
        ...(tenant ? { 'x-tenant-id': tenant } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

describe.skipIf(testDbMode() !== 'pg')('平台会话与租户会话入口', () => {
  it('B9 第二租户生产期间登出，首项保留，新会话同键只补第二项', async () => {
    const { db } = database();
    const api = await sessionApp(db);
    const actor = await newUser(db);
    await makeOperator(db, actor.id);
    const login = () => plantSession(db, actor.id);
    const { token } = await login();
    const ids = [(await newTenant(db)).id, (await newTenant(db)).id].sort();
    const key = cmd().commandId;
    const dispatch = (value: string) =>
      post(api, value, '/api/platform/succession/jobs/run', { kind: 'exit_sweep' }, '', 0, key);
    const producer = SUCCESSION_PRODUCERS.find((p) => p.kind === 'exit_sweep')!;
    const visited: string[] = [];
    const spy = vi.spyOn(producer, 'runTenant').mockImplementation(async (_tx, t) => {
      visited.push(t.id);
      if (visited.length === 2) expect((await api.logout(token)).status).toBe(204);
    });
    const ledger = (id: string) =>
      withTenant(
        db,
        id,
        async (tx) =>
          rowsOf(await tx.execute(sql`SELECT command_id FROM command_ledger WHERE command_id=${key}`)).length,
      );
    try {
      const first = await dispatch(token);
      expect(first.status, await first.clone().text()).toBe(401);
      expect(visited).toEqual(ids);
      expect(await Promise.all(ids.map(ledger))).toEqual([1, 0]);
      const next = await dispatch((await login()).token);
      expect(next.status, await next.clone().text()).toBe(200);
      expect(visited).toEqual([...ids, ids[1]]);
      expect(await Promise.all(ids.map(ledger))).toEqual([1, 1]);
    } finally {
      spy.mockRestore();
    }
  });

  it('B1 平台路由携带会话，建号等待唯一键时登出不能提交', async () => {
    const { db } = database();
    const api = await sessionApp(db);
    const actor = await newUser(db);
    await makeOperator(db, actor.id);
    const { token } = await plantSession(db, actor.id);
    const email = uniqueSuffix() + '@example.com';
    let result!: Promise<Response>;
    await db.transaction(async (tx) => {
      await tx.execute(sql`INSERT INTO users(email,display_name) VALUES(${email},'占位')`);
      result = post(api, token, '/api/platform/users', { email, displayName: '测试' });
      await waitForBlocked(db, 1);
      expect((await api.logout(token)).status).toBe(204);
      await tx.execute(sql`UPDATE users SET email=NULL WHERE email=${email}`);
    });
    expect((await result).status).toBe(401);
    expect(rowsOf(await db.execute(sql`SELECT id FROM users WHERE email=${email}`))).toEqual([]);
  });

  it.each(['status', 'remove'])('B7 非运营的租户管理员 %s，等管理锁时登出回滚，新会话能完成', async (action) => {
    const { db } = database();
    const api = await sessionApp(db);
    const tenant = await newTenant(db);
    const actor = await newUser(db);
    const target = await newUser(db);
    await member(db, tenant.id, actor.id);
    await bootstrapTenantAdmin(db, { tenantId: tenant.id, userId: actor.id }, cmd());
    const m = await member(db, tenant.id, target.id);
    const { token } = await plantSession(db, actor.id);
    const path = '/api/tenant/permission/users/' + target.id + '/';
    const run = (value: string) =>
      post(api, value, path + action, action === 'status' ? { status: 'disabled' } : {}, tenant.id, m.revision);
    let request!: Promise<Response>;
    await withTenant(db, tenant.id, async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(
        'permission.admin.revoke:' || current_tenant_id()::text,0))`);
      request = run(token);
      await waitForBlocked(db, 1);
      expect((await api.logout(token)).status).toBe(204);
    });
    expect((await request).status).toBe(401);
    const read = () =>
      withTenant(
        db,
        tenant.id,
        async (tx) =>
          rowsOf(await tx.execute(sql`SELECT status,revision FROM tenant_memberships WHERE user_id=${target.id}`))[0],
      );
    expect(await read()).toEqual({ status: 'active', revision: m.revision });
    const fresh = await plantSession(db, actor.id);
    const ok = await run(fresh.token);
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(await read()).toEqual({ status: 'revoked', revision: m.revision + 1 });
    const enabled = await post(api, fresh.token, path + 'status', { status: 'active' }, tenant.id, m.revision + 1);
    expect(enabled.status).toBe(200);
    expect(await read()).toEqual({ status: 'active', revision: m.revision + 2 });
  });

  it('B7 操作者排在目标之前，等待目标 state 时尚未锁会话', async () => {
    const { db } = database();
    const api = await sessionApp(db);
    const tenant = await newTenant(db);
    const ids = [(await newUser(db)).id, (await newUser(db)).id].sort();
    const actor = ids[0]!;
    const target = ids[1]!;
    await member(db, tenant.id, actor);
    await bootstrapTenantAdmin(db, { tenantId: tenant.id, userId: actor }, cmd());
    await member(db, tenant.id, target);
    const login = await plantSession(db, actor);
    let pending!: Promise<Response>;
    const session = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT user_id FROM auth_account_state WHERE user_id=${target} FOR UPDATE`);
      pending = post(api, login.token, '/api/tenant/permission/users/' + target + '/remove', {}, tenant.id);
      expect(await settledOrBlocked(db, pending, 1)).toBe('blocked');
      return rowsOf(await tx.execute(sql`SELECT id FROM auth_sessions WHERE id=${login.id} FOR UPDATE SKIP LOCKED`));
    });
    expect((await pending).status).toBe(200);
    expect(session).toHaveLength(1);
  });

  for (const self of [true, false]) {
    it.each([true, false])(
      'B8a ' + (self ? '本人' : '运营以成员身份') + '办理同一会签，停用先行 %s',
      async (disableFirst) => {
        const { db } = database();
        const w = await approvalWorld(db, 'b8a-' + uniqueSuffix());
        const s = await transferScene(w);
        await w.setOrgRoles(s.to, { hrbp: null });
        const actor = s.inHead.userId;
        const target = w.exceptionAdmin;
        const tenant = w.tenant.id;
        await makeOperator(db, actor);
        const admin = await w.member('接管管理员');
        await bootstrapTenantAdmin(db, { tenantId: tenant, userId: admin }, cmd());
        const process = await w.publishedProcess({
          nodes: [
            TRANSFER_NODES[0]!,
            {
              key: 'joint',
              kind: 'countersign',
              name: '联合会签',
              approvers: [
                { type: 'department', value: 'record_department_head' },
                { type: 'department', value: 'record_department_hrbp' },
              ],
              transitionRule: { type: 'all' },
            },
          ],
        });
        const start = await w.submit(await w.application(s.subject.employeeId, { departmentId: s.to }));
        const view = await w.json<InstanceView>(
          await w.taskAction(s.outHead.userId, pendingOf(start)[0]!.id, 'approve', start.revision),
        );
        expect(
          pendingOf(view)
            .map((t) => t.assigneeUserId)
            .sort(),
        ).toEqual([target, actor].sort());
        await withTenant(db, tenant, async (tx) => {
          const [row] = rowsOf<{ version_id: string }>(
            await tx.execute(sql`SELECT version_id FROM approval_instances WHERE id=${view.id}`),
          );
          expect(await versionAutoVariableReferences(tx, tenant, [row!.version_id])).toEqual([]);
        });
        await w.json(
          await w.request(w.hr.id, 'POST', '/api/tenant/approval/processes/' + process.id + '/discard', {
            ifMatch: process.revision,
          }),
        );
        const api = await sessionApp(db, { clock: { now: w.clock().getTime() } });
        const login = (id: string) => plantSession(db, id, { createdAt: api.clock.now });
        const op = await login(actor);
        const session = { userId: actor, sessionId: op.id, epoch: '0', lockNow: () => w.clock().toISOString() };
        const meta = {
          ...cmd(actor),
          recheck: (ctx: PlatformCommandContext, targets?: string[]) =>
            platform.checkPlatformSession(ctx.tx, session, targets),
        };
        const user = (await getUser(db, target))!;
        const disable = () =>
          setUserStatus(db, { userId: target, expectedRevision: user.revision, status: 'disabled' }, meta);
        const who = self ? target : actor;
        const token = self ? (await login(target)).token : op.token;
        const task = pendingOf(view).find((t) => t.assigneeUserId === who)!;
        const approve = () =>
          post(api, token, '/api/tenant/approval/tasks/' + task.id + '/approve', {}, tenant, view.revision);
        let disabled!: ReturnType<typeof disable>;
        let handled!: Promise<Response>;
        await withTenant(db, tenant, async (tx) => {
          await tx.execute(sql`SELECT id FROM employment_employees WHERE id=${s.subject.employeeId} FOR NO KEY UPDATE`);
          const first = disableFirst ? (disabled = disable()) : (handled = approve());
          expect(await settledOrBlocked(db, first, 1)).toBe('blocked');
          const second = disableFirst ? (handled = approve()) : (disabled = disable());
          const order = await settledOrBlocked(db, second, 2);
          if (!self || !disableFirst) expect(order).toBe('blocked');
        });
        const [saved, response] = await Promise.all([disabled, handled]);
        expect(saved.status).toBe('disabled');
        expect(response.status, await response.clone().text()).toBe(disableFirst ? 409 : 200);
        const after = await w.detail(view.id);
        expect(after.tasks.find((t) => t.id === task.id)?.status).toBe(
          disableFirst ? (self ? 'transferred' : 'pending') : 'approved',
        );
        expect(
          pendingOf(after)
            .map((t) => t.assigneeUserId)
            .sort(),
        ).toEqual(disableFirst ? [admin, actor].sort() : [self ? actor : admin]);
      },
    );
  }
});
