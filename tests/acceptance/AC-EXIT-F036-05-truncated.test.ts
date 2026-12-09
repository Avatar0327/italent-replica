/**
 * AC-EXIT-F036-05（F-641 第 4 轮，DEC-1147、F-036 设计 §6.4）：落地检查被截断（truncated）时的历史失败原因读侧投影。
 * 办理人（全范围）执行迟到离职时窗口里有 1001 条拦路项，失败明细只保存前 1000 条并标 truncated；
 * 之后一名只能看到第 1001 条（样本外）的受限读者读取：
 *  ① 详情、列表行、生效待办都应给 REBUILD_REQUIRED——他当前确有一条看得见的拦路项，样本只是截断了；
 *  ② 对照：同一受限读者一条拦路项都看不到（1001 条全在范围外），三处都不给原因；
 *  ③ 范围被清空的读者，截断与否都不给原因。
 */
import './support/exit-gate-enforced.js';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { lateLeaveScene } from './AC-EXIT-F036-05-support.js';

const database = useTestDb();
type Scene = Awaited<ReturnType<typeof lateLeaveScene>>;

/**
 * 全范围办理时窗口内共 1001 条拦路项，排序键 (计划日, id)：1000 条在调入部门、计划日 10-08（排在前，进样本）；
 * visibleLast 时再加 1 条调出部门、计划日 10-09 的草稿（排第 1001，落在被截掉的样本外）；
 * 否则改为 1001 条全在调入部门。办理之后，读者的范围收窄为只含调出部门。
 */
async function truncatedScene(label: string, visibleLast: boolean) {
  const x = await lateLeaveScene(database().db, `f641t-${label}`, 'hidden', '2026-10-08');
  await x.seed(x.draft!.id, visibleLast ? 999 : 1000, x.s.to);
  const outside = visibleLast
    ? await x.w.application(x.ids.employee, { departmentId: x.s.from }, { effectiveDate: '2026-10-09' })
    : undefined;
  await x.approve();
  x.restrict(x.s.from);
  return { x, outside };
}

async function reasons(x: Scene) {
  type Activation = { activation?: { failureReason?: string | null; reason?: string | null } | null };
  const reasonOf = ({ activation }: Activation) => activation?.failureReason ?? activation?.reason ?? null;
  const { generic, exit } = await x.reads();
  const todos = await x.activationTodos();
  const list = await x.read('/api/tenant/employment/exits?view=all');
  expect(list.status).toBe(200);
  const rows = (list.body as { items: ({ id: string } & Activation)[] }).items.filter(
    (item) => item.id === x.ids.leave,
  );
  return {
    generic: reasonOf(generic.body as Activation),
    exit: reasonOf(exit.body as Activation),
    todos: todos.body.items.map((item) => reasonOf(item as Activation)),
    list: rows.map(reasonOf),
  };
}

describe('AC-EXIT-F036-05 落地检查截断：历史失败原因按读者当前范围重新判可见（F-641 第 4 轮 P2-4）', () => {
  it('唯一可见的拦路项排在被截掉的样本外：详情、列表行、生效待办都给 REBUILD_REQUIRED', async () => {
    const { x, outside } = await truncatedScene('outside', true);
    const [attempt] = await x.failures();
    const detail = attempt!.detail as { truncated: boolean; blockers: { id: string }[] };
    expect(attempt).toMatchObject({ reason: 'REBUILD_REQUIRED' });
    expect(detail.truncated).toBe(true);
    expect(detail.blockers).toHaveLength(1000);
    expect(detail.blockers.map((blocker) => blocker.id)).not.toContain(outside!.id);
    expect(await reasons(x)).toEqual({
      generic: 'REBUILD_REQUIRED',
      exit: 'REBUILD_REQUIRED',
      todos: ['REBUILD_REQUIRED'],
      list: ['REBUILD_REQUIRED'],
    });
  });

  it('对照：同一受限读者一条拦路项都看不到（1001 条全在范围外）：三处都不给原因，内部尝试照旧', async () => {
    const { x } = await truncatedScene('none', false);
    const [attempt] = await x.failures();
    expect(attempt).toMatchObject({ reason: 'REBUILD_REQUIRED', detail: { truncated: true } });
    expect(await reasons(x)).toEqual({ generic: null, exit: null, todos: [null], list: [null] });
  });

  it('读者范围被清空：即使明细被截断，三处也不给原因', async () => {
    const { x } = await truncatedScene('empty', true);
    x.emptyScope();
    expect((await x.reads()).exit.status).toBe(200);
    const shown = await reasons(x);
    // 空范围读者的列表里本来就没有这一行（行级范围先于原因投影）
    expect(shown).toEqual({ generic: null, exit: null, todos: [], list: [] });
  });
});
