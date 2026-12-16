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
  const q = await w.enableQuestionnaire(await w.keyBehavior());
  const activity = await w.activity();
  const object = await w.object(activity.id, personOf(E.id), [q.id]);
  await w.ok(
    w.request('POST', `/activities/${activity.id}/objects/${object.id}/confirmation`, { ifMatch: 0, body: {} }),
    201,
  );
  const confirm = w.link(await w.token(activity.id, personOf(M.id), 'survey360.confirm_invitation'));
  const add = (personId: string) =>
    confirm('POST', '/confirmation/appraisers', {
      ifMatch: 1, // 确认单创建后 revision 为 1
      idempotencyKey: randomUUID(),
      body: { personId, roleId: w.role('peer') },
    });
  return { M, E, P1, X, personOf, add };
}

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
});
