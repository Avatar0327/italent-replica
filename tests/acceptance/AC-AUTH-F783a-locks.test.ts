import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { bootstrapTenantAdmin, createApp } from '@italent/api';
import { STANDARD_PROFILES } from '@italent/domain';
import { getUser, pgErrorCode, setUserStatus, sql, withTenant, type Db } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { createSessionIdentityResolver } from '../../apps/api/src/modules/auth/session-resolver.js';
import { runOfferSyncSweep } from '../../apps/api/src/modules/offer/sync-scheduler.js';
import { changeRehireLoginEmail } from '../../apps/api/src/modules/permission/user-provisioning.js';
import { installProfile } from '../../apps/api/src/modules/permission/standard-profiles.js';
import { overrideSetting } from '../../apps/api/src/modules/tenant-settings/service.js';
import { loginEmailOf } from './AC-EMP-support.js';
import { OF_NOW } from './AC-OF-BE14a-support.js';
import { syncWorld } from './AC-OF-BE14b2-support.js';
import { LIGHT, PEPPERS } from './support/auth-login.js';
import { expectConsistent, makeOperator, member, newTenant, newUser, rowsOf, unmember } from './support/auth-s1a.js';
import { plantSession, SAME_ORIGIN, sessionApp } from './support/auth-session.js';
import { cmd, seedTenantWithMember } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const now = OF_NOW;
type Api = Awaited<ReturnType<typeof sessionApp>>;
const read = <T>(db: Db, tenant: string, query: ReturnType<typeof sql>) =>
  withTenant(db, tenant, async (tx) => rowsOf<T>(await tx.execute(query)));

async function caller(db: Db, api: Pick<Api, 'app' | 'name'>, tenant: string, id: string) {
  const { token } = await plantSession(db, id, { createdAt: now.getTime() });
  return (path: string, revision: number, body: object = {}, method = 'POST') =>
    async () => {
      const res = await api.app.request(path, {
        method,
        headers: {
          ...SAME_ORIGIN,
          'content-type': 'application/json',
          cookie: api.name + '=' + token,
          'idempotency-key': randomUUID(),
          'if-match': '"' + revision + '"',
          ...(tenant ? { 'x-tenant-id': tenant } : {}),
        },
        body: JSON.stringify(body),
      });
      if (res.status === 204) return '204';
      const data = (await res.json()) as { error?: { code: string }; items?: { error?: string }[] };
      return data.error?.code ?? data.items?.[0]?.error ?? String(res.status);
    };
}

function signal() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}
type Call = () => Promise<string>;
function side(call: Call, match: RegExp, after?: RegExp) {
  return { call, match, after, armed: !after, pid: 0, at: signal(), go: signal(), memberLock: '', provisioned: false };
}
type Side = ReturnType<typeof side>;
type Query = {
  queryString: string;
  client: { unsafe(query: string): Promise<{ pid: number }[]> };
  execute(...args: unknown[]): Promise<unknown>;
};
const participant = new AsyncLocalStorage<Side>();

// 只在原语句前暂停。记录驱动的 SQLSTATE，以免入口把死锁转换成 409 或任务状态后漏报。
function watch(db: Db, deadlocks: string[]) {
  const proto = Object.getPrototypeOf(
    db
      .select({ n: sql`1` })
      .from(sql`pg_class`)
      .prepare('f783a'),
  ) as Query;
  const execute = proto.execute;
  return vi.spyOn(proto, 'execute').mockImplementation(async function (this: Query, ...args: unknown[]) {
    const p = participant.getStore();
    const q = this.queryString.replaceAll('"', '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (p && q.includes('tenant_provision_account(')) p.provisioned = true;
    if (p?.provisioned && q.includes('from tenant_memberships ') && !p.memberLock)
      p.memberLock = q.match(/for (?:no key )?update/)?.[0] ?? '';
    if (p && !p.pid) {
      if (p.after?.test(q)) p.armed = true;
      if (p.armed && p.match.test(q)) {
        p.pid = (await this.client.unsafe('select pg_backend_pid() as pid'))[0]!.pid;
        p.at.release();
        await p.go.ready;
      }
    }
    try {
      return await execute.apply(this, args);
    } catch (error) {
      if (p && pgErrorCode(error) === '40P01') deadlocks.push('40P01');
      throw error;
    }
  });
}
async function waiting(db: Db, waiter: number, holder: number) {
  await vi.waitFor(
    async () => {
      const rows = rowsOf(
        await db.execute(sql`SELECT w.pid FROM pg_locks w
      JOIN pg_locks h ON h.transactionid=w.transactionid AND h.granted
      WHERE w.pid=${waiter} AND h.pid=${holder} AND NOT w.granted
        AND h.pid=ANY(pg_blocking_pids(w.pid))`),
      );
      expect(rows).toContainEqual({ pid: waiter });
    },
    { interval: 10, timeout: 5000 },
  );
}

// 两方都停在业务事务内。先放行等待方，确认 PID 对应的等待边后再放持锁方。
async function compete(db: Db, a: Side, b: Side, aFirst: boolean, operator?: string) {
  const deadlocks: string[] = [];
  const spy = watch(db, deadlocks);
  const tasks: Promise<string>[] = [];
  async function start(p: Side) {
    const task = participant.run(p, p.call).catch((error: unknown) => pgErrorCode(error) ?? (error as Error).name);
    tasks.push(task);
    await Promise.race([
      p.at.ready,
      task.then((result) => {
        throw Error('未到达暂停点 ' + p.match.source + ' ' + result);
      }),
    ]);
    return { task };
  }
  try {
    // 页任务的生产、冻结是别的事务，必须在重聘之前完成。
    const right = await start(b);
    let left: { task: Promise<string> };
    if (operator && !aFirst) {
      // 页末在数据库函数内部先锁 users，再锁运营行。临时闸门只用来停在二者之间。
      left = await db.transaction(async (tx) => {
        const [gate] = rowsOf<{ pid: number }>(
          await tx.execute(sql`SELECT pg_backend_pid() pid
          FROM platform_operators WHERE user_id=${operator} FOR UPDATE`),
        );
        b.go.release();
        await waiting(db, b.pid, gate!.pid);
        const started = await start(a);
        a.go.release();
        await waiting(db, a.pid, b.pid);
        return started;
      });
    } else {
      left = await start(a);
      const waiter = aFirst ? b : a;
      const holder = aFirst ? a : b;
      waiter.go.release();
      await waiting(db, waiter.pid, holder.pid);
      holder.go.release();
    }
    const results = await Promise.all([left.task, right.task]);
    expect(deadlocks, '底层 SQLSTATE，入口结果 ' + results.join('/')).toEqual([]);
    return results;
  } finally {
    a.go.release();
    b.go.release();
    await Promise.allSettled(tasks);
    spy.mockRestore();
  }
}

const usersPath = '/api/tenant/permission/users';
async function otherWrite(db: Db, api: Api, x: string) {
  const t = (await newTenant(db)).id;
  const m = await member(db, t, x);
  await bootstrapTenantAdmin(db, { tenantId: t, userId: x }, cmd());
  const send = await caller(db, api, t, x);
  const call = send(usersPath + '/' + x, m.revision, { userType: 'external', businessIdentity: '合成顾问' }, 'PUT');
  return {
    call,
    check: async () => {
      const rows = await read(db, t, sql`SELECT revision,business_identity FROM tenant_memberships WHERE user_id=${x}`);
      expect(rows).toEqual([{ revision: m.revision + 1, business_identity: '合成顾问' }]);
    },
  };
}

async function offerFixture(db: Db, cron: boolean, unbound: boolean) {
  const w = await syncWorld(db, uniqueSuffix());
  const t = w.tenant.id;
  await w.timing({ enabled: false });
  const person = await w.departedIntern('合成重聘人员');
  const binding = () =>
    read<{ id: string; revision: number; status: string }>(
      db,
      t,
      sql`
    SELECT m.user_id id,m.revision,m.status FROM permission_user_person_links l
    JOIN tenant_memberships m USING (tenant_id,user_id) WHERE l.employee_id=${person.id}`,
    );
  const [bound] = await binding();
  const revoked = await unmember(db, t, bound!.id, bound!.revision);
  expect(await binding()).toEqual([{ id: bound!.id, revision: revoked.revision, status: 'revoked' }]);
  let x = bound!.id;
  let email = loginEmailOf(person.id);
  if (unbound) {
    // 接口入职强制绑定，移出也保留绑定。只在本租户去掉该映射，目标用另一现有账号，覆盖首次插入成员。
    await read(db, t, sql`DELETE FROM permission_user_person_links WHERE employee_id=${person.id}`);
    expect(await binding()).toEqual([]);
    const global = await newUser(db);
    x = global.id;
    email = global.email!;
    expect(await read(db, t, sql`SELECT id FROM tenant_memberships WHERE user_id=${x}`)).toEqual([]);
  }
  const draft = await w.social({ personalEmail: email });
  const linked = await w.request('POST', '/' + draft.id + '/link-employee', {
    ifMatch: draft.revision,
    body: { employeeId: person.id },
  });
  expect(linked.status).toBe(200);
  const offer = await w.accepted({ id: draft.id, revision: draft.revision + 1 });
  expect(offer.syncStatus).toBeNull();
  await w.timing({ enabled: true, mode: 'on_accept_within_days', days: 90 });
  const api = await sessionApp(db, { clock: { now: now.getTime() } });
  const hr = await caller(db, api, t, w.user.id);
  const sweep = async () => {
    const r = await runOfferSyncSweep(db, { clock: () => now, tenantId: t });
    return r.synced.includes(offer.id) ? 'synced' : (r.errors[0]?.code ?? 'failed');
  };
  const call = cron ? sweep : hr('/api/tenant/offers/' + offer.id + '/sync', offer.revision);
  const sync = (first: boolean) =>
    first
      ? side(call, cron ? /tenant_lock_account/ : /auth_hold_tenant/, /^(update|insert into) tenant_memberships/)
      : side(call, cron ? /tenant_lock_account|tenant_provision_account/ : /auth_hold_tenant/);
  const check = async () => {
    expect((await w.read(offer.id)).syncStatus).toBe('success');
    expect((await w.recordsOf(person.id)).map((row) => row.kind)).toEqual(['hire', 'leave', 'rehire']);
    expect(await binding()).toEqual([{ id: x, status: 'active', revision: unbound ? 1 : revoked.revision + 1 }]);
    await expectConsistent(db, x, (actual, expected) => expect(actual).toEqual(expected));
  };
  return { w, t, x, api, offerId: offer.id, sync, check, revoked };
}
type Fixture = Awaited<ReturnType<typeof offerFixture>>;
async function riskPage(db: Db, { api, x, t, w }: Fixture) {
  await makeOperator(db, x);
  await bootstrapTenantAdmin(db, { tenantId: t, userId: w.user.id }, cmd());
  const admin = await plantSession(db, w.user.id, { createdAt: now.getTime() });
  async function job(kind: string, fields = {}) {
    const res = await api.app.request('/api/tenant/job/' + kind, {
      method: 'POST',
      headers: {
        ...SAME_ORIGIN,
        'content-type': 'application/json',
        cookie: api.name + '=' + admin.token,
        'if-match': '"0"',
        'idempotency-key': randomUUID(),
        'x-tenant-id': t,
      },
      body: JSON.stringify({
        code: 'J' + uniqueSuffix(),
        name: '合成' + kind,
        startDate: now.toISOString().slice(0, 10),
        ...fields,
      }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }
  await job('positions', { postId: await job('posts'), orgId: w.department.id, isKey: true });
  const principal = w.user.id;
  const profile = STANDARD_PROFILES.find((p) => p.code === 'standard_succession_runner')!;
  await withTenant(db, t, async (tx) => {
    await installProfile(tx, { tenantId: t, actorUserId: null, now, commandId: randomUUID() }, profile);
    await tx.execute(sql`INSERT INTO permission_grants(tenant_id,user_id,profile_id)
      SELECT ${t},${principal},id FROM permission_profiles WHERE code=${profile.code}`);
    for (const code of ['Succession.RiskResult', 'Succession.Record']) {
      await tx.execute(sql`INSERT INTO permission_identity_scopes
        (tenant_id,profile_id,app_code,target_kind,target_code,see_all)
        SELECT ${t},id,'SuccessionAndDevelopment','entity',${code},true
        FROM permission_profiles WHERE code=${profile.code}
        ON CONFLICT (tenant_id,profile_id,app_code,target_kind,target_code) DO UPDATE SET see_all=true`);
    }
    await overrideSetting(
      tx,
      {
        tenantId: t,
        userId: principal,
        key: 'succession.system_principal_user_id',
        expectedRevision: 0,
        now,
        commandId: randomUUID(),
      },
      principal,
    );
  });
  const send = await caller(db, api, '', x);
  return {
    call: send('/api/platform/succession/jobs/run', 0, { tenantId: t, kind: 'position_risk' }),
    check: async () => {
      const rows = await read(
        db,
        t,
        sql`SELECT r.status,o.outcome FROM succession_calc_runs r
      JOIN succession_calc_run_objects o ON o.tenant_id=r.tenant_id AND o.run_id=r.id WHERE r.kind='position_risk'`,
      );
      expect(rows).toEqual([{ status: 'succeeded', outcome: expect.any(String) }]);
    },
  };
}

const cases = [
  { label: 'R1 f-cron-write', cron: true, page: false, unbound: false },
  { label: 'R1 f-hr-write', cron: false, page: false, unbound: false },
  { label: 'R1 f-cron-page', cron: true, page: true, unbound: false },
  { label: 'R1 f-hr-page', cron: false, page: true, unbound: false },
  { label: 'R2 无会话', cron: true, page: false, unbound: true },
  { label: 'R2 有会话', cron: false, page: false, unbound: true },
];
describe.skipIf(testDbMode() !== 'pg')('DEC-1557 重聘并发', () => {
  it.each(cases.flatMap((c) => [true, false].map((first) => ({ ...c, first }))))(
    '$label，重聘先持锁=$first',
    async ({ cron, page, unbound, first }) => {
      const { db } = database();
      const f = await offerFixture(db, cron, unbound);
      const peer = page ? await riskPage(db, f) : await otherWrite(db, f.api, f.x);
      const b = page
        ? side(peer.call, /auth_hold_platform/, /from succession_target_locks .*for update/)
        : first
          ? side(peer.call, /tenant_lock_account/)
          : side(peer.call, /from tenant_memberships .*for update/, /tenant_lock_account/);
      const sync = f.sync(first);
      const results = await compete(db, sync, b, first, page ? f.x : undefined);
      expect(results).toEqual([cron ? 'synced' : '200', '200']);
      if (cron) expect(sync.memberLock).toBe('for no key update');
      await f.check();
      await peer.check();
    },
    45000,
  );
});

async function registration(db: Db, api: Api, x: string, email: string) {
  const { tenant, user } = await seedTenantWithMember(db, 'f783a');
  const tenantId = tenant.id;
  await bootstrapTenantAdmin(db, { tenantId, userId: user.id }, cmd());
  const send = await caller(db, api, tenantId, user.id);
  const call = send(usersPath, 0, {
    email,
    displayName: '合成外部人员',
    userType: 'external',
    businessIdentity: '顾问',
  });
  return {
    call,
    check: async () => {
      const rows = await read(
        db,
        tenantId,
        sql`SELECT status,user_type,revision FROM tenant_memberships WHERE user_id=${x}`,
      );
      expect(rows).toEqual([{ status: 'active', user_type: 'external', revision: 1 }]);
    },
  };
}

describe.skipIf(testDbMode() !== 'pg')('账号竞争仍串行', () => {
  it.each([true, false].flatMap((first) => [true, false].map((both) => ({ first, both }))))(
    'R2b 外部登记先持锁=$first，对侧也登记=$both',
    async ({ first, both }) => {
      const { db } = database();
      const api = await sessionApp(db, { clock: { now: now.getTime() } });
      const { id: x, email } = await newUser(db);
      const left = await registration(db, api, x, email!);
      const right = both ? await registration(db, api, x, email!) : await otherWrite(db, api, x);
      const register = (call: Call, leader: boolean) =>
        side(call, leader ? /tenant_provision_account/ : /auth_hold_tenant/);
      const b = both
        ? register(right.call, !first)
        : side(right.call, first ? /tenant_lock_account/ : /insert into command_ledger/);
      expect(await compete(db, register(left.call, first), b, first)).toEqual(['201', both ? '201' : '200']);
      await left.check();
      await right.check();
      await expectConsistent(db, x, (actual, expected) => expect(actual).toEqual(expected));
    },
    30000,
  );

  it.each([true, false].flatMap((first) => [true, false].map((disable) => ({ first, disable }))))(
    'R3 重聘先持锁=$first，对侧停用账号（否则移出成员）=$disable',
    async ({ first, disable }) => {
      const { db } = database();
      const f = await offerFixture(db, false, false);
      const { t, x, revoked } = f;
      const user = (await getUser(db, x))!;
      // 已撤销成员由重聘恢复。移出测试先恢复有效成员，避免重复撤销代替真实移出。
      const membership = disable ? revoked : await member(db, t, x, revoked.revision);
      const change = async () =>
        disable
          ? (await setUserStatus(db, { userId: x, expectedRevision: user.revision, status: 'disabled' }, cmd())).status
          : (await unmember(db, t, x, membership.revision)).status;
      const b = side(
        change,
        first ? /from platform_command_ledger/ : disable ? /^update users / : /^update tenant_memberships /,
      );
      const a = side(f.sync(false).call, first ? /tenant_rehire_login_email/ : /from offers .*for update/);
      const results = await compete(db, a, b, first);
      // 停用预取未覆盖重聘新恢复的租户时须显式重提，不能在账号锁之后再补业务锁。
      expect(results).toEqual(['200', disable ? (first ? 'RevisionConflictError' : 'disabled') : 'revoked']);
      expect((await getUser(db, x))!.status).toBe(disable && !first ? 'disabled' : 'active');
      if (disable) await f.check();
      else {
        expect((await f.w.read(f.offerId)).syncStatus).toBe('success');
        const rows = await read(
          db,
          t,
          sql`SELECT m.status,m.revision FROM tenant_memberships m
          JOIN permission_user_person_links l USING(tenant_id,user_id) WHERE m.user_id=${x}`,
        );
        expect(rows).toEqual([{ status: 'revoked', revision: membership.revision + 1 }]);
        await expectConsistent(db, x, (actual, expected) => expect(actual).toEqual(expected));
      }
    },
    45000,
  );
});

it('R4 未绑定本租户人员不得按 id 取更新锁，即便传了相同的邮箱', async () => {
  const { db } = database();
  const { tenant, user } = await seedTenantWithMember(db, 'r4');
  const { id } = await plantSession(db, user.id, { createdAt: now.getTime() });
  const target = await newUser(db);
  await member(db, tenant.id, target.id);
  for (const email of [null, target.email]) {
    await expect(
      withTenant(db, tenant.id, (tx) =>
        tx.execute(sql`SELECT * FROM auth_hold_tenant(
      ${id},0,${now.toISOString()}::timestamptz,${target.id},${email})`),
      ),
    ).rejects.toSatisfy((error: unknown) => pgErrorCode(error) === '42501');
  }
});

it('R4 首次入职建立内部账号，外部登记新建并可按邮箱在另一租户复用', async () => {
  const { db } = database();
  const w = await syncWorld(db, uniqueSuffix());
  const person = await w.internEmployee('合成首次入职', 'internal');
  const [bound] = await read<{ id: string; user_type: string }>(
    db,
    w.tenant.id,
    sql`
    SELECT m.user_id id,m.user_type FROM permission_user_person_links l
    JOIN tenant_memberships m USING(tenant_id,user_id) WHERE l.employee_id=${person.id}`,
  );
  expect(bound?.user_type).toBe('internal');
  expect((await getUser(db, bound!.id))?.email).toBe(loginEmailOf(person.id));
  const api = await sessionApp(db, { clock: { now: now.getTime() } });
  await bootstrapTenantAdmin(db, { tenantId: w.tenant.id, userId: w.user.id }, cmd());
  const send = await caller(db, api, w.tenant.id, w.user.id);
  const email = uniqueSuffix() + '@example.com';
  const body = { email, displayName: '合成顾问', userType: 'external', businessIdentity: '顾问' };
  expect(await send(usersPath, 0, body)()).toBe('201');
  const [external] = await read<{ id: string }>(
    db,
    w.tenant.id,
    sql`SELECT user_id id FROM tenant_memberships
    WHERE user_type='external' AND status='active' AND business_identity='顾问'`,
  );
  expect((await getUser(db, external!.id))?.email).toBe(email);
  const next = await registration(db, api, external!.id, email);
  expect(await next.call()).toBe('201');
  await next.check();
}, 45000);

it.runIf(testDbMode() === 'pg')('R4 邮箱命中只排斥目标 SHARE，允许外键 KEY SHARE，操作者仍可共享', async () => {
  const { db } = database();
  const { tenant, user } = await seedTenantWithMember(db, 'r4-lock');
  const x = await newUser(db);
  const session = await plantSession(db, user.id, { createdAt: now.getTime() });
  await withTenant(db, tenant.id, async (tx) => {
    const rows = rowsOf(
      await tx.execute(sql`SELECT * FROM auth_hold_tenant(
      ${session.id},0,${now.toISOString()}::timestamptz,NULL,${x.email})`),
    );
    expect(rows).toEqual([{ outcome: 'ok', account_id: x.id }]);
    await db.transaction(async (peer) => {
      await peer.execute(sql`SELECT id FROM users WHERE id=${user.id} FOR SHARE NOWAIT`);
      await peer.execute(sql`SELECT id FROM users WHERE id=${x.id} FOR KEY SHARE NOWAIT`);
    });
    await expect(
      db.transaction((peer) => peer.execute(sql`SELECT id FROM users WHERE id=${x.id} FOR SHARE NOWAIT`)),
    ).rejects.toSatisfy((error: unknown) => pgErrorCode(error) === '55P03');
  });
});

it.runIf(testDbMode() === 'pg')(
  'R5 无会话重聘读取登录名后并发改名，拒绝改绑并回滚新账号和成员恢复',
  async () => {
    const { db } = database();
    const f = await offerFixture(db, true, false);
    const { t, x, w } = f;
    const original = (await getUser(db, x))!;
    const renamed = uniqueSuffix() + '@example.com';
    const rename = side(
      () =>
        withTenant(db, t, async (tx) => {
          const write = { tenantId: t, userId: w.user.id, commandId: randomUUID(), now };
          expect(await changeRehireLoginEmail(tx, write, x, renamed)).not.toBeNull();
          // 另一连接仍读到旧邮箱。等它请求账号锁时再提交改名。
          await tx.execute(sql`SELECT pg_backend_pid()`);
          return 'renamed';
        }),
      /select pg_backend_pid/,
    );
    const sync = side(f.sync(false).call, /tenant_lock_account/);
    expect(await compete(db, sync, rename, false)).toEqual(['failed', 'renamed']);
    const offer = await w.read(f.offerId);
    expect(offer).toMatchObject({
      syncStatus: 'failed',
      syncReason: 'USER_REBIND_FORBIDDEN',
      pendingEntryBusinessId: null,
    });
    expect((await w.recordsOf(offer.linkedEmployeeId!)).map((r) => r.kind)).toEqual(['hire', 'leave']);
    expect(
      await read(
        db,
        t,
        sql`SELECT m.user_id,m.status,m.revision FROM tenant_memberships m
      JOIN permission_user_person_links l USING(tenant_id,user_id) WHERE l.employee_id=${offer.linkedEmployeeId}`,
      ),
    ).toEqual([{ user_id: x, status: 'revoked', revision: f.revoked.revision }]);
    const accounts = await db.execute(sql`SELECT id,email FROM users WHERE email IN (${original.email},${renamed})`);
    expect(rowsOf(accounts)).toEqual([{ id: x, email: renamed }]);
    await expectConsistent(db, x, (actual, expected) => expect(actual).toEqual(expected));
  },
  45000,
);

async function materialRace(db: Db, archive: Side, sync: Side, archiveFirst: boolean) {
  const [leader, follower] = archiveFirst ? ([archive, sync] as const) : ([sync, archive] as const);
  const raw: string[] = [];
  const spy = watch(db, raw);
  const tasks: Promise<string>[] = [];
  async function pause(p: Side) {
    const task = participant.run(p, p.call).catch((error: unknown) => pgErrorCode(error) ?? (error as Error).name);
    tasks.push(task);
    await Promise.race([
      p.at.ready,
      task.then((result) => {
        throw Error('未到达暂停点 ' + p.match.source + ' ' + result);
      }),
    ]);
  }
  try {
    await pause(leader);
    await pause(follower);
    follower.go.release();
    const lock = await vi.waitFor(
      async () => {
        const [row] = rowsOf<{ locktype: string; mode: string }>(
          await db.execute(sql`SELECT locktype,mode FROM pg_locks
          WHERE pid=${follower.pid} AND NOT granted AND ${leader.pid} = ANY(pg_blocking_pids(pid))`),
        );
        if (!row) throw Error('后到者未被先到者阻塞');
        return row;
      },
      { interval: 10, timeout: 5000 },
    );
    leader.go.release();
    const results = await Promise.all(tasks);
    expect({ lock, results, raw }).toEqual({
      lock: { locktype: 'advisory', mode: archiveFirst ? 'ShareLock' : 'ExclusiveLock' },
      results: archiveFirst ? ['204', 'synced'] : ['synced', '204'],
      raw: [],
    });
    expect(results).not.toContain('40P01');
    expect(raw).not.toContain('40P01');
  } finally {
    leader.go.release();
    follower.go.release();
    await Promise.allSettled(tasks);
    spy.mockRestore();
  }
}

// a 由另一人建规则，归档更换 updated_by 必须检查成员外键。b 由本人创建，排除该外键变化。
describe.skipIf(testDbMode() !== 'pg')('DEC-1569 定时首次入职与外部管理员归档材料规则', () => {
  it.each(['a', 'b'].flatMap((part) => [true, false].map((archiveFirst) => ({ part, archiveFirst }))))(
    'P2-1 $part，归档先持锁=$archiveFirst',
    async ({ part, archiveFirst }) => {
      const { db } = database();
      const w = await syncWorld(db, uniqueSuffix());
      const t = w.tenant.id;
      await w.timing({ enabled: false });
      const x = await newUser(db);
      const setup = await sessionApp(db, { clock: { now: now.getTime() } });
      await bootstrapTenantAdmin(db, { tenantId: t, userId: w.user.id }, cmd());
      const hr = await caller(db, setup, t, w.user.id);
      expect(
        await hr(usersPath, 0, {
          email: x.email,
          displayName: x.displayName,
          userType: 'external',
          businessIdentity: '顾问',
        })(),
      ).toBe('201');
      await bootstrapTenantAdmin(db, { tenantId: t, userId: x.id }, cmd());
      expect(
        await read(
          db,
          t,
          sql`SELECT m.status,m.user_type,l.employee_id FROM tenant_memberships m
        LEFT JOIN permission_user_person_links l USING(tenant_id,user_id) WHERE m.user_id=${x.id}`,
        ),
      ).toEqual([{ status: 'active', user_type: 'external', employee_id: null }]);
      const scope = await w.seeder.request('PUT', '/api/tenant/permission/scopes/' + x.id + '/TenantBase', {
        user: w.user.id,
        tenant: t,
        ifMatch: 0,
        body: { kind: 'org_range', orgRanges: [{ orgId: w.department.id, includeDescendants: true }] },
      });
      expect(scope.status).toBe(200);
      const clock = () => now.getTime();
      const app = createApp({
        db,
        clock: () => now,
        identity: createSessionIdentityResolver(db, { production: true, now: clock }),
        auth: { peppers: PEPPERS, accepted: [LIGHT], now: clock, production: true },
      });
      const admin = await caller(db, { app, name: setup.name }, t, x.id);
      const rules = '/api/tenant/onboarding/material-rules';
      const create = part === 'a' ? hr : admin;
      expect(
        await create(rules, 0, {
          name: '合成入职材料',
          orgIds: [w.department.id],
          priority: 1,
          items: [{ name: '合成证明', required: true, allowSupplement: true }],
        })(),
      ).toBe('201');
      const [rule] = await read<{ id: string; revision: number; updated_by: string }>(
        db,
        t,
        sql`SELECT id,revision,updated_by FROM onboarding_material_rules`,
      );
      expect(rule!.updated_by).toBe(part === 'a' ? w.user.id : x.id);
      const offer = await w.accepted(await w.social({ personalEmail: x.email }));
      expect(offer.syncStatus).toBeNull();
      await w.timing({ enabled: true, mode: 'on_accept_within_days', days: 90 });
      const archive = side(
        admin(rules + '/' + rule!.id, rule!.revision, {}, 'DELETE'),
        archiveFirst ? /auth_hold_tenant/ : /^select pg_advisory_xact_lock\(/,
      );
      const sync = side(
        async () => {
          const r = await runOfferSyncSweep(db, { tenantId: t, clock: () => now });
          return r.synced.includes(offer.id) ? 'synced' : (r.errors[0]?.code ?? 'failed');
        },
        archiveFirst ? /from offers .*for update/ : /from tenant_memberships .*for (no key )?update/,
      );
      await materialRace(db, archive, sync, archiveFirst);
      if (part === 'a') expect(sync.memberLock).toBe('for no key update');
      expect(
        await read(db, t, sql`SELECT archived,updated_by FROM onboarding_material_rules WHERE id=${rule!.id}`),
      ).toEqual([{ archived: true, updated_by: x.id }]);
      const saved = await w.read(offer.id);
      expect(saved.syncStatus).toBe('success');
      const entry = await w.entryOf(saved);
      expect(
        await read(
          db,
          t,
          sql`SELECT m.user_id,m.status,m.user_type FROM tenant_memberships m
        JOIN permission_user_person_links l USING(tenant_id,user_id) WHERE l.employee_id=${entry.employeeId}`,
        ),
      ).toEqual([{ user_id: x.id, status: 'active', user_type: 'internal' }]);
    },
    45000,
  );
});

it.runIf(testDbMode() === 'pg')(
  'DEC-1569 P3 旧邮箱已归另一账号，重聘不再尝试锁新属主',
  async () => {
    const { db } = database();
    const f = await offerFixture(db, true, false);
    const { t, x, w } = f;
    const old = (await getUser(db, x))!.email!;
    const other = await w.internEmployee('合成新属主', 'internal');
    const state = () =>
      read<{ user_id: string; revision: number; status: string }>(
        db,
        t,
        sql`SELECT m.user_id,m.revision,m.status
          FROM permission_user_person_links l JOIN tenant_memberships m USING(tenant_id,user_id)
          WHERE l.employee_id=${other.id}`,
      );
    const before = await state();
    const b = before[0]!.user_id;
    const otherAccount = (await getUser(db, b))!;
    const renamed = uniqueSuffix() + '@example.com';
    const rename = side(
      () =>
        withTenant(db, t, async (tx) => {
          const write = { tenantId: t, userId: w.user.id, now, commandId: randomUUID() };
          expect(await changeRehireLoginEmail(tx, write, x, renamed)).not.toBeNull();
          expect(await changeRehireLoginEmail(tx, write, b, old)).not.toBeNull();
          await tx.execute(sql`SELECT pg_backend_pid()`);
          return 'renamed';
        }),
      /select pg_backend_pid/,
    );
    const sync = side(f.sync(false).call, /tenant_lock_account/);
    expect(await compete(db, sync, rename, false)).toEqual(['failed', 'renamed']);
    const offer = await w.read(f.offerId);
    expect(offer).toMatchObject({
      syncStatus: 'failed',
      syncReason: 'USER_REBIND_FORBIDDEN',
      pendingEntryBusinessId: null,
    });
    expect((await w.recordsOf(offer.linkedEmployeeId!)).map((r) => r.kind)).toEqual(['hire', 'leave']);
    expect(
      await read(
        db,
        t,
        sql`SELECT m.user_id,m.status,m.revision FROM tenant_memberships m
    JOIN permission_user_person_links l USING(tenant_id,user_id) WHERE l.employee_id=${offer.linkedEmployeeId}`,
      ),
    ).toEqual([{ user_id: x, status: 'revoked', revision: f.revoked.revision }]);
    expect(await state()).toEqual(before);
    expect(await getUser(db, b)).toMatchObject({
      email: old,
      revision: otherAccount.revision + 1,
      status: otherAccount.status,
    });
    expect((await getUser(db, x))?.email).toBe(renamed);
    expect(sync.provisioned).toBe(false);
  },
  45000,
);
