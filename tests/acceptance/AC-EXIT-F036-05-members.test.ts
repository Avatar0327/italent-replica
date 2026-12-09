/**
 * AC-EXIT-F036-05（F-641 第 5 轮，DEC-1147、F-036 设计 §6.4）：历史 REBUILD_REQUIRED 的读侧投影只取决于
 * “失败当时纳入的拦路成员”与“读者当前权限”，与失败之后的数据变化无关。
 *  ① P2-7：两组历史尝试分别有 1000 / 1001 条拦路项，读者一条都看不到；失败后两组各新增一条读者看得见的窗口内草稿
 *     （不重试、权限不变）。新草稿不是原尝试的成员：详情、离职详情、离职列表、生效待办四处都不给原因，且两组逐字相同
 *     ——读者不能借此分辨历史拦路集合是否超过 1000 条。
 *  ② P2-4：唯一可见的第 1001 条草稿（样本外）失败后被改到原窗口之外，读者仍有权读它：它仍是原尝试的成员，
 *     四处仍给 REBUILD_REQUIRED。
 */
import './support/exit-gate-enforced.js';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { corresponding, lateLeaveScene } from './AC-EXIT-F036-05-support.js';

const database = useTestDb();
const EMP = '/api/tenant/employment';
type Scene = Awaited<ReturnType<typeof lateLeaveScene>>;
type Activation = { activation?: { failureReason?: string | null; reason?: string | null } | null };

/** 全范围办理时窗口内共 total 条拦路项，全在调入部门（读者范围外）；办理后读者的范围收窄为只含调出部门。 */
async function hiddenScene(label: string, total: number) {
  const x = await lateLeaveScene(database().db, `f641m-${label}`, 'hidden', '2026-10-08');
  await x.seed(x.draft!.id, total - 1, x.s.to);
  await x.approve();
  x.restrict(x.s.from);
  return x;
}

/** 受限读者的四个公开出口：通用详情、离职详情、离职列表、生效待办（完整状态码与响应体）。 */
async function outputs(x: Scene) {
  const { generic, exit } = await x.reads();
  const list = await x.read(`${EMP}/exits?view=all`);
  const todos = await x.activationTodos();
  return { generic, exit, list, todos: { status: todos.status, body: todos.body as unknown } };
}

function reasons(shown: Awaited<ReturnType<typeof outputs>>, leave: string) {
  const reasonOf = ({ activation }: Activation) => activation?.failureReason ?? activation?.reason ?? null;
  const rows = (body: unknown) => (body as { items: ({ id: string } & Activation)[] }).items;
  return {
    generic: reasonOf(shown.generic.body as Activation),
    exit: reasonOf(shown.exit.body as Activation),
    list: rows(shown.list.body)
      .filter((item) => item.id === leave)
      .map(reasonOf),
    todos: rows(shown.todos.body)
      .filter((item) => item.id === leave)
      .map(reasonOf),
  };
}

/** 两套夹具的随机标识按事先对应的名字换成占位（未映射的 UUID 让用例失败），租户标签与审批编号另行占位。 */
const normalized = (x: Scene, label: string, late: string, value: unknown) =>
  JSON.parse(
    JSON.stringify(corresponding(x, [late, '<late>'], [x.draft!.id, '<draft>'])(value))
      .split(label)
      .join('<label>')
      .replace(/APV_[0-9a-f]{32}/g, 'APV_<n>')
      .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<time>'),
  ) as unknown;

describe('AC-EXIT-F036-05 历史失败原因按失败当时的成员投影（F-641 第 5 轮 P2-7 / P2-4）', () => {
  it('P2-7：1000 / 1001 条全不可见，失败后各加一条可见的窗口内草稿：四处都不给原因，两组逐字相同', async () => {
    const small = await hiddenScene('small', 1000);
    const large = await hiddenScene('large', 1001);
    const [smallAttempt] = await small.failures();
    const [largeAttempt] = await large.failures();
    expect(smallAttempt).toMatchObject({ reason: 'REBUILD_REQUIRED', detail: { truncated: false } });
    expect(largeAttempt).toMatchObject({ reason: 'REBUILD_REQUIRED', detail: { truncated: true } });
    // 失败之后：同一读者看得见的窗口内新草稿（计划日 10-09，调出部门）；不重试、权限不变
    const add = (x: Scene) =>
      x.w.application(x.ids.employee, { departmentId: x.s.from }, { effectiveDate: '2026-10-09' });
    const smallLate = await add(small);
    const largeLate = await add(large);
    expect((await small.read(`${EMP}/businesses/${smallLate.id}`)).status).toBe(200);
    expect((await large.read(`${EMP}/businesses/${largeLate.id}`)).status).toBe(200);

    const smallShown = await outputs(small);
    const largeShown = await outputs(large);
    const none = { generic: null, exit: null, list: [null], todos: [null] };
    expect(reasons(smallShown, small.ids.leave)).toEqual(none);
    expect(reasons(largeShown, large.ids.leave)).toEqual(none);
    expect(normalized(large, 'f641m-large', largeLate.id, largeShown)).toEqual(
      normalized(small, 'f641m-small', smallLate.id, smallShown),
    );
  }, 600_000);

  it('P2-4：样本外唯一可见的第 1001 条草稿改到原窗口之外、读者仍有权读：四处仍给 REBUILD_REQUIRED', async () => {
    const x = await lateLeaveScene(database().db, 'f641m-moved', 'hidden', '2026-10-08');
    await x.seed(x.draft!.id, 999, x.s.to);
    const outside = await x.w.application(x.ids.employee, { departmentId: x.s.from }, { effectiveDate: '2026-10-09' });
    await x.approve();
    const [attempt] = await x.failures();
    const detail = attempt!.detail as { truncated: boolean; blockers: { id: string }[] };
    expect(detail.truncated).toBe(true);
    expect(detail.blockers.map((blocker) => blocker.id)).not.toContain(outside.id);
    // 失败之后把它改到原窗口 [10-06, 10-10) 之外；离职失败尝试不变，读者范围仍含它的部门
    const draft = await x.w.business(outside.id);
    await x.w.json(
      await x.w.request(x.ids.hr, 'PATCH', `${EMP}/businesses/${outside.id}`, {
        ifMatch: draft.revision,
        body: { effectiveDate: '2026-10-20', fields: {} },
      }),
    );
    expect(await x.w.business(outside.id)).toMatchObject({ effectiveDate: '2026-10-20' });
    expect(await x.failures()).toEqual([attempt]);
    x.restrict(x.s.from);
    expect((await x.read(`${EMP}/businesses/${outside.id}`)).status).toBe(200);
    const shown = await outputs(x);
    expect(reasons(shown, x.ids.leave)).toEqual({
      generic: 'REBUILD_REQUIRED',
      exit: 'REBUILD_REQUIRED',
      list: ['REBUILD_REQUIRED'],
      todos: ['REBUILD_REQUIRED'],
    });
  }, 600_000);
});
