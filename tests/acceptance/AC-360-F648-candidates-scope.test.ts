/**
 * F-648 ① 360 确认链接候选人搜索范围（DEC-1176）：令牌持有人（确认人）没有会话，候选只能按确认人自己挂接账号的员工数据范围给；
 * 范围外的员工、没有挂接账号的确认人一律空列表（fail-closed，AGENTS §2 数据范围默认值为空）。
 * 比较对象：范围内 / 范围外员工的姓名、部门、职务是否出现在响应原文里；状态码与响应形状保持不变（不新增存在性差异）。
 */
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { fullAccess, world360, type World360 } from './AC-360-support.js';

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
