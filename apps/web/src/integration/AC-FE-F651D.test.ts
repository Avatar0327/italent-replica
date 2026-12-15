// @vitest-environment happy-dom
import { message } from 'antd';
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { AppPages } from '../foundation/AppPages.js';
import { ui } from '../foundation/messages.js';
import { messages as kernel } from '../foundation/forms/messages.js';
import { PermissionsProvider } from '../foundation/Permissions.js';
import { SessionProvider, type Session } from '../foundation/Session.js';
import { m } from './messages.js';

const session: Session = {
  tenantId: 'tenant',
  identityKey: 'reader',
  timezone: 'Asia/Shanghai',
  tenantName: '',
  displayName: '',
  source: 'server',
};
const host = document.createElement('div');
let root: Root;
const base = '/api/tenant/onboarding/integration';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// 命令存储是模块级的（关闭重开仍锁定）：拒权用例留下的冲突 / 未知锁在 planC～planG 上，不波及其它用例。
const [planA, planB, planA2, planC, planD] = [uuid(1), uuid(2), uuid(3), uuid(4), uuid(5)];
const [planE, planF, planG] = [uuid(6), uuid(7), uuid(8)];
const [planH, planI, planJ, planK, planL] = [uuid(9), uuid(10), uuid(14), uuid(15), uuid(16)];
const [planM, planN, planO, planP, planQ] = [uuid(17), uuid(18), uuid(19), uuid(20), uuid(23)];
const [taskOpen, taskDone, taskLater] = [uuid(11), uuid(12), uuid(13)];
const task = (id: string, name: string, status: string, revision: number, availableActions: string[] = []) => ({
  ...{ id, revision, name, status, availableActions, stageKey: 'stage-a', stageName: '合成入职当天' },
  ...{ startOn: '2026-03-01', dueOn: '2026-03-02', completedAt: null },
});
// 形状照 GET /plans/:id：projectPlanDetail + 员工显示 + 计划级 / 任务级 availableActions（integration-views-routes.ts）。
// 状态关系照后端：history 为同员工各轮（最新在前），终止一并结束未完成任务，重新发起沿用原方案快照。
const detail = (extra: Record<string, unknown> = {}) => {
  const { id = planA, status = 'active', attempt = 1 } = extra;
  const live = status === 'active';
  return {
    ...{ id, revision: 3, cycleId: uuid(21), schemeId: uuid(22), name: { 'zh-CN': '合成方案甲' } },
    ...{ status, startOn: '2026-03-01', attempt, snapshot: { stages: [] }, history: [{ id, attempt, status }] },
    ...{
      employeeName: '合成员工甲',
      employeeCode: 'ZZ01',
      availableActions: live ? ['terminate', 'syncTaskText'] : ['restart'],
    },
    tasks: [
      task(taskOpen, '合成开通邮箱', live ? 'open' : 'terminated', 2, live ? ['remind'] : []),
      task(taskDone, '合成领取工牌', 'completed', 5),
      task(taskLater, '合成首月面谈', live ? 'scheduled' : 'terminated', 1),
    ],
    ...extra,
  };
};
const restarted = detail({
  ...{ id: planA2, revision: 1, attempt: 2 },
  history: [
    { id: planA2, attempt: 2, status: 'active' },
    { id: planA, attempt: 1, status: 'terminated' },
  ],
});
const other = detail({ id: planB, employeeName: '合成员工乙', employeeCode: 'ZZ02' });
const row = (id = planA, status = 'active', employeeName = '合成员工甲') => ({ id, revision: 3, employeeName, status });
const initiated = '/views/initiated?page=1&pageSize=15';
const list = (...rows: object[]) => Response.json({ items: rows, total: rows.length });
/** 延后到测试放行才返回的响应：模拟请求未返回期间用户关闭 / 换看详情。 */
function later() {
  let resolve!: (reply: Response) => void;
  const reply = new Promise<Response>((done) => (resolve = done));
  return {
    reply: () => reply,
    release: (value: Response) =>
      act(async () => {
        resolve(value);
        await new Promise((done) => setTimeout(done, 0));
      }),
  };
}
// 断网按函数延后到请求时才拒绝，避免预置时就成了未处理的拒绝。
type Reply = Response | Promise<Response> | (() => Promise<Response>);
interface Sent {
  path: string;
  method: string;
  key: string | null;
  ifMatch: string | null;
  body: unknown;
}
async function openPage(replies: Record<string, Reply[]>, entry = '/integration') {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {} }));
  const sent: Sent[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/permission/me/snapshot')) {
      const entryObjects = ['TenantBase.EmploymentRecord', 'TenantBase.OnboardingIntegration'];
      return Response.json({
        session: { ...session, userId: 'reader' },
        apps: [{ app: 'transfer', visible: true, entryObjects }],
        scope: [],
        adminMenus: [],
      });
    }
    const path = String(url).replace(base, '');
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
    const method = init?.method ?? 'GET';
    sent.push({ path, method, key: headers.get('idempotency-key'), ifMatch: headers.get('if-match'), body });
    if (path === '/views' && !replies[path]?.length) return Response.json({ counts: { initiated: 1 } });
    if (path === initiated && !replies[path]?.length) return list(row());
    const reply = replies[path]?.shift();
    if (!reply) throw new Error(`未预置响应：${method} ${path}`);
    return typeof reply === 'function' ? reply() : reply;
  });
  document.body.append(host);
  root = createRoot(host);
  const router = h(MemoryRouter, { initialEntries: [entry], children: h(AppPages) });
  await act(async () =>
    root.render(h(SessionProvider, { session, children: h(PermissionsProvider, { children: router }) })),
  );
  await act(async () => vi.dynamicImportSettled());
  return sent;
}
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// antd 两字中文按钮会自动插空格（“终 止”），比对前去空白。
const text = (node: Element | null | undefined) => (node?.textContent ?? '').replace(/\s/g, '');
const drawer = () => text(document.querySelector('.detail-drawer'));
const buttons = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('.detail-drawer button')].filter((node) => text(node) === label);
const press = (label: string) => act(async () => buttons(label)[0]!.click());
const confirmPop = () =>
  act(async () => document.querySelector<HTMLButtonElement>('.ant-popconfirm .ant-btn-primary')!.click());
const openPlan = (name = '合成员工甲') =>
  act(async () => [...host.querySelectorAll<HTMLElement>('button')].find((n) => text(n) === name)!.click());
const close = () => act(async () => document.querySelector<HTMLElement>('.detail-drawer .ant-drawer-close')!.click());
const posts = (sent: Sent[]) => sent.filter((each) => each.method === 'POST');
const views = (sent: Sent[]) => sent.filter((each) => each.path === '/views').length;
const plans = (sent: Sent[], id = planA) => sent.filter((each) => each.path === `/plans/${id}`).length;

it('AC-FE-F651D 按钮只按服务端 availableActions 显示：计划级终止 / 同步，任务行催办只在带 remind 的任务上', async () => {
  await openPage({ [`/plans/${planA}`]: [Response.json(detail())] });
  await openPlan();
  expect(buttons('终止')).toHaveLength(1);
  expect(buttons('同步任务文本')).toHaveLength(1);
  expect(buttons('重新发起')).toHaveLength(0);
  expect(buttons('催办')).toHaveLength(1);
  const cells = [...document.querySelectorAll('.detail-drawer .ant-table tbody tr')].map((tr) => text(tr));
  expect(cells.find((each) => each.includes('合成开通邮箱'))).toContain('催办');
  expect(cells.find((each) => each.includes('合成领取工牌'))).not.toContain('催办');
});

it('AC-FE-F651D 负例：没有 availableActions（含被裁剪）时不显示任何动作按钮和操作列', async () => {
  const { availableActions: _, ...pruned } = detail();
  const tasks = detail().tasks.map(({ availableActions: _drop, ...rest }) => rest);
  await openPage({ [`/plans/${planA}`]: [Response.json({ ...pruned, tasks })] });
  await openPlan();
  expect(drawer()).toContain('合成开通邮箱');
  for (const label of ['终止', '重新发起', '同步任务文本', '催办']) expect(buttons(label)).toHaveLength(0);
  const heads = [...document.querySelectorAll('.detail-drawer thead th')].map((node) => text(node));
  expect(heads).not.toContain('操作');
});

it('AC-FE-F651D 终止须二次确认；确认后带 If-Match 提交，成功后重读详情、视图计数与当前列表', async () => {
  const sent = await openPage({
    [`/plans/${planA}`]: [Response.json(detail()), Response.json(detail({ revision: 4, status: 'terminated' }))],
    [`/plans/${planA}/terminate`]: [Response.json({ id: planA, revision: 4, status: 'terminated' })],
    [initiated]: [list(row()), list(row(planA, 'terminated'))],
  });
  await openPlan();
  const counted = views(sent);
  await press('终止');
  expect(posts(sent)).toHaveLength(0);
  expect(text(document.querySelector('.ant-popconfirm'))).toContain('终止');
  await confirmPop();
  expect(posts(sent)).toEqual([expect.objectContaining({ path: `/plans/${planA}/terminate`, ifMatch: '3', body: {} })]);
  expect(posts(sent)[0]!.key).toMatch(/^[0-9a-f-]{36}$/);
  expect(plans(sent)).toBe(2);
  expect(views(sent)).toBe(counted + 1);
  expect(drawer()).toContain('已终止');
  expect(buttons('终止')).toHaveLength(0);
  expect(buttons('重新发起')).toHaveLength(1);
  // P2-3：列表按原页码同步重读，关闭抽屉后行状态已是已终止。
  expect(sent.filter((each) => each.path === initiated)).toHaveLength(2);
  await close();
  expect(text(host)).toContain('已终止');
  expect(text(host)).not.toContain('进行中');
});

it('AC-FE-F651D 同步任务文本只带未结束任务的 id 与版本，成功后重读详情与计数', async () => {
  const sent = await openPage({
    [`/plans/${planA}`]: [Response.json(detail()), Response.json(detail({ revision: 4 }))],
    [`/plans/${planA}/sync-task-text`]: [Response.json({ id: planA, revision: 4, status: 'active' })],
  });
  await openPlan();
  const counted = views(sent);
  await press('同步任务文本');
  expect(posts(sent)).toEqual([
    expect.objectContaining({
      path: `/plans/${planA}/sync-task-text`,
      ifMatch: '3',
      body: {
        targets: [
          { id: taskOpen, revision: 2 },
          { id: taskLater, revision: 1 },
        ],
      },
    }),
  ]);
  expect(plans(sent)).toBe(2);
  expect(views(sent)).toBe(counted + 1);
});

it('AC-FE-F651D 重新发起成功后打开新计划详情、重读计数与列表；关闭后再点该行进入新计划', async () => {
  const sent = await openPage({
    [`/plans/${planA}`]: [Response.json(detail({ status: 'terminated' }))],
    [`/plans/${planA}/restart`]: [Response.json({ id: planA2, revision: 1, status: 'active' })],
    [`/plans/${planA2}`]: [Response.json(restarted), Response.json(restarted)],
    [initiated]: [list(row(planA, 'terminated')), list(row(planA2))],
  });
  await openPlan();
  const counted = views(sent);
  await press('重新发起');
  expect(posts(sent)).toEqual([expect.objectContaining({ path: `/plans/${planA}/restart`, ifMatch: '3', body: {} })]);
  expect(plans(sent, planA2)).toBe(1);
  expect(views(sent)).toBe(counted + 1);
  expect(drawer()).toContain('进行中');
  expect(buttons('终止')).toHaveLength(1);
  await close();
  await openPlan();
  expect(plans(sent, planA2)).toBe(2);
  expect(plans(sent, planA)).toBe(1);
});

it('AC-FE-F651D 从过期未完成任务进入，终止后列表同步重读，已结束的任务行移除', async () => {
  const overdue = '/views/overdue?page=1&pageSize=15';
  const due = { planId: planA, employeeName: '合成员工甲', name: '合成开通邮箱', dueOn: '2026-03-02' };
  await openPage(
    {
      [`/plans/${planA}`]: [Response.json(detail()), Response.json(detail({ revision: 4, status: 'terminated' }))],
      [`/plans/${planA}/terminate`]: [Response.json({ id: planA, revision: 4, status: 'terminated' })],
      [overdue]: [list(due), list()],
    },
    '/integration?view=overdue',
  );
  expect(text(host)).toContain('合成开通邮箱');
  await openPlan();
  await press('终止');
  await confirmPop();
  await close();
  expect(text(host)).not.toContain('合成开通邮箱');
});

it('AC-FE-F651D 催办按任务版本提交，回执版本不变也算成功，并重读详情与计数', async () => {
  const sent = await openPage({
    [`/plans/${planA}`]: [Response.json(detail()), Response.json(detail())],
    [`/tasks/${taskOpen}/remind`]: [Response.json({ id: taskOpen, revision: 2, status: 'open' })],
  });
  await openPlan();
  const counted = views(sent);
  await press('催办');
  expect(posts(sent)).toEqual([expect.objectContaining({ path: `/tasks/${taskOpen}/remind`, ifMatch: '2', body: {} })]);
  expect(plans(sent)).toBe(2);
  expect(views(sent)).toBe(counted + 1);
  expect(drawer()).not.toContain(kernel.unknown.replace(/\s/g, ''));
});

it('AC-FE-F651D 409 版本冲突提示重读最新版本，核对后按最新版本重提（新命令 ID）', async () => {
  const conflict = { error: { code: 'REVISION_CONFLICT', message: '合成冲突' } };
  const sent = await openPage({
    [`/plans/${planA}`]: [
      Response.json(detail()),
      Response.json(detail({ revision: 5 })),
      Response.json(detail({ revision: 6, status: 'terminated' })),
    ],
    [`/plans/${planA}/terminate`]: [
      Response.json(conflict, { status: 409 }),
      Response.json({ id: planA, revision: 6, status: 'terminated' }),
    ],
  });
  await openPlan();
  await press('终止');
  await confirmPop();
  expect(drawer()).toContain(kernel.conflict.replace(/\s/g, ''));
  await press(kernel.reload);
  await press(kernel.confirm.replace(/\s/g, ''));
  await press('终止');
  await confirmPop();
  const [first, second] = posts(sent);
  expect(first).toMatchObject({ ifMatch: '3' });
  expect(second).toMatchObject({ path: `/plans/${planA}/terminate`, ifMatch: '5' });
  expect(second!.key).not.toBe(first!.key);
  expect(drawer()).toContain('已终止');
});

for (const [status, code, state] of [
  [403, 'FORBIDDEN', ui.denied],
  [404, 'NOT_FOUND', ui.missing],
] as const)
  it(`AC-FE-F651D 动作返回 ${status} 时清掉旧详情（DEC-1278），重读计数，不回显服务端明细`, async () => {
    const reason = `合成拒绝明细${status}`;
    const sent = await openPage({
      [`/plans/${planA}`]: [Response.json(detail()), Response.json({ error: { code, message: reason } }, { status })],
      [`/tasks/${taskOpen}/remind`]: [Response.json({ error: { code, message: reason } }, { status })],
    });
    await openPlan();
    const counted = views(sent);
    await press('催办');
    expect(drawer()).toContain(state.replace(/\s/g, ''));
    expect(document.body.textContent).not.toMatch(new RegExp(`${reason}|合成开通邮箱|合成方案甲|ZZ01`));
    expect(views(sent)).toBe(counted + 1);
  });

it('AC-FE-F651D 结果未知时锁定并给“查询结果”，关闭重开不重发；按原命令 ID 查询确认后重读', async () => {
  const sent = await openPage({
    [`/plans/${planA}`]: [
      Response.json(detail()),
      Response.json(detail()),
      Response.json(detail({ revision: 4, status: 'terminated' })),
    ],
    [`/plans/${planA}/terminate`]: [() => Promise.reject(new TypeError('合成断网'))],
  });
  await openPlan();
  await press('终止');
  await confirmPop();
  expect(drawer()).toContain(kernel.query);
  await close();
  await openPlan();
  expect(drawer()).toContain(kernel.query);
  expect(buttons('终止')[0]!.disabled).toBe(true);
  const [command] = posts(sent);
  const resultPath = `/api/tenant/commands/${command!.key}/result`;
  const summary = { commandId: command!.key, status: 'succeeded', businessId: planA, revision: 4 };
  const counted = views(sent);
  vi.mocked(globalThis.fetch).mockImplementationOnce(async (url) => {
    sent.push({ path: String(url), method: 'GET', key: null, ifMatch: null, body: undefined });
    return Response.json({ ...summary, commandType: 'x', businessType: null, httpStatus: 200, completedAt: 'z' });
  });
  await press(kernel.query);
  expect(sent.map((each) => each.path)).toContain(resultPath);
  expect(posts(sent)).toHaveLength(1);
  expect(views(sent)).toBe(counted + 1);
  expect(drawer()).toContain('已终止');
});

/** DEC-1278：旧详情、任务与动作入口都清掉，只剩通用状态，不回显服务端明细。 */
function cleared(state: string) {
  expect(drawer()).toContain(state.replace(/\s/g, ''));
  expect(document.body.textContent).not.toMatch(/合成拒绝明细|合成开通邮箱|合成方案甲|ZZ01/);
  for (const label of ['终止', '同步任务文本', '催办', kernel.reload, kernel.original])
    expect(buttons(label.replace(/\s/g, ''))).toHaveLength(0);
}
const refusal = (status: number, code: string) =>
  Response.json({ error: { code, message: '合成拒绝明细' } }, { status });

it('AC-FE-F651D 版本冲突后「重读最新版本」遇 403：清掉旧详情与动作入口，显示通用状态并重读计数', async () => {
  const conflict = { error: { code: 'REVISION_CONFLICT', message: '合成冲突' } };
  const sent = await openPage({
    [`/plans/${planC}`]: [Response.json(detail({ id: planC })), refusal(403, 'FORBIDDEN')],
    [`/plans/${planC}/terminate`]: [Response.json(conflict, { status: 409 })],
    [initiated]: [list(row(planC))],
  });
  await openPlan();
  await press('终止');
  await confirmPop();
  const counted = views(sent);
  await press(kernel.reload);
  cleared(ui.denied);
  expect(views(sent)).toBe(counted + 1);
});

it('AC-FE-F651D 结果未知时「回查原单」遇 404：清掉旧详情与动作入口，显示通用状态并重读计数', async () => {
  const sent = await openPage({
    [`/plans/${planD}`]: [Response.json(detail({ id: planD })), refusal(404, 'NOT_FOUND')],
    [`/plans/${planD}/terminate`]: [() => Promise.reject(new TypeError('合成断网'))],
    [initiated]: [list(row(planD))],
  });
  await openPlan();
  await press('终止');
  await confirmPop();
  const counted = views(sent);
  await press(kernel.original);
  cleared(ui.missing);
  expect(views(sent)).toBe(counted + 1);
});

const conflicted = { error: { code: 'REVISION_CONFLICT', message: '合成冲突' } };
/** 冲突走「重读最新版本」、断网走「回查原单」：两条重读路径的预置与按钮。 */
const paths = [
  {
    id: planE,
    status: 403,
    code: 'FORBIDDEN',
    state: ui.denied,
    button: kernel.reload,
    fail: Response.json(conflicted, { status: 409 }),
  },
  {
    id: planF,
    status: 404,
    code: 'NOT_FOUND',
    state: ui.missing,
    button: kernel.original,
    fail: () => Promise.reject(new TypeError('合成断网')),
  },
];
for (const { id, status, code, state, button, fail } of paths)
  it(`AC-FE-F651D 「${button}」挂起期间关闭重开同一计划，迟到的 ${status} 清掉新抽屉的详情与动作`, async () => {
    const reread = later();
    const sent = await openPage({
      [`/plans/${id}`]: [Response.json(detail({ id })), reread.reply, Response.json(detail({ id }))],
      [`/plans/${id}/terminate`]: [fail],
      [initiated]: [list(row(id))],
    });
    await openPlan();
    await press('终止');
    await confirmPop();
    await press(button.replace(/\s/g, ''));
    await close();
    await openPlan();
    expect(drawer()).toContain('合成方案甲');
    const counted = views(sent);
    await reread.release(refusal(status, code));
    cleared(state);
    expect(views(sent)).toBe(counted + 1);
  });

it('AC-FE-F651D 重读挂起期间已换看员工乙：迟到的 403 不清当前抽屉，仍重读计数', async () => {
  const reread = later();
  const sent = await openPage({
    [`/plans/${planG}`]: [Response.json(detail({ id: planG })), reread.reply],
    [`/plans/${planG}/terminate`]: [Response.json(conflicted, { status: 409 })],
    [`/plans/${planB}`]: [Response.json(other)],
    [initiated]: [list(row(planG), row(planB, 'active', '合成员工乙'))],
  });
  await openPlan();
  await press('终止');
  await confirmPop();
  await press(kernel.reload);
  await close();
  await openPlan('合成员工乙');
  const counted = views(sent);
  await reread.release(refusal(403, 'FORBIDDEN'));
  expect(drawer()).toContain('ZZ02');
  expect(drawer()).not.toContain(ui.denied.replace(/\s/g, ''));
  expect(buttons('终止')).toHaveLength(1);
  expect(views(sent)).toBe(counted + 1);
});

for (const switched of [false, true])
  it(`AC-FE-F651D 重新发起回执迟到时已${switched ? '换看员工乙' : '关闭抽屉'}：不抢占当前抽屉，仍重读计数`, async () => {
    const receipt = later();
    const sent = await openPage({
      [`/plans/${planA}`]: [Response.json(detail({ status: 'terminated' }))],
      [`/plans/${planA}/restart`]: [receipt.reply],
      [`/plans/${planB}`]: [Response.json(other)],
      [initiated]: [list(row(planA, 'terminated'), row(planB, 'active', '合成员工乙'))],
    });
    await openPlan();
    await press('重新发起');
    await close();
    if (switched) await openPlan('合成员工乙');
    const counted = views(sent);
    await receipt.release(Response.json({ id: planA2, revision: 1, status: 'active' }));
    expect(plans(sent, planA2)).toBe(0);
    expect(views(sent)).toBe(counted + 1);
    if (switched) expect(drawer()).toContain('合成员工乙');
    else expect(document.querySelector('.ant-drawer-open')).toBeNull();
  });

it('AC-FE-F651D 终止期间关闭并重开同一计划：回执到达后新抽屉重读，显示已终止', async () => {
  const receipt = later();
  const sent = await openPage({
    [`/plans/${planA}`]: [
      Response.json(detail()),
      Response.json(detail()),
      Response.json(detail({ revision: 4, status: 'terminated' })),
    ],
    [`/plans/${planA}/terminate`]: [receipt.reply],
  });
  await openPlan();
  await press('终止');
  await confirmPop();
  await close();
  await openPlan();
  expect(drawer()).toContain('进行中');
  await receipt.release(Response.json({ id: planA, revision: 4, status: 'terminated' }));
  expect(plans(sent)).toBe(3);
  expect(drawer()).toContain('已终止');
  expect(buttons('重新发起')).toHaveLength(1);
});

/** 按原命令 ID 查结果（F-120）：下一次请求回“已成功”摘要。 */
function succeeded(sent: Sent[], key: string, businessId: string, revision: number) {
  vi.mocked(globalThis.fetch).mockImplementationOnce(async (url) => {
    sent.push({ path: String(url), method: 'GET', key: null, ifMatch: null, body: undefined });
    const summary = { commandId: key, status: 'succeeded', businessId, revision, commandType: 'x' };
    return Response.json({ ...summary, businessType: null, httpStatus: 200, completedAt: 'z' });
  });
}
const gone = (id: string) => detail({ id, revision: 4, status: 'terminated' });

it('AC-FE-F651D 终止结果未知、重开时已终止只剩重新发起：仍给「查询结果」，只查不重发，落定后可重新发起', async () => {
  const sent = await openPage({
    [`/plans/${planH}`]: [Response.json(detail({ id: planH })), Response.json(gone(planH)), Response.json(gone(planH))],
    [`/plans/${planH}/terminate`]: [() => Promise.reject(new TypeError('合成断网'))],
    [`/plans/${planH}/restart`]: [Response.json({ id: planI, revision: 1, status: 'active' })],
    [`/plans/${planI}`]: [Response.json(detail({ id: planI, revision: 1, attempt: 2 }))],
    [initiated]: [list(row(planH)), list(row(planH, 'terminated')), list(row(planI))],
  });
  await openPlan();
  await press('终止');
  await confirmPop();
  await close();
  await openPlan();
  expect(buttons('终止')).toHaveLength(0);
  expect(buttons(kernel.query)).toHaveLength(1);
  expect(buttons('重新发起')[0]!.disabled).toBe(true);
  const [command] = posts(sent);
  succeeded(sent, command!.key!, planH, 4);
  await press(kernel.query);
  expect(sent.map((each) => each.path)).toContain(`/api/tenant/commands/${command!.key}/result`);
  expect(posts(sent)).toHaveLength(1);
  expect(buttons(kernel.query)).toHaveLength(0);
  await press('重新发起');
  expect(posts(sent).map((each) => each.path)).toEqual([`/plans/${planH}/terminate`, `/plans/${planH}/restart`]);
  expect(plans(sent, planI)).toBe(1);
});

for (const [id, next, reopen] of [
  [planJ, planK, true],
  [planP, planQ, false],
] as const)
  it(`AC-FE-F651D 终止遇 409、${reopen ? '关闭重开后' : '重读时'}已被他人终止：重读后释放冲突锁，原命令不重发，可重新发起`, async () => {
    const sent = await openPage({
      [`/plans/${id}`]: [
        Response.json(detail({ id })),
        ...(reopen ? [Response.json(gone(id))] : []),
        Response.json(gone(id)),
      ],
      [`/plans/${id}/terminate`]: [Response.json(conflicted, { status: 409 })],
      [`/plans/${id}/restart`]: [Response.json({ id: next, revision: 1, status: 'active' })],
      [`/plans/${next}`]: [Response.json(detail({ id: next, revision: 1, attempt: 2 }))],
      [initiated]: [list(row(id)), list(row(next))],
    });
    const warned = vi.spyOn(message, 'warning');
    await openPlan();
    await press('终止');
    await confirmPop();
    if (reopen) {
      await close();
      await openPlan();
      expect(buttons('终止')).toHaveLength(0);
      expect(buttons('重新发起')[0]!.disabled).toBe(true);
    }
    expect(buttons(kernel.reload)).toHaveLength(1);
    await press(kernel.reload);
    expect(drawer()).not.toContain(kernel.conflict.replace(/\s/g, ''));
    expect(warned).toHaveBeenCalledWith(m.actionGone);
    expect(buttons('重新发起')[0]!.disabled).toBe(false);
    await press('重新发起');
    const [terminate, restart] = posts(sent);
    expect([terminate!.path, restart!.path]).toEqual([`/plans/${id}/terminate`, `/plans/${id}/restart`]);
    expect(restart).toMatchObject({ ifMatch: '4' });
    expect(posts(sent)).toHaveLength(2);
  });

/** 计划带 n 个未完成任务：方案最多 50×50 个任务，同步每次最多 100 条（integration-commands-routes.ts）。 */
const many = (id: string, n: number, revision = 3) =>
  detail({ id, revision, tasks: Array.from({ length: n }, (_, i) => task(uuid(1000 + i), `合成任务${i}`, 'open', 1)) });
const syncs = (sent: Sent[], id: string) => posts(sent).filter((each) => each.path === `/plans/${id}/sync-task-text`);
const ids = (post?: Sent) => (post!.body as { targets: { id: string }[] }).targets.map((each) => each.id);
const receipt = (id: string, revision: number) => Response.json({ id, revision, status: 'active' });
const progress = (done: number, left: number) =>
  m.syncPartial.replace('{done}', String(done)).replace('{left}', String(left)).replace(/\s/g, '');

for (const [id, n, sizes] of [
  [planL, 100, [100]],
  [planM, 101, [100, 1]],
] as const)
  it(`AC-FE-F651D ${n} 个未结束任务分 ${sizes.length} 批同步：每批 ≤100 条，后一批用上一批回执的计划版本与新命令 ID`, async () => {
    const sent = await openPage({
      [`/plans/${id}`]: [Response.json(many(id, n)), Response.json(many(id, n, 3 + sizes.length))],
      [`/plans/${id}/sync-task-text`]: sizes.map((_, index) => receipt(id, 4 + index)),
      [initiated]: [list(row(id))],
    });
    const done = vi.spyOn(message, 'success');
    await openPlan();
    await press('同步任务文本');
    const batches = syncs(sent, id);
    expect(batches.map((each) => ids(each).length)).toEqual(sizes);
    expect(batches.map((each) => each.ifMatch)).toEqual(sizes.map((_, index) => String(3 + index)));
    expect(new Set(batches.map((each) => each.key)).size).toBe(sizes.length);
    expect(batches.flatMap(ids)).toEqual(many(id, n).tasks.map((each) => each.id));
    // 整轮只在最后一批落定后提示一次、重读一次。
    expect(done.mock.calls).toEqual([[m.actionDone.syncTaskText]]);
    expect(plans(sent, id)).toBe(2);
  });

it('AC-FE-F651D 分批同步第 2 批版本冲突：停在第 2 批并提示已同步 / 剩余条数，重读核对后再点同步只提交剩余任务', async () => {
  const sent = await openPage({
    [`/plans/${planN}`]: [3, 6, 7].map((revision) => Response.json(many(planN, 101, revision))),
    [`/plans/${planN}/sync-task-text`]: [
      receipt(planN, 4),
      Response.json(conflicted, { status: 409 }),
      receipt(planN, 7),
    ],
    [initiated]: [list(row(planN))],
  });
  const done = vi.spyOn(message, 'success');
  await openPlan();
  await press('同步任务文本');
  expect(syncs(sent, planN)).toHaveLength(2);
  expect(drawer()).toContain(kernel.conflict.replace(/\s/g, ''));
  expect(drawer()).toContain(progress(100, 1));
  await press(kernel.reload);
  await press(kernel.confirm.replace(/\s/g, ''));
  await press('同步任务文本');
  const [first, second, third] = syncs(sent, planN);
  expect(ids(third)).toEqual([uuid(1100)]);
  expect(third).toMatchObject({ ifMatch: '6' });
  expect(new Set([first!.key, second!.key, third!.key]).size).toBe(3);
  expect(drawer()).not.toContain(progress(100, 1));
  expect(done.mock.calls).toEqual([[m.actionDone.syncTaskText]]);
});

it('AC-FE-F651D 分批同步第 2 批结果未知：停在第 2 批并锁定，只按原命令 ID 查询；确认后再点同步只提交剩余任务', async () => {
  const sent = await openPage({
    [`/plans/${planO}`]: [3, 5, 6].map((revision) => Response.json(many(planO, 201, revision))),
    [`/plans/${planO}/sync-task-text`]: [
      receipt(planO, 4),
      () => Promise.reject(new TypeError('合成断网')),
      receipt(planO, 6),
    ],
    [initiated]: [list(row(planO)), list(row(planO)), list(row(planO))],
  });
  const failed = vi.spyOn(message, 'error');
  await openPlan();
  await press('同步任务文本');
  const [, unknown] = syncs(sent, planO);
  expect(syncs(sent, planO)).toHaveLength(2);
  expect(drawer()).toContain(kernel.query);
  expect(drawer()).toContain(progress(100, 101));
  expect(buttons('同步任务文本')[0]!.disabled).toBe(true);
  succeeded(sent, unknown!.key!, planO, 5);
  await press(kernel.query);
  expect(syncs(sent, planO)).toHaveLength(2);
  expect(drawer()).toContain(progress(200, 1));
  expect(failed).not.toHaveBeenCalled();
  await press('同步任务文本');
  const third = syncs(sent, planO)[2];
  expect(ids(third)).toEqual([uuid(1200)]);
  expect(third).toMatchObject({ ifMatch: '5' });
  expect(drawer()).not.toContain(progress(200, 1));
});

// 审查 r2b P2-4：丢响应的那批经查询确认后先计入进度，再按本轮剩余任务判断是否完成（首批 / 末批都不能误判）。
for (const [id, n, lost, reopen] of [
  [uuid(24), 101, 0, false],
  [uuid(25), 101, 0, true],
  [uuid(26), 101, 1, false],
  [uuid(27), 201, 2, false],
  [uuid(28), 100, 0, false],
] as const)
  it(`AC-FE-F651D ${n} 条第 ${lost + 1} 批响应丢失${reopen ? '、关闭重开后' : ''}查询确认：不重复提交，成功只提示一次、不报错`, async () => {
    const rest = n - 100 * (lost + 1);
    const sent = await openPage({
      [`/plans/${id}`]: [3, ...(reopen ? [4 + lost] : []), 4 + lost, 5 + lost].map((rev) =>
        Response.json(many(id, n, rev)),
      ),
      [`/plans/${id}/sync-task-text`]: [
        ...Array.from({ length: lost }, (_, index) => receipt(id, 4 + index)),
        () => Promise.reject(new TypeError('合成断网')),
        receipt(id, 5 + lost),
      ],
      [initiated]: [1, 2, 3, 4].map(() => list(row(id))),
    });
    const [done, failed] = [vi.spyOn(message, 'success'), vi.spyOn(message, 'error')];
    await openPlan();
    await press('同步任务文本');
    expect(syncs(sent, id)).toHaveLength(lost + 1);
    if (reopen) await close();
    if (reopen) await openPlan();
    succeeded(sent, syncs(sent, id)[lost]!.key!, id, 4 + lost);
    await press(kernel.query);
    expect(done).toHaveBeenCalledTimes(rest > 0 ? 0 : 1);
    if (rest > 0) {
      expect(drawer()).toContain(progress(100 * (lost + 1), rest));
      await press('同步任务文本');
      expect(syncs(sent, id).at(-1)).toMatchObject({ ifMatch: String(4 + lost) });
    }
    expect(syncs(sent, id).flatMap(ids)).toEqual(many(id, n).tasks.map((each) => each.id));
    expect(done.mock.calls).toEqual([[m.actionDone.syncTaskText]]);
    expect(failed).not.toHaveBeenCalled();
    expect(drawer()).not.toContain('分批同步未完成');
  });

// 审查 r2b P2（催办）：任务已完成、不再可催办，未确认的催办仍按原命令查询；不恢复该任务的催办按钮，也不重发。
for (const [id, mail, other, reopen] of [
  [uuid(30), uuid(32), uuid(34), true],
  [uuid(31), uuid(33), uuid(35), false],
] as const)
  it(`AC-FE-F651D 催办结果未知后任务已完成，${reopen ? '关闭重开' : '点「回查原单」'}：仍给「查询结果」，只查原命令不重发`, async () => {
    const tasks = (status: string) => [
      task(mail, '合成开通邮箱', status, 2, status === 'open' ? ['remind'] : []),
      task(other, '合成首月面谈', 'open', 1, ['remind']),
    ];
    const sent = await openPage({
      [`/plans/${id}`]: ['open', 'completed', 'completed'].map((each) =>
        Response.json(detail({ id, tasks: tasks(each) })),
      ),
      [`/tasks/${mail}/remind`]: [() => Promise.reject(new TypeError('合成断网'))],
      [initiated]: [1, 2, 3].map(() => list(row(id))),
    });
    await openPlan();
    await press('催办');
    expect(buttons(kernel.query)).toHaveLength(1);
    if (reopen) await close();
    await (reopen ? openPlan() : press(kernel.original));
    expect(buttons('催办')).toHaveLength(1);
    expect(buttons(kernel.query)).toHaveLength(1);
    const [command] = posts(sent);
    succeeded(sent, command!.key!, mail, 2);
    await press(kernel.query);
    expect(sent.map((each) => each.path)).toContain(`/api/tenant/commands/${command!.key}/result`);
    expect(posts(sent)).toEqual([expect.objectContaining({ path: `/tasks/${mail}/remind` })]);
    expect(buttons(kernel.query)).toHaveLength(0);
  });

// 审查 r3 P2-1：续传前第 101 条被办理人完成（后端拒绝同步已结束任务），续传按最新详情只提交第 102 条，整轮成功提示一次。
const ended = {
  error: { code: 'CONFLICT', message: '已结束的任务不能同步', details: { reason: 'INTEGRATION_TASK_ENDED' } },
};
const finished = (id: string, revision: number) => {
  const plan = many(id, 102, revision);
  const done = { ...task(uuid(1100), '合成任务100', 'completed', 2), completedAt: '2026-03-02T08:00:00Z' };
  return { ...plan, tasks: plan.tasks.map((each, index) => (index === 100 ? done : each)) };
};
for (const [id, how] of [
  [uuid(40), 'rejected'],
  [uuid(41), 'conflict'],
  [uuid(42), 'lost'],
] as const)
  it(`AC-FE-F651D 102 条续传前第 101 条已完成（${how}）：续传只提交第 102 条，成功只提示一次、不留进度`, async () => {
    const lost = how === 'lost';
    const reread = how === 'conflict' ? 5 : 4;
    const first = lost ? () => Promise.reject(new TypeError('合成断网')) : receipt(id, 4);
    const second = how === 'rejected' ? ended : conflicted;
    const sent = await openPage({
      [`/plans/${id}`]: [
        Response.json(many(id, 102)),
        Response.json(finished(id, reread)),
        Response.json(finished(id, 6)),
      ],
      [`/plans/${id}/sync-task-text`]: [
        first,
        ...(lost ? [] : [Response.json(second, { status: 409 })]),
        receipt(id, reread + 1),
      ],
      [initiated]: [1, 2, 3, 4].map(() => list(row(id))),
    });
    const done = vi.spyOn(message, 'success');
    await openPlan();
    await press('同步任务文本');
    if (lost) succeeded(sent, syncs(sent, id)[0]!.key!, id, 4);
    if (lost) await press(kernel.query);
    if (how === 'conflict') await press(kernel.reload);
    if (how === 'conflict') await press(kernel.confirm.replace(/\s/g, ''));
    expect(drawer()).toContain(progress(100, 1));
    await press('同步任务文本');
    expect(ids(syncs(sent, id).at(-1))).toEqual([uuid(1101)]);
    expect(syncs(sent, id).at(-1)).toMatchObject({ ifMatch: String(reread) });
    expect(done.mock.calls).toEqual([[m.actionDone.syncTaskText]]);
    expect(drawer()).not.toContain('分批同步未完成');
    expect(buttons('同步任务文本')[0]!.disabled).toBe(false);
  });
