/**
 * F-648 第 4 轮 P2-2（DEC-1188）：确认链接快照要跟住“360 人员 → 组织员工”的挂接版本，而不只是账号侧挂接。
 * 同一个确认人 A 被管理员在同步冲突里改挂到 B、再改挂回 A：账号侧挂接行始终没动，旧链接若只比账号 ID 与账号侧版本，
 * 改回 A 之后就“复活”，读到 A 当前范围内的候选；正确口径是旧链接永远空列表，改挂之后重新签发的新链接才有候选。
 * 360 端写 employee_id 的路径：同步冲突“挂接”（linkConflict）与同步新建人员；此外直接改库的写法也要被同一版本捕获。
 */
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { fullAccess, world360, type World360 } from './AC-360-support.js';
import { externalConfirmerScene, hire } from './support/f648-confirmer-scene.js';

const testDb = useTestDb();
const EMPTY_BODY = { items: [] };

type Scene = Awaited<ReturnType<typeof externalConfirmerScene>>;
type Link = Awaited<ReturnType<Scene['invite']>>;

/** 给员工 employeeId 造一条待处理的同步冲突，候选是 Ext；再按管理员的“挂接”处理它（与线上同一接口）。 */
async function rebindViaConflict(w: World360, s: Scene, employeeId: string) {
  await withTenant(w.db, w.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO survey360_sync_conflicts (tenant_id, employee_id, candidate_person_ids, matched_by)
      VALUES (${w.tenantId}::uuid, ${employeeId}::uuid, ARRAY[${s.ext.id}::uuid], ARRAY['email'])`),
  );
  const [conflict] = (
    await w.ok<{ items: { id: string; revision: number; employeeId: string }[] }>(
      w.request('GET', '/people/sync-conflicts'),
    )
  ).items.filter((c) => c.employeeId === employeeId);
  await w.ok(
    w.request('POST', `/people/sync-conflicts/${conflict!.id}/resolve`, {
      ifMatch: conflict!.revision,
      body: { action: 'link', personId: s.ext.id },
    }),
  );
}

const names = async (link: Link) => {
  const res = await link('GET', '/confirmation/candidates');
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return { text, items: (JSON.parse(text) as { items: { name: string }[] }).items.map((item) => item.name) };
};

describe('F-648 P2-2 改挂再改回：旧链接不复活', () => {
  it('同步冲突改挂 A→B→A：改挂前有效的链接永远空列表，改回后重新签发的新链接才有候选', async () => {
    const w = await world360(testDb().db, 'f648r1', { access: fullAccess() });
    const s = await externalConfirmerScene(w);
    await s.attach();
    await s.setSuperior(s.personOf(s.P1.id));
    const issued = await s.invite(s.P1.id);
    expect((await names(issued)).items, '前提：挂接后签发的链接按挂接账号范围给候选').toContain('同部门P1');

    const N = await hire(w, '改挂对象N', s.alpha.id);
    await rebindViaConflict(w, s, N.id);
    expect((await names(issued)).text, '改挂到 B 之后：旧链接是同形空列表').toBe(JSON.stringify(EMPTY_BODY));
    await rebindViaConflict(w, s, s.M.id);

    const revived = await names(issued);
    expect(JSON.parse(revived.text), '改回 A 之后：旧链接仍是空列表（不因账号侧挂接行没动而复活）').toEqual(EMPTY_BODY);
    expect(revived.text).not.toContain('同部门P1');

    w.setNow('2026-10-01T02:00:00Z');
    const reissued = await s.inviteNew('改回后新对象');
    expect((await names(reissued)).items, '改回之后重新签发的新链接按当前挂接账号的范围给候选').toContain('同部门P1');
    expect((await names(issued)).text, '新链接签发后旧链接仍是空列表').toBe(JSON.stringify(EMPTY_BODY));
  });

  it('改挂路径不止接口一条：直接改库把 employee_id 改成 B 再改回 A，旧链接同样不复活', async () => {
    const w = await world360(testDb().db, 'f648r2', { access: fullAccess() });
    const s = await externalConfirmerScene(w);
    await s.attach();
    await s.setSuperior(s.personOf(s.P1.id));
    const issued = await s.invite(s.P1.id);
    expect((await names(issued)).items).toContain('同部门P1');

    const N = await hire(w, '改挂对象N', s.alpha.id);
    const rebind = (employeeId: string) =>
      withTenant(w.db, w.tenantId, (tx) =>
        tx.execute(sql`UPDATE survey360_people SET employee_id = ${employeeId}::uuid WHERE id = ${s.ext.id}::uuid`),
      );
    await rebind(N.id);
    await rebind(s.M.id);

    const revived = await names(issued);
    expect(JSON.parse(revived.text), '直接写库改挂再改回：旧链接仍是空列表').toEqual(EMPTY_BODY);
    expect(revived.text).not.toContain('同部门P1');
  });

  it('对照：没有改挂时，同一条链接多次读取始终有候选（版本不因读取或普通编辑变化）', async () => {
    const w = await world360(testDb().db, 'f648r3', { access: fullAccess() });
    const s = await externalConfirmerScene(w);
    await s.attach();
    await s.setSuperior(s.personOf(s.P1.id));
    const issued = await s.invite(s.P1.id);
    const person = await w.ok<{ revision: number }>(w.request('GET', `/people/${s.ext.id}`));
    await w.ok(w.request('PUT', `/people/${s.ext.id}`, { ifMatch: person.revision, body: { position: '改个职务' } }));
    expect((await names(issued)).items, '改职务不是改挂：链接照常有候选').toContain('同部门P1');
    expect((await names(issued)).items).toContain('同部门P1');
  });
});
