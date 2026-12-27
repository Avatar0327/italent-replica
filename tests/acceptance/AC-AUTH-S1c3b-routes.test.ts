import { randomUUID } from 'node:crypto';
import { addDays, STANDARD_PROFILES, tenantLocalDate } from '@italent/domain';
import { runCommand } from '../../apps/api/src/commands.js';
import { AppError } from '../../apps/api/src/errors.js';
import * as jobs from '../../apps/api/src/modules/succession/calc-jobs.js';
import { enqueueCalcRun } from '../../apps/api/src/modules/succession/calc-enqueue.js';
import * as populations from '../../apps/api/src/modules/succession/config-store.js';
import { platformGuard } from '../../apps/api/src/modules/succession/platform-routes.js';
import { configWorld } from './AC-SC-config-support.js';
import { bootstrapTenantAdmin } from '@italent/api';
import { getUser, setUserStatus, sql, withTenant, type Db, type Tx, type PlatformCommandContext } from '@italent/db';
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
import { cmd, pinExitGate } from './support/tenant-api.js';
import { downstreamWorld } from './AC-EXIT-downstream-support.js';
import { dayAt } from './AC-EXIT-activation-support.js';
import { installProfile } from '../../apps/api/src/modules/permission/standard-profiles.js';
import { overrideSetting } from '../../apps/api/src/modules/tenant-settings/service.js';
import * as provisioning from '../../apps/api/src/modules/permission/user-provisioning.js';
import * as risk from '../../apps/api/src/modules/succession/risk-store.js';
import * as calc from '../../apps/api/src/modules/succession/calc-enqueue.js';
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

async function dispatchFixture(size: number) {
  const { db } = database();
  const api = await sessionApp(db);
  const { id: userId } = await newUser(db);
  const { id: tenantId } = await newTenant(db);
  await member(db, tenantId, userId);
  await makeOperator(db, userId);
  const { token } = await plantSession(db, userId);
  const key = cmd().commandId;
  const kind = 'org_stats';
  const page = vi.fn(async () => userId);
  const dispatch = jobs.dispatchCalcJobs;
  const producer: jobs.CalcProducer = {
    kind,
    async runTenant(tx, tenant, now) {
      await enqueueCalcRun(
        tx,
        {
          tenantId,
          kind,
          trigger: 'manual',
          requestedBy: userId,
          businessDate: tenantLocalDate(now, tenant.timezone),
          commandId: key,
          objects: Array.from({ length: size }, () => ({ objectId: randomUUID(), objectType: 'org' })),
        },
        now,
      );
    },
  };
  const spy = vi
    .spyOn(jobs, 'dispatchCalcJobs')
    .mockImplementation((deps, input) =>
      dispatch(
        deps,
        input,
        [producer],
        [{ kind, objectType: 'org', authorizePage: page, execute: async () => 'written' }],
      ),
    );
  const read = () =>
    withTenant(db, tenantId, async (tx) =>
      rowsOf(
        await tx.execute(sql`SELECT status,revision,
      (SELECT count(*)::int FROM command_ledger WHERE command_id=${key}) receipts,
      (SELECT count(*)::int FROM succession_calc_run_objects WHERE outcome='written') written
      FROM succession_calc_runs WHERE command_id=${key}`),
      ),
    );
  const send = () => post(api, token, '/api/platform/succession/jobs/run', { tenantId, kind }, '', 0, key);
  const logout = async () => {
    expect((await api.logout(token)).status).toBe(204);
    return userId;
  };
  const blockRun = (start?: () => void) =>
    withTenant(db, tenantId, async (tx) => {
      await tx.execute(sql`SELECT id FROM succession_calc_runs WHERE command_id=${key} FOR UPDATE`);
      start?.();
      await waitForBlocked(db, 1);
      await logout();
    });
  return { send, logout, read, page, blockRun, restore: () => spy.mockRestore() };
}

it('DEC-1521 R1 有效运营会话提交任务页并保留生产回执', async () => {
  const f = await dispatchFixture(1);
  try {
    expect((await f.send()).status).toBe(200);
    expect(await f.read()).toEqual([{ status: 'succeeded', revision: 2, receipts: 1, written: 1 }]);
  } finally {
    f.restore();
  }
});

describe.skipIf(testDbMode() !== 'pg')('DEC-1521 R1 提交前另一连接登出', () => {
  it.each([1, 201])('任务页内登出仅回滚当前页，冻结 %i 个对象', async (size) => {
    const f = await dispatchFixture(size);
    try {
      if (size > 200) expect((await f.send()).status).toBe(200);
      f.page.mockImplementationOnce(f.logout);
      const result = await f.send();
      expect.soft(result.status).toBe(401);
      expect(await result.text()).not.toContain('runIds');
      const previous =
        size > 200 ? { status: 'running', revision: 2, written: 200 } : { status: 'pending', revision: 1, written: 0 };
      expect(await f.read()).toEqual([{ ...previous, receipts: 1 }]);
    } finally {
      f.restore();
    }
  });

  it('已结束任务同键重放在页事务等 run 锁时登出', async () => {
    const f = await dispatchFixture(1);
    try {
      expect((await f.send()).status).toBe(200);
      let response!: Promise<Response>;
      await f.blockRun(() => {
        response = f.send();
      });
      expect((await response).status).toBe(401);
      expect(f.page).toHaveBeenCalledTimes(1);
      expect(await f.read()).toEqual([{ status: 'succeeded', revision: 2, receipts: 1, written: 1 }]);
    } finally {
      f.restore();
    }
  });

  it('失败收尾事务等 run 锁时登出，不落 blocked', async () => {
    const f = await dispatchFixture(1);
    let blocker!: Promise<void>;
    try {
      f.page.mockImplementationOnce(async () => {
        // 先排在本页的 run 锁后面，页回滚后由阻塞者接手，等收尾事务也进入等待。
        blocker = f.blockRun();
        await waitForBlocked(database().db, 1);
        throw new Error('合成页故障');
      });
      const response = await f.send();
      await blocker;
      expect.soft(response.status).toBe(401);
      expect(await f.read()).toEqual([{ status: 'pending', revision: 1, receipts: 1, written: 0 }]);
    } finally {
      f.restore();
    }
  });

  it('建号邮箱冲突，回查未命中时不能向已登出的操作者披露 EMAIL_TAKEN', async () => {
    const { db } = database();
    const api = await sessionApp(db);
    const actor = await newUser(db);
    await makeOperator(db, actor.id);
    const { token } = await plantSession(db, actor.id);
    const send = () => post(api, token, '/api/platform/users', { email: actor.email, displayName: '重名' });
    const conflict = await send();
    expect(conflict.status).toBe(409);
    expect(await conflict.text()).toContain('EMAIL_TAKEN');
    const original = platform.platformMeta;
    let checks = 0;
    const spy = vi.spyOn(platform, 'platformMeta').mockImplementation((operator, key) => {
      const meta = original(operator, key);
      return {
        ...meta,
        recheck: async (ctx, targets) => {
          await meta.recheck!(ctx, targets);
          if (!targets && ++checks === 2) expect((await api.logout(token)).status).toBe(204);
        },
      };
    });
    try {
      const result = await send();
      expect(checks).toBe(2);
      expect(result.status).toBe(401);
      expect(await result.text()).not.toContain('EMAIL_TAKEN');
    } finally {
      spy.mockRestore();
    }
  });

  it('租户台账的平台命令失败后查无回执，首次未命中不持锁，回查准入后登出', async () => {
    const { db } = database();
    const api = await sessionApp(db);
    const { id: userId } = await newUser(db);
    await makeOperator(db, userId);
    const tenant = await newTenant(db);
    const { id: sessionId, token } = await plantSession(db, userId);
    const guard = platformGuard(userId, {
      userId,
      sessionId,
      epoch: '0',
      lockNow: () => new Date(api.clock.now).toISOString(),
    });
    const hold = vi.fn(guard.hold!);
    let checks = 0;
    const run = runCommand(
      db,
      { tenantId: tenant.id, timezone: tenant.timezone, userId },
      {
        id: cmd().commandId,
        fingerprint: {},
        guard: {
          hold,
          before: async (tx) => {
            await guard.before(tx);
            if (++checks === 2) expect((await api.logout(token)).status).toBe(204);
          },
        },
        execute: async () => {
          expect(hold).not.toHaveBeenCalled();
          throw new AppError('NOT_FOUND', '合成业务错误');
        },
      },
    );
    await expect(run).rejects.toMatchObject({ status: 401 });
    expect(hold).toHaveBeenCalledTimes(1);
  });

  it('规则删除后同键重编译正常报 404，失败回查读完规则后登出改报 401', async () => {
    const { db } = database();
    const world = await configWorld(db);
    const saved = await world.create();
    await makeOperator(db, world.admin.id);
    const api = await sessionApp(db);
    const { token } = await plantSession(db, world.admin.id);
    const key = cmd().commandId;
    const send = () =>
      post(api, token, '/api/platform/succession/rules/recompile', { tenantId: world.tenant.id }, '', 0, key);
    expect((await send()).status).toBe(200);
    expect((await world.request('DELETE', '/populations/' + saved.id, { ifMatch: saved.revision + 1 })).status).toBe(
      200,
    );
    expect((await send()).status).toBe(404);
    const load = populations.populationViews;
    let reads = 0;
    const spy = vi.spyOn(populations, 'populationViews').mockImplementation(async (...args) => {
      const views = await load(...args);
      if (++reads === 2) expect((await api.logout(token)).status).toBe(204);
      return views;
    });
    try {
      const result = await send();
      expect(reads).toBe(2);
      expect(result.status).toBe(401);
      expect(await result.text()).not.toContain('NOT_FOUND');
    } finally {
      spy.mockRestore();
    }
  });
});

it.skipIf(testDbMode() !== 'pg')('DEC-1521 R1 停用等待成员行时已锁 users，尚未锁 state 和会话', async () => {
  const { db } = database();
  const { id: tenantId } = await newTenant(db);
  const { id: userId } = await newUser(db);
  const target = await newUser(db);
  await makeOperator(db, userId);
  await member(db, tenantId, target.id);
  const { id: sessionId } = await plantSession(db, userId, { createdAt: Date.now() });
  const platformSession = { userId, sessionId, epoch: '0', lockNow: () => null };
  const meta = platform.platformMeta({ userId, platformSession }, cmd().commandId);
  let pending!: ReturnType<typeof setUserStatus>;
  const free = await withTenant(db, tenantId, async (tx) => {
    await tx.execute(sql`SELECT id FROM tenant_memberships WHERE user_id=${target.id} FOR NO KEY UPDATE`);
    pending = setUserStatus(db, { userId: target.id, expectedRevision: target.revision, status: 'disabled' }, meta);
    expect(await settledOrBlocked(db, pending, 1)).toBe('blocked');
    return db.transaction(async (probe) => {
      const users = await probe.execute(sql`SELECT id FROM users WHERE id=${target.id} FOR SHARE SKIP LOCKED`);
      const state = await probe.execute(sql`SELECT user_id FROM auth_account_state
        WHERE user_id IN (${userId}, ${target.id}) FOR UPDATE SKIP LOCKED`);
      const session = await probe.execute(
        sql`SELECT id FROM auth_sessions WHERE id=${sessionId} FOR UPDATE SKIP LOCKED`,
      );
      return [users, state, session].map((query) => rowsOf(query).length);
    });
  });
  expect((await pending).status).toBe('disabled');
  expect(free).toEqual([0, 2, 1]);
});

async function rehireWorld(db: Db, today: string) {
  const now = dayAt(today);
  const w = await downstreamWorld(db, uniqueSuffix(), today);
  const tenantId = w.session.tenant.id;
  const hr = w.session.user.id;
  const x = await w.applicantAccount(w.employee.id);
  const membership = () =>
    w.sqlRows<{ status: string; revision: number }>(
      sql`SELECT status,revision FROM tenant_memberships WHERE user_id=${x}`,
    );
  const previous = pinExitGate('enforce');
  try {
    await w.directLeave(addDays(today, -2), { exitTypeCode: 'voluntary' });
  } finally {
    pinExitGate(previous);
  }
  await w.runScheduler(addDays(today, -1) + 'T01:00:00Z');
  const employee = await w.session.getEmployee(w.employee.id);
  const account = (await getUser(db, x))!;
  await w.sqlRows(sql`INSERT INTO personnel_employee_versions
    (tenant_id,employee_id,revision,command_id,created_by,name,email)
    SELECT e.tenant_id,e.id,coalesce(max(v.revision),0)+1,${cmd().commandId},${hr},e.name,${account.email}
    FROM employment_employees e LEFT JOIN personnel_employee_versions v
    ON v.tenant_id=e.tenant_id AND v.employee_id=e.id WHERE e.id=${employee.id}
    GROUP BY e.tenant_id,e.id,e.name`);
  // 离职任务可停用全局账号。运营 X 在此次派发前已重新启用，仍是 S 的有效成员。
  if (account.status === 'disabled') {
    await setUserStatus(db, { userId: x, status: 'active', expectedRevision: account.revision }, cmd());
  }
  const { revision } = (await membership())[0]!;
  expect(await membership()).toEqual([{ status: 'active', revision }]);
  await makeOperator(db, x);
  await bootstrapTenantAdmin(db, { tenantId, userId: hr }, cmd());
  await withTenant(db, tenantId, async (tx) => {
    await installProfile(
      tx,
      { tenantId, actorUserId: null, now, commandId: randomUUID() },
      STANDARD_PROFILES.find((p) => p.code === 'standard_succession_runner')!,
    );
    await tx.execute(sql`INSERT INTO permission_grants(tenant_id,user_id,profile_id)
      SELECT ${tenantId},${x},id FROM permission_profiles WHERE code='standard_succession_runner'`);
    await tx.execute(sql`INSERT INTO permission_identity_scopes
      (tenant_id,profile_id,app_code,target_kind,target_code,see_all)
      SELECT ${tenantId},id,'SuccessionAndDevelopment','entity','Succession.RiskResult',true
      FROM permission_profiles WHERE code='standard_succession_runner'
      ON CONFLICT (tenant_id,profile_id,app_code,target_kind,target_code) DO UPDATE SET see_all=true`);
    await overrideSetting(
      tx,
      {
        tenantId,
        userId: hr,
        key: 'succession.system_principal_user_id',
        expectedRevision: 0,
        now,
        commandId: randomUUID(),
      },
      x,
    );
  });
  const api = await sessionApp(db, { clock: { now: now.getTime() } });
  const login = (id: string) => plantSession(db, id, { createdAt: now.getTime() });
  const admin = await login(hr);
  const op = await login(x);
  const job = async (kind: string, fields = {}) => {
    const res = await post(
      api,
      admin.token,
      '/api/tenant/job/' + kind,
      { code: 'J' + uniqueSuffix(), name: '合成' + kind, startDate: today, ...fields },
      tenantId,
      0,
    );
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const position = await job('positions', { postId: await job('posts'), orgId: w.from.id, isKey: true });
  return {
    x,
    membership,
    revision,
    dispatch: () =>
      post(api, op.token, '/api/platform/succession/jobs/run', { tenantId, kind: 'position_risk' }, '', 0),
    remove: () => post(api, admin.token, '/api/tenant/permission/users/' + x + '/remove', {}, tenantId, revision),
    rehire: () =>
      post(
        api,
        admin.token,
        '/api/tenant/employment/employees/' + employee.id + '/businesses',
        { kind: 'rehire', mode: 'direct', effectiveDate: today, fields: { departmentId: w.from.id } },
        tenantId,
        employee.revision,
      ),
    runs: () =>
      w.sqlRows(sql`SELECT r.status,r.block_reason,r.principal_user_id,r.owner_user_id,o.outcome
      FROM succession_calc_runs r LEFT JOIN succession_calc_run_objects o
      ON o.run_id=r.id AND o.tenant_id=r.tenant_id AND o.object_id=${position}
      WHERE r.kind='position_risk'`),
  };
}

function signal() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => (release = resolve));
  return { release, ready };
}

async function backend(tx: Tx) {
  return rowsOf<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid;
}

// 只认指定两端、同一事务号的等待。升级已持锁时 PG 可能不再显示 tuple，
// 页末按 auth_hold_platform 的首个 FOR SHARE 定位（尚未进入 platform_operators）。
async function lockEdge(db: Db, waiter: number, holder: number) {
  const [edge] = rowsOf<{ relation: string }>(
    await db.execute(sql`
    SELECT CASE WHEN a.query ILIKE '%auth_hold_platform%' AND EXISTS (
        SELECT FROM pg_locks WHERE pid=a.pid AND relation='users'::regclass AND mode='RowShareLock'
      ) AND NOT EXISTS (
        SELECT FROM pg_locks WHERE pid=a.pid AND relation='platform_operators'::regclass AND mode='RowShareLock'
      ) THEN 'users' ELSE t.relation::regclass::text END AS relation
    FROM pg_stat_activity a
    JOIN pg_locks w ON w.pid=a.pid AND NOT w.granted AND w.locktype='transactionid'
    JOIN pg_locks h ON h.transactionid=w.transactionid AND h.granted AND h.pid=${holder}
    LEFT JOIN pg_locks t ON t.pid=a.pid AND t.locktype='tuple' AND t.granted
    WHERE a.pid=${waiter} AND ${holder}::int=ANY(pg_blocking_pids(a.pid))`),
  );
  return edge?.relation;
}

describe.skipIf(testDbMode() !== 'pg')('DEC-1527 B9a 继任任务页与重聘恢复成员', () => {
  it.each(['任务页先', '重聘先'])('%s持成员行锁，派发与直接重聘均能提交', async (order) => {
    const { db } = database();
    const w = await rehireWorld(db, tenantLocalDate(new Date(), 'Asia/Shanghai'));
    const pageFirst = order === '任务页先';
    const checked = signal();
    const write = signal();
    const referenced = signal();
    const finish = signal();
    const resumeHr = signal();
    let pagePid = 0;
    let hrPid = 0;
    let locked = false;
    const { storeRisk } = risk;
    const { audit } = calc;
    const { lockBoundAccount } = provisioning;
    const storeSpy = vi.spyOn(risk, 'storeRisk').mockImplementation(async (...args) => {
      pagePid = await backend(args[0]);
      checked.release();
      await write.ready;
      return storeRisk(...args);
    });
    const auditSpy = vi.spyOn(calc, 'audit').mockImplementation(async (...args) => {
      const run = args[1];
      if (run.status === 'succeeded' && run.principalUserId === w.x && run.ownerUserId === w.x) {
        referenced.release();
        await finish.ready;
      }
      return audit(...args);
    });
    const hrSpy = vi.spyOn(provisioning, 'lockBoundAccount').mockImplementation(async (tx, id, ctx) => {
      hrPid = await backend(tx);
      await lockBoundAccount(tx, id, ctx);
      locked = true;
      await resumeHr.ready;
    });
    const page = w.dispatch();
    let hr: Promise<Response> | undefined;
    try {
      const early = page.then(async (res) => {
        throw new Error(`派发提前返回 ${res.status} ${JSON.stringify(await w.runs())}`);
      });
      await Promise.race([checked.ready, early]);
      const removed = await w.remove();
      expect(removed.status, await removed.clone().text()).toBe(200);
      expect(await w.membership()).toEqual([{ status: 'revoked', revision: w.revision + 1 }]);
      if (pageFirst) {
        write.release();
        await Promise.race([referenced.ready, early]);
      }
      hr = w.rehire();
      // 旧函数在任务页先到时会卡在成员行，必须放行页末复核，让 PG 裁决真实互等。
      let hrWait: string | undefined;
      await vi.waitFor(
        async () => {
          if (!locked && hrPid) hrWait = await lockEdge(db, hrPid, pagePid);
          expect(locked || (pageFirst && hrWait === 'tenant_memberships')).toBe(true);
        },
        { timeout: 5000, interval: 10 },
      );
      write.release();
      finish.release();
      let pageWait: string | undefined;
      await vi.waitFor(
        async () => {
          pageWait = await lockEdge(db, pagePid, hrPid);
          expect(pageWait).toBeTruthy();
        },
        { timeout: 5000, interval: 10 },
      );
      resumeHr.release();
      const [sent, hired] = await Promise.all([page, hr]);
      console.info('B9a', order, { pagePid, hrPid, hrWait, pageWait, page: sent.status, hr: hired.status });
      expect([sent.status, hired.status]).toEqual([200, 201]);
      expect(await w.membership()).toEqual([{ status: 'active', revision: w.revision + 2 }]);
      expect(await w.runs()).toEqual([
        { status: 'succeeded', block_reason: null, principal_user_id: w.x, owner_user_id: w.x, outcome: 'written' },
      ]);
      expect(hrWait).toBeUndefined();
      expect(pageFirst ? ['users'] : ['users', 'tenant_memberships']).toContain(pageWait);
    } finally {
      write.release();
      finish.release();
      resumeHr.release();
      await Promise.allSettled([page, hr]);
      hrSpy.mockRestore();
      auditSpy.mockRestore();
      storeSpy.mockRestore();
    }
  });
});
