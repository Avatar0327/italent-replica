// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { AppPages } from '../foundation/AppPages.js';
import { ui } from '../foundation/messages.js';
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
const row = (id: string, employeeName: string) => ({ id, revision: 1, employeeName, status: 'active' });
// 形状照 GET /plans/:id：projectPlanDetail + 员工显示 + 行动作（integration-views-routes.ts）。
const plan = {
  id: 'plan-a',
  revision: 3,
  cycleId: 'cycle-a',
  schemeId: 'scheme-a',
  name: { 'zh-CN': '合成方案甲' },
  status: 'active',
  startOn: '2026-03-01',
  attempt: 1,
  snapshot: { name: { 'zh-CN': '合成方案甲' }, stages: [] },
  history: [{ id: 'plan-a', status: 'active', attempt: 1 }],
  employeeName: '合成员工甲',
  employeeCode: 'ZZ01',
  availableActions: [],
  tasks: [
    {
      ...{ id: 'task-a', revision: 2, name: '合成开通邮箱', status: 'completed', availableActions: [] },
      ...{ stageKey: 'stage-a', stageName: '合成入职当天', startOn: '2026-03-01', dueOn: '2026-03-02' },
      completedAt: '2026-03-01T17:00:00Z',
    },
  ],
};
type Reply = Response | Promise<Response>;
async function openPage(replies: Record<string, Reply[]>) {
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
    if (path === '/views') return Response.json({ counts: { initiated: 1 } });
    requests.push(path);
    return replies[path]!.shift()!;
  });
  document.body.append(host);
  root = createRoot(host);
  const router = h(MemoryRouter, { initialEntries: ['/integration'], children: h(AppPages) });
  await act(async () =>
    root.render(h(SessionProvider, { session, children: h(PermissionsProvider, { children: router }) })),
  );
  await act(async () => vi.dynamicImportSettled());
  return requests;
}
const drawer = () => document.querySelector('.detail-drawer')?.textContent ?? '';
const click = (text: string) =>
  act(async () => [...host.querySelectorAll<HTMLElement>('button')].find((node) => node.textContent === text)!.click());
const close = () => act(async () => document.querySelector<HTMLElement>('.detail-drawer .ant-drawer-close')!.click());
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const page = (n: number) => `/views/initiated?page=${n}&pageSize=15`;

it('AC-FE-F651A2 第 2 页点姓名打开计划详情，关闭后仍停在第 2 页且不重读列表', async () => {
  const requests = await openPage({
    [page(1)]: [Response.json({ items: [row('plan-z', '合成员工乙')], total: 16 })],
    [page(2)]: [Response.json({ items: [row('plan-a', '合成员工甲')], total: 16 })],
    '/plans/plan-a': [Response.json(plan)],
  });
  await act(async () => host.querySelector<HTMLElement>('.ant-pagination-item-2')!.click());
  await click('合成员工甲');
  expect(requests).toEqual([page(1), page(2), '/plans/plan-a']);
  for (const text of ['合成员工甲', 'ZZ01', '合成方案甲', '进行中', '2026-03-01', '合成开通邮箱', '合成入职当天'])
    expect(drawer()).toContain(text);
  expect(drawer()).toContain('2026-03-02');
  expect(drawer()).not.toMatch(/plan-a|task-a|stage-a|cycle-a/);
  const heads = [...document.querySelectorAll('.detail-drawer thead th')].map((node) => node.textContent);
  expect(heads).toEqual(['任务名称', '阶段', '开始日期', '截止日期', '任务状态', '完成日期']);
  await close();
  expect(requests).toHaveLength(3);
  expect(host.querySelector('.ant-pagination-item-active')?.textContent).toBe('2');
  expect(host.textContent).toContain('合成员工甲');
});

it('AC-FE-F651A2 任务字段被裁剪时只显示返回的列，任务无 id 仍显示；列表行无 id 不给详情入口', async () => {
  // 真实投影：任务名称、阶段名称、阶段键共用 name 字段权，开始日期按同一字段集合投影。
  const stage = { stageKey: 'stage-x', stageName: '合成阶段' };
  const tasks = [
    { name: '合成任务一', ...stage, startOn: '2026-03-01' },
    { name: '合成任务二', ...stage, startOn: '2026-03-02' },
  ];
  await openPage({
    [page(1)]: [Response.json({ items: [row('plan-a', '合成员工甲'), { employeeName: '合成员工丁' }], total: 2 })],
    '/plans/plan-a': [
      Response.json({ attempt: 1, snapshot: { stages: [] }, history: [], tasks, employeeName: '合成员工甲' }),
    ],
  });
  expect(host.textContent).toContain('合成员工丁');
  expect([...host.querySelectorAll('button')].map((node) => node.textContent)).not.toContain('合成员工丁');
  await click('合成员工甲');
  expect(drawer()).toContain('合成任务一');
  expect(drawer()).toContain('合成任务二');
  const heads = [...document.querySelectorAll('.detail-drawer thead th')].map((node) => node.textContent);
  expect(heads).toEqual(['任务名称', '阶段', '开始日期']);
  expect(drawer()).not.toContain('stage-x');
});

it('AC-FE-F651A2 姓名被裁剪时在首个可见业务列给详情入口，列序与表头不变', async () => {
  const requests = await openPage({
    [page(1)]: [Response.json({ items: [{ id: 'plan-a', revision: 1, employeeCode: 'ZZ01', status: 'active' }] })],
    '/plans/plan-a': [Response.json({ ...plan, employeeName: undefined })],
  });
  const heads = [...host.querySelectorAll('thead th')].map((node) => node.textContent);
  expect(heads).toEqual(['工号', '融入状态']);
  expect(host.textContent).not.toContain('plan-a');
  expect([...host.querySelectorAll('button')].map((node) => node.textContent)).toContain('ZZ01');
  await click('ZZ01');
  expect(requests.at(-1)).toBe('/plans/plan-a');
  expect(drawer()).toContain('合成开通邮箱');
});

it('AC-FE-F651A2 任务业务字段全部被裁剪时不挂载任务表、不显示内部标识', async () => {
  const task = (id: string) => ({ id, revision: 1, carriedFromTaskId: 'task-w', availableActions: [] });
  await openPage({
    [page(1)]: [Response.json({ items: [row('plan-a', '合成员工甲')], total: 1 })],
    '/plans/plan-a': [Response.json({ ...plan, tasks: [task('task-x'), task('task-y')] })],
  });
  await click('合成员工甲');
  expect(drawer()).toContain(m.noFields);
  // 计划头 Descriptions 也用 th/td，只数任务表。
  expect(document.querySelectorAll('.detail-drawer .ant-table th, .detail-drawer .ant-table td')).toHaveLength(0);
  expect(drawer()).not.toMatch(/task-x|task-y|task-w/);
});

for (const [status, code, state] of [
  [403, 'FORBIDDEN', ui.denied],
  [404, 'NOT_FOUND', ui.missing],
] as const)
  it(`AC-FE-F651A2 DEC-1278 已看过的计划再次读取返回 ${status} 时先清屏再显示通用状态`, async () => {
    const message = `合成撤权明细${status}`;
    await openPage({
      [page(1)]: [Response.json({ items: [row('plan-a', '合成员工甲')], total: 1 })],
      '/plans/plan-a': [Response.json(plan), Response.json({ error: { code, message } }, { status })],
    });
    await click('合成员工甲');
    expect(drawer()).toContain('合成开通邮箱');
    await close();
    await click('合成员工甲');
    expect(drawer()).toContain(state);
    expect(document.body.textContent).not.toMatch(new RegExp(`${message}|合成方案甲|合成开通邮箱|合成入职当天|ZZ01`));
  });

it('AC-FE-F651A2 换看另一计划时不残留上一份详情；403 / 404 不显示数据与服务端明细', async () => {
  let pending!: (response: Response) => void;
  const rows = [row('plan-a', '合成员工甲'), row('plan-b', '合成员工乙'), row('plan-c', '合成员工丙')];
  await openPage({
    [page(1)]: [Response.json({ items: rows, total: 3 })],
    '/plans/plan-a': [Response.json(plan)],
    '/plans/plan-b': [new Promise((resolve) => (pending = resolve))],
    '/plans/plan-c': [Response.json({ error: { code: 'NOT_FOUND', message: '合成范围明细' } }, { status: 404 })],
  });
  await click('合成员工甲');
  expect(drawer()).toContain('合成开通邮箱');
  await close();
  await click('合成员工乙');
  expect(drawer()).not.toMatch(/合成方案甲|合成开通邮箱/);
  expect(drawer()).toContain(ui.loading);
  await act(async () =>
    pending(Response.json({ error: { code: 'FORBIDDEN', message: '合成拒绝明细' } }, { status: 403 })),
  );
  expect(drawer()).toContain(ui.denied);
  expect(drawer()).not.toMatch(/合成拒绝明细|合成方案甲|合成开通邮箱/);
  await close();
  await click('合成员工丙');
  expect(drawer()).toContain(ui.missing);
  expect(drawer()).not.toMatch(/合成范围明细|合成方案甲/);
});
