// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useNavigate } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { AppPages } from '../foundation/AppPages.js';
import { ui } from '../foundation/messages.js';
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
const view = (name: string, page = 1) => `/views/${name}?page=${page}&pageSize=15`;
// 形状照 GET /views（countIntegrationViews：缺字段权的视图不出键）与 GET /views/:view（projectViewRow + rowActions）。
// 计划 id 照真实路由用合成 UUID。
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const allCounts = { initiated: 7, 'due-soon': 6, overdue: 5, tasks: 9, 'not-started': 8 };
const counts = (value: object) => Response.json({ counts: value });
const task = (id: string, name: string, extra: object = {}) => ({
  ...{ id, revision: 1, planId: uuid(Number(id)), cycleId: 'cycle-a', schemeId: 'scheme-a', name },
  ...{ description: null, status: 'open', startOn: '2026-03-01', dueOn: '2026-03-05', completedAt: null },
  ...{ employeeName: `合成员工${id}`, employeeCode: `ZZ${id}`, availableActions: ['remind'] },
  ...extra,
});
const plan = {
  ...{ id: uuid(1), revision: 3, cycleId: 'cycle-a', schemeId: 'scheme-a', name: { 'zh-CN': '合成方案甲' } },
  ...{ status: 'active', startOn: '2026-03-01', attempt: 1, snapshot: { stages: [] }, history: [] },
  ...{ employeeName: '合成员工1', employeeCode: 'ZZ1', availableActions: ['terminate', 'syncTaskText'] },
  tasks: [{ id: '1', revision: 1, name: '合成开通邮箱', status: 'open', availableActions: ['remind'] }],
};
type Reply = Response | Promise<Response>;
let go: (delta: number) => void;
// 测试里模拟浏览器后退 / 前进：拿到路由的 navigate。
function History() {
  const navigate = useNavigate();
  go = (delta) => void navigate(delta);
  return null;
}
const back = () => act(async () => go(-1));
const forward = () => act(async () => go(1));
async function openPage(replies: Record<string, Reply[]>, entry = '/integration') {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {} }));
  const requests: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    if (String(url).endsWith('/permission/me/snapshot')) {
      const entryObjects = ['TenantBase.EmploymentRecord', 'TenantBase.OnboardingIntegration'];
      return Response.json({
        session: { ...session, userId: 'reader' },
        apps: [{ app: 'transfer', visible: true, entryObjects }],
        scope: [],
        adminMenus: [],
      });
    }
    const path = String(url).slice(base.length);
    requests.push(path);
    return replies[path]!.shift()!;
  });
  document.body.append(host);
  root = createRoot(host);
  const router = h(MemoryRouter, { initialEntries: [entry] }, h(History), h(AppPages));
  await act(async () =>
    root.render(h(SessionProvider, { session, children: h(PermissionsProvider, { children: router }) })),
  );
  await act(async () => vi.dynamicImportSettled());
  return requests;
}
const cards = () => [...host.querySelectorAll('.integration-views button')].map((node) => node.textContent);
const heads = () => [...host.querySelectorAll('thead th')].map((node) => node.textContent);
const buttons = () => [...host.querySelectorAll('button')].map((node) => node.textContent);
const click = (text: string) =>
  act(async () => [...host.querySelectorAll<HTMLElement>('button')].find((node) => node.textContent === text)!.click());
const card = (label: string) =>
  act(async () =>
    [...host.querySelectorAll<HTMLElement>('.integration-views button')]
      .find((node) => node.textContent?.startsWith(label))!
      .click(),
  );
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('AC-FE-F651B 五视图卡片显示计数，切换后按视图列读取，任务行可开计划详情，行动作按钮本片不出', async () => {
  const requests = await openPage({
    '/views': [counts(allCounts), counts(allCounts), counts(allCounts)],
    [view('initiated')]: [Response.json({ items: [], total: 0 })],
    [view('overdue')]: [Response.json({ items: [task('1', '合成开通邮箱')], total: 5 })],
    [`/plans/${uuid(1)}`]: [Response.json(plan)],
    [view('not-started')]: [
      Response.json({
        items: [
          {
            ...{ cycleId: 'cycle-b', startOn: '2026-04-01', employeeName: '合成员工乙', employeeCode: 'ZZ9' },
            ...{ availableActions: ['start', 'startBatch'], revision: 4 },
          },
        ],
        total: 8,
      }),
    ],
  });
  expect(cards()).toEqual(['已发起员工7', '即将到期任务6', '过期未完成任务5', '全部任务9', '未发起员工8']);
  expect(host.querySelector('.integration-views [aria-pressed="true"]')?.textContent).toBe('已发起员工7');
  await card('过期未完成任务');
  expect(requests.slice(-2)).toContain(view('overdue'));
  expect(heads()).toEqual(['员工', '工号', '任务名称', '开始日期', '截止日期']);
  for (const text of ['合成员工1', 'ZZ1', '合成开通邮箱', '2026-03-01', '2026-03-05'])
    expect(host.textContent).toContain(text);
  expect(host.textContent).not.toMatch(/00000000-|cycle-a|scheme-a/);
  expect(buttons()).not.toContain('催办');
  await click('合成员工1');
  expect(requests.at(-1)).toBe(`/plans/${uuid(1)}`);
  expect(document.querySelector('.detail-drawer')?.textContent).toContain('合成方案甲');
  // F-651D 起计划详情按 availableActions 出终止 / 同步 / 催办（AC-FE-F651D）；列表行仍不出行动作按钮。
  expect(host.textContent).not.toMatch(/终止|同步任务|催办/);
  await act(async () => document.querySelector<HTMLElement>('.detail-drawer .ant-drawer-close')!.click());
  await card('未发起员工');
  // F-651C：行带发起动作时多出勾选列与操作列（发起按钮由 AC-FE-F651C 覆盖）。
  expect(heads()).toEqual(['', '姓名', '工号', '入职日期', '操作']);
  expect(host.textContent).toContain('合成员工乙');
  // 未发起没有计划，不给详情入口；周期 id 不显示。
  expect(buttons()).not.toContain('合成员工乙');
  expect(document.body.textContent).not.toMatch(/cycle-b/);
  // 每次换视图都按当前授权重读计数（撤权后不沿用旧计数）。
  expect(requests.filter((path) => path === '/views')).toHaveLength(3);
});

it('AC-FE-F651B 全部任务视图带任务状态列', async () => {
  await openPage(
    {
      '/views': [counts(allCounts)],
      [view('tasks')]: [
        Response.json({ items: [task('2', '合成领工牌', { status: 'completed', availableActions: [] })], total: 9 }),
      ],
    },
    '/integration?view=tasks',
  );
  expect(heads()).toEqual(['员工', '工号', '任务名称', '开始日期', '截止日期', '任务状态']);
  expect(host.textContent).toContain('已完成');
  expect(host.querySelector('.integration-views [aria-pressed="true"]')?.textContent).toBe('全部任务9');
});

it('AC-FE-F651B 无到期类视图字段权时不显示其入口；直接访问 403 清屏、不留计数与服务端明细', async () => {
  const limited = { initiated: 7, tasks: 9, 'not-started': 8 };
  const denied = { error: { code: 'FIELD_FORBIDDEN', message: '合成字段拒绝明细' } };
  const requests = await openPage(
    {
      '/views': [counts(limited)],
      [view('overdue')]: [Response.json(denied, { status: 403 })],
    },
    '/integration?view=overdue',
  );
  expect(requests).toContain(view('overdue'));
  expect(host.textContent).toContain(ui.denied);
  expect(host.textContent).not.toMatch(/合成字段拒绝明细|已发起员工|全部任务|未发起员工|[789]/);
  expect(cards()).toEqual([]);
});

it('AC-FE-F651B 计数只列服务端返回的视图', async () => {
  await openPage({
    '/views': [counts({ initiated: 7, tasks: 9, 'not-started': 8 })],
    [view('initiated')]: [Response.json({ items: [], total: 0 })],
  });
  expect(cards()).toEqual(['已发起员工7', '全部任务9', '未发起员工8']);
});

it('AC-FE-F651B 计数读取 403 时不显示任何视图入口与计数', async () => {
  await openPage({
    '/views': [Response.json({ error: { code: 'FORBIDDEN', message: '合成计数拒绝' } }, { status: 403 })],
    [view('initiated')]: [Response.json({ items: [{ id: uuid(1), employeeName: '合成员工1' }], total: 1 })],
  });
  expect(cards()).toEqual([]);
  expect(host.textContent).not.toMatch(/合成计数拒绝|即将到期任务|过期未完成任务/);
});

it('AC-FE-F651B 视图连续切换时旧视图迟到响应不回显，挂起期间不残留上一视图的行', async () => {
  let late!: (response: Response) => void;
  await openPage({
    '/views': [counts(allCounts), counts(allCounts), counts(allCounts)],
    [view('initiated')]: [Response.json({ items: [{ id: uuid(1), employeeName: '合成已发起行' }], total: 7 })],
    [view('tasks')]: [new Promise((resolve) => (late = resolve))],
    [view('due-soon')]: [Response.json({ items: [task('3', '合成即将到期任务')], total: 6 })],
  });
  expect(host.textContent).toContain('合成已发起行');
  await card('全部任务');
  expect(host.textContent).not.toContain('合成已发起行');
  expect(host.textContent).toContain(ui.loading);
  // 读取挂起时卡片仍在，可直接换到下一视图。
  await card('即将到期任务');
  expect(host.textContent).toContain('合成即将到期任务');
  await act(async () => late(Response.json({ items: [task('4', '合成迟到任务')], total: 9 })));
  expect(host.textContent).toContain('合成即将到期任务');
  expect(host.textContent).not.toMatch(/合成迟到任务|合成已发起行/);
});

it('AC-FE-F651B 计数读取失败（非 403）时在卡片位置提示，重试后出现视图入口', async () => {
  const failed = { error: { code: 'INTERNAL', message: '合成计数失败' } };
  const requests = await openPage({
    '/views': [Response.json(failed, { status: 503 }), counts(allCounts)],
    [view('initiated')]: [Response.json({ items: [], total: 0 })],
  });
  expect(cards()).toEqual([]);
  expect(host.textContent).toContain(ui.failed);
  await click(ui.retry);
  expect(requests.filter((path) => path === '/views')).toHaveLength(2);
  expect(cards()).toEqual(['已发起员工7', '即将到期任务6', '过期未完成任务5', '全部任务9', '未发起员工8']);
});

const deniedBody = (code = 'FORBIDDEN') => Response.json({ error: { code, message: '合成拒绝明细' } }, { status: 403 });
const initiatedRow = { id: uuid(1), employeeName: '合成员工1', employeeCode: 'ZZ1' };
const drawerGone = () => {
  expect(document.querySelector('.detail-drawer')).toBeNull();
  expect(document.body.textContent).not.toMatch(/合成方案甲|计划详情/);
};

it('AC-FE-F651B 浏览器后退 / 前进换视图时计划详情随旧视图失效，前进回来也不重现', async () => {
  await openPage({
    '/views': [counts(allCounts), counts(allCounts), counts(allCounts), counts(allCounts)],
    [view('initiated')]: [Response.json({ items: [initiatedRow], total: 1 }), Response.json({ items: [], total: 0 })],
    [view('tasks')]: [Response.json({ items: [task('1', '合成开通邮箱')], total: 9 })],
    [`/plans/${uuid(1)}`]: [Response.json(plan)],
  });
  await card('全部任务');
  await click('合成员工1');
  expect(document.querySelector('.detail-drawer')?.textContent).toContain('合成方案甲');
  await back();
  expect(host.querySelector('.integration-views [aria-pressed="true"]')?.textContent).toBe('已发起员工7');
  drawerGone();
  await forward();
  expect(host.querySelector('.integration-views [aria-pressed="true"]')?.textContent).toBe('全部任务9');
  drawerGone();
});

it('AC-FE-F651B 详情读取中后退到已撤权视图：403 页上不显示迟到成功的详情', async () => {
  let late!: (response: Response) => void;
  await openPage({
    '/views': [counts(allCounts), counts(allCounts), counts(allCounts)],
    [view('initiated')]: [Response.json({ items: [], total: 0 }), deniedBody()],
    [view('tasks')]: [Response.json({ items: [task('1', '合成开通邮箱')], total: 9 })],
    [`/plans/${uuid(1)}`]: [new Promise((resolve) => (late = resolve))],
  });
  await card('全部任务');
  await click('合成员工1');
  await back();
  expect(host.textContent).toContain(ui.denied);
  await act(async () => late(Response.json(plan)));
  expect(host.textContent).toContain(ui.denied);
  drawerGone();
  expect(document.body.textContent).not.toContain('合成开通邮箱');
});

it('AC-FE-F651B 详情读取中前进到另一视图：迟到成功的详情不出现在新视图上', async () => {
  let late!: (response: Response) => void;
  await openPage({
    '/views': [counts(allCounts), counts(allCounts), counts(allCounts), counts(allCounts)],
    [view('initiated')]: [Response.json({ items: [], total: 0 }), Response.json({ items: [initiatedRow], total: 1 })],
    [view('tasks')]: [Response.json({ items: [], total: 0 }), Response.json({ items: [], total: 0 })],
    [`/plans/${uuid(1)}`]: [new Promise((resolve) => (late = resolve))],
  });
  await card('全部任务');
  await back();
  await click('合成员工1');
  await forward();
  expect(host.querySelector('.integration-views [aria-pressed="true"]')?.textContent).toBe('全部任务9');
  await act(async () => late(Response.json(plan)));
  drawerGone();
});

it('AC-FE-F651B 视图 403 后后退：重新读取计数，按新授权不再出被撤权的两张卡片', async () => {
  const limited = { initiated: 7, tasks: 9, 'not-started': 8 };
  let recount!: (response: Response) => void;
  const requests = await openPage({
    '/views': [counts(allCounts), counts(limited), new Promise((resolve) => (recount = resolve))],
    [view('initiated')]: [Response.json({ items: [], total: 0 }), Response.json({ items: [], total: 0 })],
    [view('overdue')]: [deniedBody('FIELD_FORBIDDEN')],
  });
  await card('过期未完成任务');
  expect(host.textContent).toContain(ui.denied);
  const before = requests.length;
  await back();
  expect(requests.slice(before)).toContain('/views');
  expect(requests.slice(before)).not.toContain(view('overdue'));
  expect(cards()).toEqual([]);
  await act(async () => recount(counts(limited)));
  expect(cards()).toEqual(['已发起员工7', '全部任务9', '未发起员工8']);
  expect(host.textContent).not.toMatch(/即将到期任务|过期未完成任务/);
});

it('AC-FE-F651B 计数重试返回 403：整页无权限，旧行、总数、卡片与详情全部清除', async () => {
  const failed = Response.json({ error: { code: 'INTERNAL', message: '合成计数失败' } }, { status: 503 });
  await openPage({
    '/views': [failed, deniedBody()],
    [view('initiated')]: [Response.json({ items: [initiatedRow], total: 1 })],
    [`/plans/${uuid(1)}`]: [Response.json(plan)],
  });
  expect(host.textContent).toContain('合成员工1');
  await click('合成员工1');
  expect(document.querySelector('.detail-drawer')?.textContent).toContain('合成方案甲');
  await click(ui.retry);
  expect(host.textContent).toContain(ui.denied);
  expect(document.body.textContent).not.toMatch(/合成员工1|ZZ1|共\s*1\s*条|合成拒绝明细|加载失败/);
  expect(cards()).toEqual([]);
  drawerGone();
});
