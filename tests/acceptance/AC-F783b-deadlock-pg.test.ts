/** DEC-1554～1556。D1 用真实 PG 等待关系控制先后，失败方由驱动抛出的 SQLSTATE 确认。 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { bootstrapTenantAdmin } from '@italent/api';
import { addDays, tenantLocalDate } from '@italent/domain';
import { getUser, pgErrorCode, withPlatform, setUserStatus, sql, withTenant, type Db } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import { checkPlatformSession } from '../../apps/api/src/modules/platform/context.js';
import { approvalWorld, transferScene, type InstanceView } from './AC-APV-support.js';
import { autoAt, specified, counter } from './AC-APV-F326-S7a-support.js';
import { NODES, pendingOf } from './support/f048.js';
import { cmd, pinExitGate } from './support/tenant-api.js';
import { installExitSeeds } from './AC-EXIT-support.js';
import { makeOperator, member, newTenant, newUser, rowsOf, stateOf, unmember } from './support/auth-s1a.js';
import { plantSession, SAME_ORIGIN, sessionApp } from './support/auth-session.js';
import { uniqueSuffix } from './support/unique.js';
import { syncWorld } from './AC-OF-BE14b2-support.js';
import { OF_NOW } from './AC-OF-BE14a-support.js';
import { loginEmailOf } from './AC-EMP-support.js';
import { OPEN_END } from './AC-SC-support.js';

import { conflict, expectPlatformFailure, failures } from './AC-F783b-support.js';
const database = useTestDb();
const key = () => randomUUID() as string;
const memberKey = (t: string, k: string) =>
  'tenant-' +
  createHash('sha256')
    .update(t + ':' + k)
    .digest('hex')
    .slice(0, 48);
const tenantRows = <T>(db: Db, t: string, q: ReturnType<typeof sql>) =>
  withTenant(db, t, async (tx) => rowsOf<T>(await tx.execute(q)));

type Result = { status: number; error?: unknown } | 'disabled' | '40P01';
type Call = (id: string) => Promise<Result>;
type Api = Awaited<ReturnType<typeof sessionApp>>;
const request = (
  api: Api,
  token: string,
  t: string,
  path: string,
  revision: number,
  body: unknown = {},
  method = 'POST',
  id = key(),
) =>
  Promise.resolve(
    api.app.request(path, {
      method,
      headers: {
        ...SAME_ORIGIN,
        'content-type': 'application/json',
        cookie: api.name + '=' + token,
        'idempotency-key': id,
        'if-match': '"' + revision + '"',
        ...(t ? { 'x-tenant-id': t } : {}),
      },
      ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
    }),
  );
const http =
  (api: Api, token: string, t: string, path: string, rev: number, body: unknown = {}, method = 'POST'): Call =>
  async (id) => {
    const res = await request(api, token, t, path, rev, body, method, id);

    const result = (await res.json()) as { error?: unknown };
    return { status: res.status, error: result.error };
  };
function signal() {
  let release!: () => void;
  const ready = new Promise<void>((r) => {
    release = r;
  });
  return { ready, release };
}
type Side = 'A' | 'B' | 'C';
const who = new AsyncLocalStorage<Side>();
type Probe = {
  queryString: string;
  client: { unsafe: (q: string) => Promise<{ pid: number }[]> };
  execute(...args: unknown[]): Promise<unknown>;
};
type Point = ReturnType<typeof point>;
function point(match: RegExp, after?: RegExp) {
  return { match, after, armed: !after, at: signal(), go: signal(), pid: 0, dead: false };
}
// 只在本测试期间包装 Drizzle 的真实 prepared query。原 SQL、参数、保存点及事务均原样调用。
function intercept(db: Db, points: Partial<Record<Side, Point>>) {
  const proto = Object.getPrototypeOf(
    db
      .select({ n: sql`1` })
      .from(sql`pg_class`)
      .prepare('f783'),
  ) as Probe;
  const execute = proto.execute;
  return vi.spyOn(proto, 'execute').mockImplementation(async function (this: Probe, ...args: unknown[]) {
    const p = points[who.getStore()!];
    if (!p) return execute.apply(this, args);
    const q = this.queryString.replaceAll('"', '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (p.after?.test(q)) p.armed = true;
    if (!p.pid && p.armed && p.match.test(q)) {
      p.pid = (await this.client.unsafe('select pg_backend_pid() as pid'))[0]!.pid;
      p.at.release();
      await p.go.ready;
    }
    try {
      return await execute.apply(this, args);
    } catch (e) {
      if (pgErrorCode(e) === '40P01') p.dead = true;
      throw e;
    }
  });
}

async function waitForEdge(db: Db, from: Point, to: Point) {
  from.go.release();
  await vi.waitFor(
    async () => {
      const [row] = rowsOf<{ blocked: boolean }>(
        await db.execute(sql`SELECT ${to.pid}::int=ANY(pg_blocking_pids(${from.pid}::int)) AS blocked`),
      );
      expect(row?.blocked).toBe(true);
    },
    { interval: 5, timeout: 5000 },
  );
}
type Party = { call: Call; pause: Point; id: string; ledgerId: string };
function party(call: Call, pause: Point, tenant?: string): Party {
  const id = key();
  return { call, pause, id, ledgerId: tenant ? memberKey(tenant, id) : id };
}
interface Scene {
  a: Party;
  b: Party;
  c?: Party;
  t: string;
  x: string;
  other?: string;
  employee?: string;
  bTenant?: string;
}
async function race(db: Db, { a, b, c }: Scene, first: 'A' | 'B') {
  const spy = intercept(db, { A: a.pause, B: b.pause, C: c?.pause });
  const running = new Map<Side, Promise<Result>>();
  const start = async (side: Side, item: Party) => {
    const task = who.run(side, () => item.call(item.id));
    running.set(side, task);
    await Promise.race([
      item.pause.at.ready,
      task.then((r) => {
        throw Error(side + ' 未到达暂停点 ' + JSON.stringify(r));
      }),
    ]);
  };
  try {
    // 先让本人通过会话准入，再根据用例依次放开各方的下一条 SQL。
    await start('B', b);
    await start('A', a);
    if (c) await start('C', c);
    // 三方时 C 的同一条 SQL 先锁修改人再等移出操作人，B 只能在 C 开始等候之后被它挡住。
    if (first === 'B') await waitForEdge(db, a.pause, b.pause);
    if (c) await waitForEdge(db, c.pause, a.pause);
    await waitForEdge(db, b.pause, c?.pause ?? a.pause);
    if (first === 'A') await waitForEdge(db, a.pause, b.pause);
    await Promise.all(running.values());
    const sides: [Side, Party][] = [
      ['A', a],
      ['B', b],
    ];
    if (c) sides.push(['C', c]);
    expect(sides.filter(([, p]) => p.pause.dead)).toHaveLength(1);
    return Promise.all(sides.map(async ([side, p]) => ({ side, p, result: await running.get(side)! })));
  } finally {
    for (const p of [a, b, c]) p?.pause.go.release();
    await Promise.allSettled(running.values());
    spy.mockRestore();
  }
}
// 各入口的台账键不同（原键，或按租户派生的键），两种都查；另一租户的写命令记在另一租户。
async function receipts(db: Db, tenants: readonly string[], p: Party) {
  const ids = sql.join(
    [...new Set([p.id, p.ledgerId])].map((id) => sql`${id}`),
    sql`,`,
  );
  const sum: [number, number, number] = [0, 0, 0];
  const add = (r: { l: number; a: number; f: number }) => {
    sum[0] += r.l;
    sum[1] += r.a;
    sum[2] += r.f;
  };
  for (const t of new Set(tenants))
    add(
      (
        await tenantRows<{ l: number; a: number; f: number }>(
          db,
          t,
          sql`SELECT
  (SELECT count(*)::int FROM command_ledger WHERE command_id IN (${ids})) l,
  (SELECT count(*)::int FROM audit_events WHERE command_id IN (${ids})) a,
  (SELECT count(*)::int FROM audit_command_failures WHERE command_id IN (${ids})) f`,
        )
      )[0]!,
    );
  add(
    await withPlatform(
      db,
      async (tx) =>
        rowsOf<{ l: number; a: number; f: number }>(
          await tx.execute(sql`SELECT
  (SELECT count(*)::int FROM platform_command_ledger WHERE command_id IN (${ids})) l,
  (SELECT count(*)::int FROM platform_audit_events WHERE command_id IN (${ids})) a,
  (SELECT count(*)::int FROM platform_command_failures WHERE command_id IN (${ids})) f`),
        )[0]!,
    ),
  );
  return sum;
}
async function snapshot(db: Db, t: string, x: string) {
  const [r] = await tenantRows<{
    m: string;
    mr: number;
    inst: string;
    seats: string;
    emp: string;
    biz: string;
    apps: number;
    offers: string;
    versions: number;
    chain: string;
    wait: number;
  }>(
    db,
    t,
    sql`SELECT
 (SELECT status FROM tenant_memberships WHERE user_id=${x}) m,
 (SELECT revision FROM tenant_memberships WHERE user_id=${x}) mr,
 (SELECT string_agg(status||revision,',' ORDER BY id) FROM approval_instances) inst,
 (SELECT string_agg(status,',' ORDER BY id) FROM approval_tasks) seats,
 (SELECT count(*)::int FROM approval_tasks WHERE status='pending') wait,
 (SELECT string_agg(kind,',' ORDER BY kind) FROM employment_records) emp,
 (SELECT string_agg(revision::text,',' ORDER BY id) FROM employment_business_objects) biz,
 (SELECT count(*)::int FROM succession_exit_applications) apps,
 (SELECT string_agg(coalesce(sync_status,'-')||sync_attempts||':'||revision,',') FROM offers) offers,
 (SELECT count(*)::int FROM personnel_employee_versions) versions,
 (SELECT string_agg(record_id::text,',' ORDER BY record_id) FROM employment_timeline) chain`,
  );
  const user = (await getUser(db, x))!;
  return { ...r!, user: user.status, ur: user.revision, state: await stateOf(db, x) };
}
// 各方独有的业务结果：失败方前后必须逐字相同，成功方必须变了。
async function marks(
  db: Db,
  s: { t: string; x: string; other?: string; bTenant?: string; employee?: string },
): Promise<Record<Side, string>> {
  const a = await snapshot(db, s.t, s.x);
  const [own] = await tenantRows<{ e: string | null; f: string | null; v: string | null }>(
    db,
    s.t,
    sql`SELECT
  (SELECT string_agg(end_date::text||backup_type||revision,',' ORDER BY id) FROM succession_records
    WHERE successor_employee_id=${s.employee ?? null}::uuid) e,
  (SELECT string_agg(end_date::text||backup_type||revision,',' ORDER BY id) FROM succession_records
    WHERE successor_employee_id IS DISTINCT FROM ${s.employee ?? null}::uuid) f,
  (SELECT string_agg(name,',' ORDER BY id) FROM approval_variables) v`,
  );
  const [far] =
    s.bTenant && s.bTenant !== s.t
      ? await tenantRows<{ m: string }>(
          db,
          s.bTenant,
          sql`SELECT user_type||revision AS m FROM tenant_memberships WHERE user_id=${s.x}`,
        )
      : [];
  const [c] = s.other
    ? await withPlatform(db, async (tx) =>
        rowsOf<{ status: string }>(await tx.execute(sql`SELECT status FROM tenants WHERE id=${s.other}`)),
      )
    : [];
  return {
    A: JSON.stringify([a, own!.e]),
    B: JSON.stringify([own!.f, own!.v, far?.m]),
    C: c?.status ?? '',
  };
}

type Scenario = 'a' | 'b' | 'c' | 'd' | 'f';
// 三方等待依赖账号排序，保留随机 UUID 的其余位。
const orderedId = (prefix: string) => key().replace(/^[0-9a-f]{2}/, prefix);
async function scene(db: Db, name: Scenario): Promise<Scene> {
  if (name === 'f') return offerScene(db);
  const exit = name === 'd',
    three = name === 'c',
    remove = name === 'b' || three;
  const w = await approvalWorld(db, 'f783-' + uniqueSuffix(), { exceptionAdminId: orderedId('f1') });
  const t = w.tenant.id,
    x = w.exceptionAdmin;
  const s = await transferScene(w);
  const another = await w.member('移出操作人', orderedId('f2'));
  const q = three ? await w.member('修改人', orderedId('01')) : x;
  const op = (await newUser(db)).id;
  await makeOperator(db, op);
  await bootstrapTenantAdmin(db, { tenantId: t, userId: another }, cmd());
  const voter = exit ? s.outHead.userId : s.inHead.userId;
  const today = tenantLocalDate(w.clock(), w.tenant.timezone);
  if (exit) await installExitSeeds(db, t);
  await w.setOrgRoles(exit ? s.from : s.to, { hrbp: null });
  const process = await w.publishedProcess({
    ...(exit
      ? {
          approvalType: 'leave',
          conditions: { items: [{ no: 1, field: 'processCode', operator: 'eq', value: 'DimissionProcessNew' }] },
        }
      : {}),
    nodes: [
      NODES.outHead,
      counter(
        [
          exit ? { type: 'department', value: 'record_department_head' } : specified(voter),
          { type: 'department', value: 'record_department_hrbp' },
        ],
        { key: 'joint', name: '合成会签' },
      ),
    ],
  });
  const employee = s.subject.employeeId;
  const leave = async (id: string, mode: string, lastWorkDate: string) => {
    const path = '/api/tenant/employment/employees/' + id;
    const { revision } = await w.json<{ revision: number }>(await w.request(w.hr.id, 'GET', path));
    return w.json<{ id: string; revision: number }>(
      await w.request(w.hr.id, 'POST', path + '/businesses', {
        ifMatch: revision,
        body: { kind: 'leave', mode, lastWorkDate, fields: {}, exit: { exitTypeCode: 'voluntary' } },
      }),
      201,
    );
  };
  const prev = pinExitGate('enforce');
  try {
    const business = exit
      ? await leave(employee, 'application', addDays(today, 2))
      : await w.application(employee, { departmentId: s.to });
    const start = await w.submit(business);
    const vote = async (view: InstanceView, id: string) =>
      w.json<InstanceView>(
        await w.taskAction(id, pendingOf(view).find((a) => a.assigneeUserId === id)!.id, 'approve', view.revision),
      );
    const view = await vote(await vote(start, s.outHead.userId), voter);
    expect(pendingOf(view).map((a) => a.assigneeUserId)).toEqual([x]);
    await w.json(
      await w.request(w.hr.id, 'POST', '/api/tenant/approval/processes/' + process.id + '/discard', {
        ifMatch: process.revision,
      }),
    );
    const data = await w.json<{ skipped: { instanceId: string }[] }>(
      await w.request(w.hr.id, 'POST', '/api/tenant/approval/exception-admins/handover', {
        ifMatch: 0,
        body: { fromUserId: x, toUserId: voter },
      }),
    );
    expect(data.skipped.map((a) => a.instanceId)).toContain(view.id);
    if (exit) w.setNow(addDays(today, 3) + 'T02:00:00Z');
    const now = w.clock();
    const api = await sessionApp(db, { clock: { now: now.getTime() } });
    const login = (id: string) => plantSession(db, id, { createdAt: now.getTime() });
    const ops = await login(op);
    const ref = { userId: op, sessionId: ops.id, epoch: '0', lockNow: () => now.toISOString() };
    const target = (await getUser(db, x))!;
    const disable: Call = async (id) => {
      const user = await setUserStatus(
        db,
        { userId: x, expectedRevision: target.revision, status: 'disabled' },
        { actorUserId: op, commandId: id, recheck: (ctx, targets) => checkPlatformSession(ctx.tx, ref, targets) },
      );
      expect(user.status).toBe('disabled');
      return 'disabled';
    };
    // 全局停用没有独立 HTTP 路由，服务仍抛原错，平台 HTTP 边界另由 D6 校验。
    const direct: Call = (id) =>
      disable(id).catch((error: unknown) => {
        if (pgErrorCode(error) === '40P01') return '40P01' as const;
        throw error;
      });
    const call = remove
      ? http(api, (await login(another)).token, t, '/api/tenant/permission/users/' + x + '/remove', 1)
      : direct;
    const a = party(
      call,
      point(exit ? /from succession_target_locks .*for update/ : /from approval_variables .*for update/),
      remove ? t : undefined,
    );
    let c: Party | undefined, other: string | undefined;
    if (three) {
      const tenant = await newTenant(db);
      other = tenant.id;
      await member(db, other, q);
      await member(db, other, another);
      c = party(
        http(api, ops.token, '', '/api/platform/tenants/' + other + '/status', tenant.revision, {
          status: 'suspended',
        }),
        point(/auth_hold_platform/),
      );
    }
    if (!exit) {
      const v = await autoAt(w, process.id, 'joint');
      const rename = (token: string, rev: number) =>
        http(api, token, t, '/api/tenant/approval/variables/' + v.id, rev, { name: '合成改名' }, 'PATCH');
      const b = party(rename((await login(q)).token, v.revision), point(/auth_hold_tenant/));

      return { a, b, c, t, x, other, employee };
    }
    const b = await succession(w, x, another, api, now, s.from, employee);
    return { a, b, t, x, employee };
  } finally {
    pinExitGate(prev);
  }
}
async function succession(
  w: Awaited<ReturnType<typeof approvalWorld>>,
  x: string,
  another: string,
  api: Api,
  now: Date,
  org: string,
  employee: string,
) {
  const { db } = w,
    t = w.tenant.id,
    today = tenantLocalDate(now, w.tenant.timezone);
  const token = async (id: string) => (await plantSession(db, id, { createdAt: now.getTime() })).token;
  await bootstrapTenantAdmin(db, { tenantId: t, userId: x }, cmd());
  const admin = await token(another),
    mine = await token(x);
  const job = async (kind: string, fields = {}) => {
    const res = await request(api, admin, t, '/api/tenant/job/' + kind, 0, {
      code: 'J' + uniqueSuffix(),
      name: '合成' + kind,
      startDate: addDays(today, -4),
      ...fields,
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const position = await job('positions', { postId: await job('posts'), orgId: org, isKey: true });
  const other = await w.person('另一继任者', org);

  const record = async (successor: string) => {
    const id = key();
    await tenantRows(
      db,
      t,
      sql`INSERT INTO succession_records
   (id,tenant_id,succession_type,target_position_id,successor_employee_id,
   backup_type,start_date,end_date,source_kind,created_by,updated_by)
   VALUES(${id},${t},'position',${position},${successor},'principal',${addDays(today, -4)},
   ${OPEN_END},'manual',${another},${another})`,
    );
    return id;
  };
  await record(employee);
  const target = await record(other.employeeId);
  await tenantRows(
    db,
    t,
    sql`INSERT INTO succession_target_locks(tenant_id,target_kind,target_id)
  VALUES(${t},'position',${position}) ON CONFLICT DO NOTHING`,
  );
  const [row] = await tenantRows<{ revision: number }>(
    db,
    t,
    sql`SELECT revision FROM succession_records WHERE id=${target}`,
  );
  const edit = http(
    api,
    mine,
    t,
    '/api/tenant/succession/records/' + target,
    row!.revision,
    { backupType: 'deputy' },
    'PUT',
  );
  return party(edit, point(/auth_hold_tenant/));
}

async function offerScene(db: Db) {
  const w = await syncWorld(db, 'f783-' + uniqueSuffix());

  const t = w.tenant.id,
    hr = w.user.id;
  await w.timing({ enabled: false });
  const person = await w.departedIntern('合成重聘人员');
  const [link] = await tenantRows<{ id: string; r: number }>(
    db,
    t,
    sql`SELECT m.user_id id,m.revision r FROM permission_user_person_links l
  JOIN tenant_memberships m ON m.tenant_id=l.tenant_id AND m.user_id=l.user_id WHERE l.employee_id=${person.id}`,
  );
  const x = link!.id;
  const revoked = await unmember(db, t, x, link!.r);
  const draft = await w.social({ personalEmail: loginEmailOf(person.id) });
  const linked = await w.request('POST', '/' + draft.id + '/link-employee', {
    ifMatch: draft.revision,
    body: { employeeId: person.id },
  });
  expect(linked.status, await linked.clone().text()).toBe(200);
  const offer = await w.accepted({ id: draft.id, revision: draft.revision + 1 });
  expect(offer.syncStatus).toBeNull();
  await w.timing({ enabled: true, mode: 'on_accept_within_days', days: 90 });
  const now = OF_NOW;
  const api = await sessionApp(db, { clock: { now: now.getTime() } });
  const token = async (id: string) => (await plantSession(db, id, { createdAt: now.getTime() })).token;
  const admin = await token(hr);
  const after = /^update tenant_memberships /;

  const a = party(
    http(api, admin, t, '/api/tenant/offers/' + offer.id + '/sync', offer.revision),
    point(/auth_hold_tenant/, after),
  );
  const other = (await newTenant(db)).id;
  await member(db, other, x);
  await bootstrapTenantAdmin(db, { tenantId: other, userId: x }, cmd());
  const [m] = await tenantRows<{ r: number }>(
    db,
    other,
    sql`SELECT revision r FROM tenant_memberships WHERE user_id=${x}`,
  );
  const call = http(
    api,
    await token(x),
    other,
    '/api/tenant/permission/users/' + x,
    m!.r,
    { userType: 'external', businessIdentity: '合成顾问' },
    'PUT',
  );

  const b = party(call, point(/from tenant_memberships .*for update/, /tenant_lock_account/));
  return { a, b, t, x, bTenant: other, w, offer, employee: person.id, revoked, bRevision: m!.r };
}

const cases: Scenario[] = ['a', 'b', 'c', 'd'];
const orders = ['A', 'B'] as const;
it.runIf(testDbMode() === 'pg').each(cases.flatMap((name) => orders.map((first) => ({ name, first }))))(
  'AC-F783b-D1 $name 最后放行 $first，核对每方独有写入、台账、审计和失败方同键重提',
  async ({ name, first }) => {
    const { db } = database();
    const s = await scene(db, name);
    const before = await marks(db, s);
    const results = await race(db, s, first);
    const after = await marks(db, s);
    const tenants = [s.t, s.bTenant ?? s.t];
    for (const { side, p, result } of results) {
      if (p.pause.dead) {
        expect(after[side], side + ' 整笔回滚').toEqual(before[side]);
        const bothChannels = side === 'A' && (name === 'b' || name === 'c');
        expect(await receipts(db, tenants, p)).toEqual([0, 0, bothChannels ? 2 : 1]);
      } else {
        expect(after[side], side + ' 成功落地').not.toEqual(before[side]);
        expect((await receipts(db, tenants, p))[0]).toBe(1);
        if (result !== 'disabled') expect(result).toMatchObject({ status: 200 });
      }
    }
    const { side, p, result } = results.find((row) => row.p.pause.dead)!;
    const direct = side === 'A' && (name === 'a' || name === 'd');
    if (side === 'C' || (side === 'A' && name !== 'f')) await expectPlatformFailure(db, p.ledgerId);
    if (side !== 'C' && !direct) {
      expect
        .soft(await failures(db, side === 'B' && s.bTenant ? s.bTenant : s.t, p.id))
        .toEqual([expect.objectContaining({ outcome: 'business_failed', errorCode: '40P01', httpStatus: 409 })]);
    }
    const expected =
      name === 'f' && side === 'A'
        ? {
            code: 'CONFLICT',
            message: 'Offer 正被并发处理，请刷新后重试',
            details: { reason: 'OFFER_CONCURRENT_CONFLICT' },
          }
        : conflict;
    console.info('D1', name, first, side, typeof result === 'string' ? result : result.status);
    expect.soft(result).toEqual(direct ? '40P01' : { status: 409, error: expected });
    const retry = await p.call(p.id);
    if (side === 'B' && name !== 'f') {
      // C 方停用另一租户不撤销本租户的修改人，但接管已经改变变量版本。
      expect(retry).toMatchObject({ status: name === 'b' ? 403 : name === 'c' ? 409 : 401 });
      expect((await receipts(db, tenants, p))[0]).toBe(0);
    } else {
      if (direct) expect(retry).toBe('disabled');
      else expect(retry).toMatchObject({ status: 200 });
      expect((await receipts(db, tenants, p))[0]).toBe(1);
    }
  },
  120000,
);

// DEC-1577：A 是 HR 的 POST /api/tenant/offers/:id/sync 立即同步，B 是 X 在另一租户修改自己的外部身份。
// A 首次锁 X 就取 NO KEY UPDATE。先到者沿用持锁后的暂停点，后到者只在第一次取账号锁前暂停。
async function queueOnAccount(db: Db, { a, b, x }: Scene, first: 'A' | 'B') {
  const second = first === 'A' ? 'B' : 'A';
  const parties = { A: a, B: b };
  const holder = parties[first].pause;
  const lock = second === 'A' ? 'auth_hold_tenant(' : 'tenant_lock_account(';
  const waiter = point(second === 'A' ? /auth_hold_tenant\(/ : /tenant_lock_account\(/);
  const spy = intercept(db, { [first]: holder, [second]: waiter });
  const tasks: Promise<Result>[] = [];
  async function start(side: 'A' | 'B', pause: Point) {
    const p = parties[side];
    const task = who.run(side, () => p.call(p.id));
    tasks.push(task);
    await Promise.race([
      pause.at.ready,
      task.then((result) => {
        throw Error(side + ' 未到达暂停点 ' + JSON.stringify(result));
      }),
    ]);
  }
  try {
    await start(first, holder);
    await start(second, waiter);
    waiter.go.release();
    await vi.waitFor(
      async () => {
        const [edge] = rowsOf<{ query: string }>(
          await db.execute(sql`SELECT a.query FROM pg_stat_activity a
            JOIN pg_locks l ON l.pid=a.pid AND l.locktype='tuple' AND l.relation='users'::regclass
            JOIN users u ON u.ctid::text='('||l.page||','||l.tuple||')'
            WHERE a.pid=${waiter.pid} AND a.state='active' AND u.id=${x}
              AND ${holder.pid}::int=ANY(pg_blocking_pids(a.pid))`),
        );
        expect(edge?.query.toLowerCase()).toContain(lock);
      },
      { interval: 5, timeout: 5000 },
    );
    holder.go.release();
    expect(await Promise.all(tasks)).toEqual([{ status: 200 }, { status: 200 }]);
    expect([holder.dead, waiter.dead], '驱动层 40P01').toEqual([false, false]);
  } finally {
    holder.go.release();
    waiter.go.release();
    await Promise.allSettled(tasks);
    spy.mockRestore();
  }
}

it.runIf(testDbMode() === 'pg').each(orders)(
  'AC-F783b f HR 立即同步重聘 Offer 与 X 跨租户写入，%s 先锁账号，另一方排队后双方成功',
  async (first) => {
    const { db } = database();
    const s = await offerScene(db);
    const { w, offer, employee, t, x, bTenant } = s;
    await queueOnAccount(db, s, first);
    const saved = await w.read(offer.id);
    expect(saved).toMatchObject({ revision: offer.revision + 1, syncStatus: 'success', syncAttempts: 1 });
    expect((await w.entryOf(saved)).employeeId).toBe(employee);
    expect((await w.recordsOf(employee)).map((r) => r.kind)).toEqual(['hire', 'leave', 'rehire']);
    expect(await tenantRows(db, t, sql`SELECT status,revision FROM tenant_memberships WHERE user_id=${x}`)).toEqual([
      { status: 'active', revision: s.revoked.revision + 1 },
    ]);
    expect(
      await tenantRows(
        db,
        bTenant,
        sql`SELECT user_type,business_identity,revision FROM tenant_memberships WHERE user_id=${x}`,
      ),
    ).toEqual([{ user_type: 'external', business_identity: '合成顾问', revision: s.bRevision + 1 }]);

    // 立即同步还会记录关联业务的审计，只对各自入口的动作和对象精确计数。
    for (const [tenant, party, action, object] of [
      [t, s.a, 'offer.sync', offer.id],
      [bTenant, s.b, 'tenant_user.update', x],
    ] as const) {
      const [ledgers, , failed] = await receipts(db, [t, bTenant], party);
      expect({ ledgers, failed }).toEqual({ ledgers: 1, failed: 0 });
      expect(
        await tenantRows(
          db,
          tenant,
          sql`SELECT c.response_status,e.object_id FROM command_ledger c
          JOIN audit_events e USING (tenant_id,command_id)
          WHERE c.command_id=${party.id} AND e.action=${action}`,
        ),
      ).toEqual([{ response_status: 200, object_id: object }]);
    }
  },
  120000,
);
