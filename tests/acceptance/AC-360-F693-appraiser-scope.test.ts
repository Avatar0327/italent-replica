/**
 * F-693 确认链接“添加评价者”的 personId 分支按确认人数据范围过滤（DEC-1187，越权·后端）：
 * 范围外 personId 与不存在的 personId 响应逐字相同（状态码 + 响应体），两种情况都不写关系表、不写审计；范围内照常添加。
 * 复用 F-648 的确认人范围口径（confirmerCandidateFilter），只动 POST /confirmation/appraisers。
 */
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { fullAccess, world360, type World360 } from './AC-360-support.js';
import { loginEmailOf } from './AC-EMP-support.js';
import { hire } from './support/f648-confirmer-scene.js';

const testDb = useTestDb();

const rowsOf = <T>(result: unknown) => (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as T[];

/** 甲部门：确认人 M、对象 E、同事 P1（范围内）；乙部门：X（范围外，姓名带标记）。 */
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
  const q = await w.enableQuestionnaire(
    await w.keyBehavior({ self: 0, superior: 5, peer: 3, subordinate: 2, customer: 1 }),
  );
  const activity = await w.activity();
  const object = await w.object(activity.id, personOf(E.id), [q.id]);
  await w.ok(
    w.request('POST', `/activities/${activity.id}/objects/${object.id}/confirmation`, { ifMatch: 0, body: {} }),
    201,
  );
  const confirm = w.link(await w.token(activity.id, personOf(M.id), 'survey360.confirm_invitation'));
  const post = (body: object, key = randomUUID(), ifMatch = 1) =>
    confirm('POST', '/confirmation/appraisers', { ifMatch, idempotencyKey: key, body }); // 确认单创建后 revision 为 1
  const add = (personId: string, key = randomUUID()) => post({ personId, roleId: w.role('peer') }, key);
  // 手工录入客户；每次成功会推进确认单 revision，故取当前值
  const manual = async (person: object, key = randomUUID()) =>
    post({ person, roleId: w.role('customer') }, key, (await w.ok<{ revision: number }>(confirm('GET', ''))).revision);
  const emailOf = async (id: string) => (await w.ok<{ email: string }>(w.request('GET', `/people/${id}`))).email;
  return { M, E, P1, X, personOf, add, post, manual, emailOf };
}
const named = (n: string) => ({ name: n, email: `${randomUUID()}@example.com` });
const shape = async (res: Response) => ({ status: res.status, body: await res.text() });

/** 关系表与审计日志的当前行数：被拒的请求两者都不得增加。 */
async function writes(w: World360) {
  return withTenant(w.db, w.tenantId, async (tx) => {
    const [relations] = rowsOf<{ n: number }>(
      await tx.execute(sql`SELECT count(*)::int AS n FROM survey360_relations`),
    );
    const [audits] = rowsOf<{ n: number }>(await tx.execute(sql`SELECT count(*)::int AS n FROM audit_events`));
    return { relations: relations!.n, audits: audits!.n };
  });
}

/** 确认人 M 的范围只含甲部门（M、E、P1），与管理端人员维度口径一致。 */
const scopeOf = (personIds: string[]) => ({
  ...EMPTY_SCOPE,
  hasDataPermission: true,
  terms: [{ dimension: 'reporting' as const, orgIds: [], personIds }],
});

describe('F-693 确认链接添加评价者：personId 分支按确认人数据范围过滤', () => {
  it('范围外 personId 被拒，且与不存在的 personId 响应逐字相同；两种情况都零写入', async () => {
    const access = fullAccess();
    const w = await world360(testDb().db, 'f693a', { access });
    const s = await scene(w);
    access.scope = scopeOf([s.M.id, s.E.id, s.P1.id]);
    const before = await writes(w);

    const outside = await s.add(s.personOf(s.X.id));
    const outsideText = await outside.text();
    const missing = await s.add(randomUUID());
    const missingText = await missing.text();

    expect(outside.status, outsideText).toBe(404); // 与不存在同为 404，不是 409 版本冲突
    expect({ status: outside.status, body: outsideText }).toEqual({ status: missing.status, body: missingText });
    expect(outsideText).not.toContain('范围外X');
    expect(await writes(w), '被拒的请求不写关系表、不写审计').toEqual(before);
  });

  it('确认人范围为空：任何 personId 都与不存在同形被拒，零写入（fail-closed）', async () => {
    const access = fullAccess();
    const w = await world360(testDb().db, 'f693b', { access });
    const s = await scene(w);
    access.scope = EMPTY_SCOPE;
    const before = await writes(w);

    const missing = await s.add(randomUUID());
    const missingText = await missing.text();
    const inside = await s.add(s.personOf(s.P1.id));
    expect({ status: inside.status, body: await inside.text() }).toEqual({ status: missing.status, body: missingText });
    expect(missing.status).toBe(404);
    expect(await writes(w)).toEqual(before);
  });

  it('范围内 personId 照常添加成功：新增一条关系与审计', async () => {
    const access = fullAccess();
    const w = await world360(testDb().db, 'f693c', { access });
    const s = await scene(w);
    access.scope = scopeOf([s.M.id, s.E.id, s.P1.id]);
    const before = await writes(w);

    const res = await s.add(s.personOf(s.P1.id));
    const text = await res.text();
    expect(res.status, text).toBe(201);
    expect(JSON.parse(text)).toMatchObject({ appraiserPersonId: s.personOf(s.P1.id) });
    const after = await writes(w);
    expect(after.relations).toBe(before.relations + 1);
    expect(after.audits).toBeGreaterThan(before.audits);
  });

  // r1 P2-1 / r3 DEC-1361：手工录入的邮箱命中任何员工（范围内外都一样）统一拒绝，不解析员工范围
  it('手工录入邮箱命中任何员工（范围内 / 范围外 / 范围为空）同形拒绝，零写入；未命中才新建外部客户', async () => {
    const access = fullAccess();
    const w = await world360(testDb().db, 'f693d', { access });
    const s = await scene(w);
    access.scope = scopeOf([s.M.id, s.E.id, s.P1.id]);
    const before = await writes(w);

    const outside = await s.manual({ name: '范围外X', email: await s.emailOf(s.personOf(s.X.id)) });
    const inside = await s.manual({ name: '同部门P1', email: await s.emailOf(s.personOf(s.P1.id)) });
    const rejected = await shape(outside);
    expect(rejected.status).toBe(400);
    expect(rejected.body).toContain('内部员工请按人员选择添加');
    expect(await shape(inside), '范围内命中与范围外命中完全同形').toEqual(rejected);
    access.scope = EMPTY_SCOPE;
    const empty = await s.manual({ name: '空范围X', email: await s.emailOf(s.personOf(s.X.id)) });
    expect(await shape(empty), '范围为空时同形').toEqual(rejected);
    expect(await writes(w), '被拒的请求不写关系表、不写审计').toEqual(before);

    const customer = await s.manual(named('客户甲'));
    expect(customer.status, await customer.clone().text()).toBe(201);
  });

  // r4 P2-1：已在职、尚未同步到 360 的员工，登录邮箱同样按内部员工拒绝
  it('手工录入未同步员工的登录邮箱：与范围外员工邮箱同形 400，零写入', async () => {
    const access = fullAccess();
    const w = await world360(testDb().db, 'f693i', { access });
    const s = await scene(w);
    access.scope = scopeOf([s.M.id, s.E.id, s.P1.id]);
    const late = await hire(w, '未同步员工', (await w.session.org('丙部门', { establishedOn: '2025-01-01' })).id);
    const before = await writes(w);
    const rejected = await shape(await s.manual({ name: '范围外X', email: await s.emailOf(s.personOf(s.X.id)) }));
    const byLogin = await s.manual({ name: '未同步', email: loginEmailOf(late.id) });
    expect(await shape(byLogin)).toEqual(rejected);
    expect(await writes(w)).toEqual(before);
  });

  it('新建客户的上级在范围外与不存在同形（404），零写入；范围内上级成功', async () => {
    const access = fullAccess();
    const w = await world360(testDb().db, 'f693e', { access });
    const s = await scene(w);
    access.scope = scopeOf([s.M.id, s.E.id, s.P1.id]);
    const before = await writes(w);

    const outside = await s.manual({ ...named('客户乙'), superiorPersonId: s.personOf(s.X.id) });
    const missing = await s.manual({ ...named('客户乙'), superiorPersonId: randomUUID() });
    expect(missing.status).toBe(404);
    expect(await shape(outside)).toEqual(await shape(missing));
    expect(await writes(w)).toEqual(before);

    const inside = await s.manual({ ...named('客户丙'), superiorPersonId: s.personOf(s.P1.id) });
    expect(inside.status, await inside.clone().text()).toBe(201);
    access.scope = EMPTY_SCOPE; // 没有员工范围也能新建外部客户（P2-4：员工查看权只对员工分支生效）
    const bare = await s.manual(named('客户丁'));
    expect(bare.status, await bare.clone().text()).toBe(201);
  });

  // r1 P2-2：命令台账命中后仍按当前范围复核结果对象
  it('撤权后同键重放被拒（与新命令同形）；仍有权限时同键重放返回原回执', async () => {
    const access = fullAccess();
    const w = await world360(testDb().db, 'f693f', { access });
    const s = await scene(w);
    access.scope = scopeOf([s.M.id, s.E.id, s.P1.id]);
    const key = randomUUID();
    const first = await s.add(s.personOf(s.P1.id), key);
    const firstText = await first.text();
    expect(first.status, firstText).toBe(201);
    const again = await s.add(s.personOf(s.P1.id), key);
    expect({ status: again.status, body: await again.json() }).toEqual({ status: 201, body: JSON.parse(firstText) });

    const before = await writes(w);
    access.scope = EMPTY_SCOPE;
    const replay = await s.add(s.personOf(s.P1.id), key);
    const fresh = await s.post({ personId: s.personOf(s.P1.id), roleId: w.role('peer') }, randomUUID(), 2);
    expect(replay.status, '撤权后原键重放不得再给原成功回执').toBe(404);
    expect(await shape(replay)).toEqual(await shape(fresh));
    expect(await writes(w)).toEqual(before);
  });
});
