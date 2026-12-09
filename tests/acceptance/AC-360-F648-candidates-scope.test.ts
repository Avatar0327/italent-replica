/**
 * F-648 ① 360 确认链接候选人搜索范围（DEC-1176）：令牌持有人（确认人）没有会话，候选只能按确认人自己挂接账号的员工数据范围给；
 * 范围外的员工、没有挂接账号的确认人一律空列表（fail-closed，AGENTS §2 数据范围默认值为空）。
 * 比较对象：范围内 / 范围外员工的姓名、部门、职务是否出现在响应原文里；状态码与响应形状保持不变（不新增存在性差异）。
 */
import { revokeMembership, setUserStatus, sql, withTenant, type Db } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { loginEmailOf } from './AC-EMP-support.js';
import { fullAccess, type PersonView, world360, type World360 } from './AC-360-support.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import type { SQL } from 'drizzle-orm';

const testDb = useTestDb();

interface Candidates {
  items: { id: string; name: string; department: string | null; position: string | null; avatar: null }[];
}

async function hire(w: World360, name: string, orgId: string, managerId?: string) {
  const employee = await w.session.employee(name);
  await w.session.business(
    employee.id,
    {
      kind: 'hire',
      mode: 'direct',
      effectiveDate: '2025-01-01',
      fields: { departmentId: orgId, ...(managerId ? { directManagerId: managerId } : {}) },
    },
    employee.revision,
  );
  return employee;
}

/** 甲部门：确认人 M（评价对象 E 的上级）、同事 P1；乙部门：与本单无关的 X（姓名带标记便于在原文里找）。 */
async function scene(w: World360) {
  const alpha = await w.session.org('甲部门', { establishedOn: '2025-01-01' });
  const beta = await w.session.org('乙部门', { establishedOn: '2025-01-01' });
  const M = await hire(w, '确认人M', alpha.id);
  const E = await hire(w, '对象E', alpha.id, M.id);
  const P1 = await hire(w, '同部门P1', alpha.id, M.id);
  const X = await hire(w, '范围外X', beta.id);
  const sync = await w.ok<{ created: { personId: string; employeeId: string }[] }>(
    w.request('POST', '/people/sync', { body: {} }),
  );
  const personOf = (id: string) => sync.created.find((c) => c.employeeId === id)!.personId;
  const q = await w.enableQuestionnaire(await w.keyBehavior());
  const activity = await w.activity();
  const object = await w.object(activity.id, personOf(E.id), [q.id]);
  await w.ok(
    w.request('POST', `/activities/${activity.id}/objects/${object.id}/confirmation`, { ifMatch: 0, body: {} }),
    201,
  );
  const confirm = w.link(await w.token(activity.id, personOf(M.id), 'survey360.confirm_invitation'));
  return { alpha, beta, M, E, P1, X, personOf, activity, object, confirm };
}

/** 人员维度范围（与管理端 personFilter 同一列口径：只按员工编号判定）。 */
const scopeOf = (personIds: string[]) => ({
  ...EMPTY_SCOPE,
  hasDataPermission: true,
  terms: [{ dimension: 'reporting' as const, orgIds: [], personIds }],
});

/** M 的员工账号上绑定的用户（hire 建档时自动绑定，DEC-128）：这里只确认夹具前提成立。 */
async function boundUsers(w: World360, employeeId: string) {
  const result = await withTenant(w.db, w.tenantId, (tx) =>
    tx.execute(sql`SELECT user_id FROM permission_user_person_links WHERE employee_id = ${employeeId}::uuid`),
  );
  return (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as { user_id: string }[];
}

describe('F-648 ① 确认链接候选人搜索按确认人数据范围收窄', () => {
  it('范围外员工（乙部门 X）不出现在候选里：响应原文不含其姓名、部门', async () => {
    const access = fullAccess();
    const w = await world360(testDb().db, 'f648a', { access });
    const s = await scene(w);
    expect(await boundUsers(w, s.M.id), '夹具前提：确认人 M 有绑定账号').toHaveLength(1);
    access.scope = scopeOf([s.M.id, s.E.id, s.P1.id]);

    const res = await s.confirm('GET', '/confirmation/candidates');
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const body = JSON.parse(text) as Candidates;
    // 范围内的同事仍可选（功能不回退）
    expect(body.items.map((item) => item.name)).toContain('同部门P1');
    // 越权判据：范围外员工的姓名 / 部门不得出现在响应原文
    expect(text).not.toContain('范围外X');
    expect(text).not.toContain('乙部门');
  });

  it('确认人范围为空：候选为空列表，状态码与响应形状不变（不暴露存在性）', async () => {
    const access = fullAccess();
    const w = await world360(testDb().db, 'f648b', { access });
    const s = await scene(w);
    access.scope = EMPTY_SCOPE;

    const res = await s.confirm('GET', '/confirmation/candidates');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [] });
    // 关键词命中范围外的人也不能借 q 探测：同样是空列表
    const probe = await s.confirm('GET', `/confirmation/candidates?q=${encodeURIComponent('范围外')}`);
    expect(probe.status).toBe(200);
    expect(await probe.json()).toEqual({ items: [] });
  });

  it('确认人员工没有绑定账号：fail-closed，候选为空列表（不退回全租户）', async () => {
    const w = await world360(testDb().db, 'f648c');
    const s = await scene(w);
    await withTenant(w.db, w.tenantId, (tx) =>
      tx.execute(sql`DELETE FROM permission_user_person_links WHERE employee_id = ${s.M.id}::uuid`),
    );

    const res = await s.confirm('GET', '/confirmation/candidates');
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(JSON.parse(text)).toEqual({ items: [] });
    expect(text).not.toContain('范围外X');
  });

  it('对照：链接无效 / 已失效仍是同一 404（本改动不改存在性口径）', async () => {
    const w = await world360(testDb().db, 'f648d');
    const s = await scene(w);
    const bogus = w.link('not-a-real-token');
    expect((await bogus('GET', '/confirmation/candidates')).status).toBe(404);
    expect(s.confirm).toBeTypeOf('function');
  });
});

const rowsOf = <T>(result: unknown) => (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as T[];

/** 确认人 M 绑定的用户及其当前 revision（成员关系 / 账号状态的撤销命令要带）。 */
async function accountOf(w: World360, employeeId: string) {
  const [bound] = await boundUsers(w, employeeId);
  const userId = bound!.user_id;
  const [membership] = rowsOf<{ revision: number }>(
    await withTenant(w.db, w.tenantId, (tx) =>
      tx.execute(
        sql`SELECT revision FROM tenant_memberships WHERE tenant_id = ${w.tenantId} AND user_id = ${userId}::uuid`,
      ),
    ),
  );
  const [user] = rowsOf<{ revision: number }>(
    await w.db.execute(sql`SELECT revision FROM users WHERE id = ${userId}::uuid`),
  );
  return { userId, membershipRevision: Number(membership!.revision), userRevision: Number(user!.revision) };
}

const EMPTY_BODY = { items: [] };

describe('F-648 P2-1 确认人账号停用 / 移出租户后，同一旧链接不再给候选', () => {
  it('移出租户（成员关系撤销）：撤销前同一链接有候选，撤销后同一链接是同形空列表', async () => {
    const w = await world360(testDb().db, 'f648e', { access: fullAccess() });
    const s = await scene(w);
    const before = await s.confirm('GET', '/confirmation/candidates');
    expect((await before.json()) as Candidates).toMatchObject({ items: expect.arrayContaining([expect.anything()]) });

    const account = await accountOf(w, s.M.id);
    await revokeMembership(
      w.db,
      { tenantId: w.tenantId, userId: account.userId, expectedRevision: account.membershipRevision },
      cmd(),
    );

    const res = await s.confirm('GET', '/confirmation/candidates');
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(JSON.parse(text)).toEqual(EMPTY_BODY);
    expect(text).not.toContain('同部门P1');
    expect(text).not.toContain('范围外X');
  });

  it('账号被停用：同一链接同样是同形空列表', async () => {
    const w = await world360(testDb().db, 'f648f', { access: fullAccess() });
    const s = await scene(w);
    expect((await (await s.confirm('GET', '/confirmation/candidates')).json()) as Candidates).not.toEqual(EMPTY_BODY);

    const account = await accountOf(w, s.M.id);
    await setUserStatus(
      w.db,
      { userId: account.userId, status: 'disabled', expectedRevision: account.userRevision },
      cmd(),
    );

    const res = await s.confirm('GET', '/confirmation/candidates');
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(JSON.parse(text)).toEqual(EMPTY_BODY);
    expect(text).not.toContain('同部门P1');
  });
});

describe('F-648 P2-2 旧链接不继承“链接发出之后才挂接”的账号范围', () => {
  /** 确认人 Ext 先是外部人员（邮箱与尚未同步的员工 M 相同）；对象 E 的上级指向 Ext，确认链接发给 Ext。 */
  async function externalConfirmerScene(w: World360) {
    const alpha = await w.session.org('甲部门', { establishedOn: '2025-01-01' });
    const M = await hire(w, '确认人M', alpha.id);
    const E = await hire(w, '对象E', alpha.id, M.id);
    const P1 = await hire(w, '同部门P1', alpha.id, M.id);
    const ext = await w.ok<PersonView>(
      w.request('POST', '/people', { ifMatch: 0, body: { name: '外部确认人', email: loginEmailOf(M.id) } }),
      201,
    );
    const sync = await w.ok<{ created: { personId: string; employeeId: string }[] }>(
      w.request('POST', '/people/sync', { body: {} }),
    );
    const pending = await w.ok<{ items: { employeeId: string }[] }>(w.request('GET', '/people/sync-conflicts'));
    expect(
      pending.items.map((c) => c.employeeId),
      '前提：M 与外部人员同邮箱，等待管理员确认挂接',
    ).toEqual([M.id]);
    const personOf = (id: string) => sync.created.find((c) => c.employeeId === id)!.personId;
    const setSuperior = async (personId: string) => {
      const target = await w.ok<PersonView>(w.request('GET', `/people/${personId}`));
      await w.ok(
        w.request('PUT', `/people/${personId}`, { ifMatch: target.revision, body: { superiorPersonId: ext.id } }),
      );
    };
    await setSuperior(personOf(E.id));
    const q = await w.enableQuestionnaire(await w.keyBehavior());
    const activity = await w.activity();
    const invite = async (employeeId: string) => {
      const object = await w.object(activity.id, personOf(employeeId), [q.id]);
      await w.ok(
        w.request('POST', `/activities/${activity.id}/objects/${object.id}/confirmation`, { ifMatch: 0, body: {} }),
        201,
      );
      return w.link(await w.token(activity.id, ext.id, 'survey360.confirm_invitation'));
    };
    const oldLink = await invite(E.id);
    const attach = async () => {
      const [conflict] = (
        await w.ok<{ items: { id: string; revision: number }[] }>(w.request('GET', '/people/sync-conflicts'))
      ).items;
      await w.ok(
        w.request('POST', `/people/sync-conflicts/${conflict!.id}/resolve`, {
          ifMatch: conflict!.revision,
          body: { action: 'link', personId: ext.id },
        }),
      );
    };
    return { M, P1, ext, personOf, setSuperior, invite, oldLink, attach };
  }

  it('挂接前发出的旧链接：挂接后仍是同形空列表；挂接后新发的链接才给候选', async () => {
    const w = await world360(testDb().db, 'f648g', { access: fullAccess() });
    const s = await externalConfirmerScene(w);
    const beforeAttach = await s.oldLink('GET', '/confirmation/candidates');
    expect(await beforeAttach.json(), '挂接前：外部人员没有账号，空列表').toEqual(EMPTY_BODY);

    await s.attach();

    const stale = await s.oldLink('GET', '/confirmation/candidates');
    const text = await stale.text();
    expect(stale.status, text).toBe(200);
    expect(JSON.parse(text), '旧链接不能继承后来挂接的账号范围').toEqual(EMPTY_BODY);
    expect(text).not.toContain('同部门P1');

    // 合法路径：挂接之后新对象的确认链接，按挂接后的账号范围给候选
    await s.setSuperior(s.personOf(s.P1.id));
    const fresh = await s.invite(s.P1.id);
    const res = await fresh('GET', '/confirmation/candidates');
    const body = (await res.json()) as Candidates;
    expect(res.status).toBe(200);
    expect(body.items.map((item) => item.name)).toContain('同部门P1');
  });

  // 第 3 轮（审查第 2 轮 P2-2）：链接发出与挂接的先后不能靠“日志时间晚于链接时间”一种证据判断；
  // 下面三种库状态里，旧链接都拿不到“发出之后才挂接”的账号范围（SQL 摆状态，等价于对应的并发 / 缺日志现场）。
  const staleAfter =
    (
      label: string,
      arrange: (w: World360, s: Awaited<ReturnType<typeof externalConfirmerScene>>) => Promise<unknown>,
      viaApi = true,
    ) =>
    async () => {
      const w = await world360(testDb().db, label, { access: fullAccess() });
      const s = await externalConfirmerScene(w);
      if (viaApi) await s.attach();
      await arrange(w, s);
      const res = await s.oldLink('GET', '/confirmation/candidates');
      const text = await res.text();
      expect(res.status, text).toBe(200);
      expect(JSON.parse(text), '证据不全或晚于链接：旧链接不继承后来挂接的账号范围').toEqual(EMPTY_BODY);
      expect(text).not.toContain('同部门P1');
    };
  const setLinkCreatedAt = (w: World360, personId: string, at: SQL) =>
    withTenant(w.db, w.tenantId, (tx) =>
      tx.execute(sql`UPDATE survey360_links SET created_at = ${at} WHERE person_id = ${personId}::uuid`),
    );
  const lastLogAt = (personId: string) =>
    sql`(SELECT max(created_at) FROM survey360_person_link_logs WHERE person_id = ${personId}::uuid)`;

  it(
    '并发：挂接事务先开始、后提交（日志时间早于链接时间）',
    staleAfter('f648j', (w, s) => setLinkCreatedAt(w, s.ext.id, sql`${lastLogAt(s.ext.id)} + interval '1 second'`)),
  );

  it(
    '同一时刻：日志时间与链接时间相等',
    staleAfter('f648k', (w, s) => setLinkCreatedAt(w, s.ext.id, lastLogAt(s.ext.id))),
  );

  it(
    '日志缺失：员工已挂在人员上，却没有任何对应的挂接日志',
    staleAfter(
      'f648l',
      (w, s) =>
        withTenant(w.db, w.tenantId, (tx) =>
          tx.execute(sql`UPDATE survey360_people SET employee_id = ${s.M.id}::uuid WHERE id = ${s.ext.id}::uuid`),
        ),
      false,
    ),
  );

  describe('第 3 轮 P2-4 各种“没有候选”的情形：状态、响应原文、查询次数逐项相同', () => {
    /** 数 db 上经 execute 发出的语句条数（含事务内、保存点内）；只在 GET 前后取差，夹具造数不计。 */
    function counted(db: Db) {
      let count = 0;
      const wrap = <T extends object>(target: T): T =>
        new Proxy(target, {
          get(obj, key) {
            const value = Reflect.get(obj, key, obj);
            if (typeof value !== 'function') return value;
            if (key === 'transaction')
              return (run: (inner: object) => unknown, ...rest: unknown[]) =>
                value.call(obj, (inner: object) => run(wrap(inner)), ...rest);
            if (key !== 'execute') return value.bind(obj);
            return (...args: unknown[]) => {
              count += 1;
              return value.apply(obj, args);
            };
          },
        });
      return { db: wrap(db), count: () => count };
    }

    type Probe = { name: string; status: number; text: string; queries: number };

    async function probe(
      name: string,
      label: string,
      arrange: (
        w: World360,
        s: Awaited<ReturnType<typeof scene>>,
        access: ReturnType<typeof fullAccess>,
      ) => Promise<unknown>,
    ): Promise<Probe> {
      const counter = counted(testDb().db);
      const access = fullAccess();
      const w = await world360(counter.db, label, { access });
      const s = await scene(w);
      await arrange(w, s, access);
      const before = counter.count();
      const res = await s.confirm('GET', '/confirmation/candidates');
      return { name, status: res.status, text: await res.text(), queries: counter.count() - before };
    }

    const emptyScope = async (_w: World360, _s: unknown, access: ReturnType<typeof fullAccess>) => {
      access.scope = EMPTY_SCOPE;
    };

    it('无账号 / 移出租户 / 账号停用 / 范围为空：同状态、同原文、同查询次数', async () => {
      const probes = [
        await probe('无账号', 'f648p4a', (w, s) =>
          withTenant(w.db, w.tenantId, (tx) =>
            tx.execute(sql`DELETE FROM permission_user_person_links WHERE employee_id = ${s.M.id}::uuid`),
          ),
        ),
        await probe('移出租户', 'f648p4b', async (w, s) => {
          const account = await accountOf(w, s.M.id);
          await revokeMembership(
            w.db,
            { tenantId: w.tenantId, userId: account.userId, expectedRevision: account.membershipRevision },
            cmd(),
          );
        }),
        await probe('账号停用', 'f648p4c', async (w, s) => {
          const account = await accountOf(w, s.M.id);
          await setUserStatus(
            w.db,
            { userId: account.userId, status: 'disabled', expectedRevision: account.userRevision },
            cmd(),
          );
        }),
        await probe('范围为空', 'f648p4d', emptyScope),
      ];
      for (const p of probes) {
        expect(p.status, p.name).toBe(200);
        expect(p.text, p.name).toBe(probes[0]!.text);
      }
      expect(JSON.parse(probes[0]!.text)).toEqual(EMPTY_BODY);
      expect(
        probes.map((p) => `${p.name}:${p.queries}`),
        '各情形走同一条查询路径：语句条数必须相同',
      ).toEqual(probes.map((p) => `${p.name}:${probes[0]!.queries}`));
    });

    it('链接发出后才挂接的旧链接与范围为空的情形：同状态、同原文、同查询次数', async () => {
      const reference = await probe('范围为空', 'f648p4e', emptyScope);
      const counter = counted(testDb().db);
      const w = await world360(counter.db, 'f648p4f', { access: fullAccess() });
      const s = await externalConfirmerScene(w);
      await s.attach();
      const before = counter.count();
      const res = await s.oldLink('GET', '/confirmation/candidates');
      const text = await res.text();
      expect(res.status).toBe(reference.status);
      expect(text).toBe(reference.text);
      expect(counter.count() - before, '晚挂接与范围为空走同一条查询路径').toBe(reference.queries);
    });
  });
});

describe('F-648 P2-3 “创建人=本人”范围与员工列表同口径', () => {
  it('范围只含“我创建的员工”：本人创建的候选保留，他人创建的排除', async () => {
    const access = fullAccess();
    const w = await world360(testDb().db, 'f648h', { access });
    const alpha = await w.session.org('甲部门', { establishedOn: '2025-01-01' });
    const M = await hire(w, '确认人M', alpha.id);
    const E = await hire(w, '对象E', alpha.id, M.id);
    await hire(w, '他人创建P1', alpha.id, M.id);
    // 确认人 M 的账号亲自建档的员工（创建人 = M 的用户）
    const mUser = (await boundUsers(w, M.id))[0]!.user_id;
    const own = await tenantApi(w.db, { clock: () => new Date('2026-10-01T01:00:00Z') }).request(
      'POST',
      '/api/tenant/employment/employees',
      { ifMatch: 0, body: { name: '本人创建Q', code: `EMP_${Date.now()}` }, user: mUser, tenant: w.tenantId },
    );
    expect(own.status, await own.clone().text()).toBe(201);
    const Q = (await own.json()) as { id: string; revision: number };
    await w.session.business(
      Q.id,
      { kind: 'hire', mode: 'direct', effectiveDate: '2025-01-01', fields: { departmentId: alpha.id } },
      Q.revision,
    );
    const sync = await w.ok<{ created: { personId: string; employeeId: string }[] }>(
      w.request('POST', '/people/sync', { body: {} }),
    );
    const personOf = (id: string) => sync.created.find((c) => c.employeeId === id)!.personId;
    const q = await w.enableQuestionnaire(await w.keyBehavior());
    const activity = await w.activity();
    const object = await w.object(activity.id, personOf(E.id), [q.id]);
    await w.ok(
      w.request('POST', `/activities/${activity.id}/objects/${object.id}/confirmation`, { ifMatch: 0, body: {} }),
      201,
    );
    const confirm = w.link(await w.token(activity.id, personOf(M.id), 'survey360.confirm_invitation'));
    access.scope = {
      ...EMPTY_SCOPE,
      hasDataPermission: true,
      terms: [{ dimension: 'using_user' as const, orgIds: [], personIds: [], creatorId: mUser }],
    };

    const res = await confirm('GET', '/confirmation/candidates');
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect((JSON.parse(text) as Candidates).items.map((item) => item.name)).toEqual(['本人创建Q']);
    expect(text).not.toContain('他人创建P1');
  });
});

describe('F-648 P2-4 非空范围下“范围外员工存在”与“员工不存在”逐字相同', () => {
  it('范围外姓名、范围内无此人的关键词：状态与响应原文相同', async () => {
    const access = fullAccess();
    const w = await world360(testDb().db, 'f648i', { access });
    const s = await scene(w);
    access.scope = scopeOf([s.M.id, s.E.id, s.P1.id]);

    const outOfScope = await s.confirm('GET', `/confirmation/candidates?q=${encodeURIComponent('范围外X')}`);
    const missing = await s.confirm('GET', `/confirmation/candidates?q=${encodeURIComponent('根本没有此人')}`);
    const [a, b] = [await outOfScope.text(), await missing.text()];
    expect(outOfScope.status).toBe(200);
    expect(missing.status).toBe(200);
    expect(a).toBe(b);
    expect(JSON.parse(a)).toEqual(EMPTY_BODY);
  });
});
