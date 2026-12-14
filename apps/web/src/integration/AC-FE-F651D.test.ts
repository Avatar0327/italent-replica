// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { AppPages } from '../foundation/AppPages.js';
import { ui } from '../foundation/messages.js';
import { messages as kernel } from '../foundation/forms/messages.js';
import { PermissionsProvider } from '../foundation/Permissions.js';
import { SessionProvider, type Session } from '../foundation/Session.js';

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
const [planA, planB, taskOpen, taskDone, taskLater] = [uuid(1), uuid(2), uuid(11), uuid(12), uuid(13)];
const task = (id: string, name: string, status: string, revision: number, availableActions: string[] = []) => ({
  ...{ id, revision, name, status, availableActions, stageKey: 'stage-a', stageName: '合成入职当天' },
  ...{ startOn: '2026-03-01', dueOn: '2026-03-02', completedAt: null },
});
// 形状照 GET /plans/:id：projectPlanDetail + 员工显示 + 计划级 / 任务级 availableActions（integration-views-routes.ts）。
const detail = (extra: object = {}) => ({
  ...{ id: planA, revision: 3, cycleId: uuid(21), schemeId: uuid(22), name: { 'zh-CN': '合成方案甲' } },
  ...{ status: 'active', startOn: '2026-03-01', attempt: 1, snapshot: { stages: [] }, history: [] },
  ...{ employeeName: '合成员工甲', employeeCode: 'ZZ01', availableActions: ['terminate', 'syncTaskText'] },
  tasks: [
    task(taskOpen, '合成开通邮箱', 'open', 2, ['remind']),
    task(taskDone, '合成领取工牌', 'completed', 5),
    task(taskLater, '合成首月面谈', 'scheduled', 1),
  ],
  ...extra,
});
const row = { id: planA, revision: 3, employeeName: '合成员工甲', status: 'active' };
// 断网按函数延后到请求时才拒绝，避免预置时就成了未处理的拒绝。
type Reply = Response | Promise<Response> | (() => Promise<Response>);
interface Sent {
  path: string;
  method: string;
  key: string | null;
  ifMatch: string | null;
  body: unknown;
}
async function openPage(replies: Record<string, Reply[]>) {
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
    if (path === '/views/initiated?page=1&pageSize=15' && !replies[path]?.length)
      return Response.json({ items: [row], total: 1 });
    const reply = replies[path]?.shift();
    if (!reply) throw new Error(`未预置响应：${method} ${path}`);
    return typeof reply === 'function' ? reply() : reply;
  });
  document.body.append(host);
  root = createRoot(host);
  const router = h(MemoryRouter, { initialEntries: ['/integration'], children: h(AppPages) });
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
const openPlan = () =>
  act(async () => [...host.querySelectorAll<HTMLElement>('button')].find((n) => text(n) === '合成员工甲')!.click());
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

it('AC-FE-F651D 终止须二次确认；确认后带 If-Match 提交，成功后重读详情与视图计数', async () => {
  const sent = await openPage({
    [`/plans/${planA}`]: [
      Response.json(detail()),
      Response.json(detail({ revision: 4, status: 'terminated', availableActions: ['restart'] })),
    ],
    [`/plans/${planA}/terminate`]: [Response.json({ id: planA, revision: 4, status: 'terminated' })],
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

it('AC-FE-F651D 重新发起成功后打开新计划详情并重读计数', async () => {
  const terminated = detail({ status: 'terminated', availableActions: ['restart'] });
  const fresh = detail({ id: planB, revision: 1, attempt: 2, name: { 'zh-CN': '合成方案乙' } });
  const sent = await openPage({
    [`/plans/${planA}`]: [Response.json(terminated)],
    [`/plans/${planA}/restart`]: [Response.json({ id: planB, revision: 1, status: 'active' })],
    [`/plans/${planB}`]: [Response.json(fresh)],
  });
  await openPlan();
  const counted = views(sent);
  await press('重新发起');
  expect(posts(sent)).toEqual([expect.objectContaining({ path: `/plans/${planA}/restart`, ifMatch: '3', body: {} })]);
  expect(plans(sent, planB)).toBe(1);
  expect(views(sent)).toBe(counted + 1);
  expect(drawer()).toContain('合成方案乙');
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
      Response.json(detail({ revision: 6, status: 'terminated', availableActions: [] })),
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
      Response.json(detail({ revision: 4, status: 'terminated', availableActions: [] })),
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
