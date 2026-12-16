// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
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
const plans = '/api/tenant/onboarding/my/integration/plans';
const first = '?page=1&pageSize=15';
const host = document.createElement('div');
let root: Root;
async function visit(entryObjects: string[], ...responses: object[]) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {} }));
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/permission/me/snapshot')) {
      const apps = [{ app: 'transfer', visible: true, entryObjects }];
      return Response.json({ session: { ...session, userId: 'reader' }, apps, scope: [], adminMenus: [] });
    }
    requests.push(url);
    const next = responses.shift();
    if (next) return next instanceof Response ? next : Response.json(next);
    return Response.json({ error: { code: 'FORBIDDEN', message: '合成拒绝明细' } }, { status: 403 });
  });
  document.body.append(host);
  root = createRoot(host);
  const router = h(MemoryRouter, { initialEntries: ['/my-integration'], children: h(AppPages) });
  await act(async () =>
    root.render(h(SessionProvider, { session, children: h(PermissionsProvider, { children: router }) })),
  );
  await act(async () => vi.dynamicImportSettled());
  return requests;
}
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const click = (label: string) =>
  act(async () => {
    const actions = [...host.querySelectorAll<HTMLElement>('button,[role="tab"]')];
    actions.find((el) => el.textContent?.replace(/\s/g, '') === label)!.click();
  });
const fieldTitles = () => [...host.querySelectorAll('thead th')].map((el) => el.textContent).filter(Boolean);
const grants = ['TenantBase.OnboardingIntegration'];

it('缺少融入入口权时直达也不读取数据', async () => {
  expect(await visit(['TenantBase.EmploymentRecord'])).toEqual([]);
  expect(host.textContent).toContain(ui.denied);
});

it('计划名被裁剪时仍可查询任务，计划不可见时提示找不到且可返回', async () => {
  const result = { items: [{ id: 'plan-id' }], todos: [] };
  const missing = Response.json({ error: { code: 'NOT_FOUND', message: '合成明细' } }, { status: 404 });
  await visit(grants, result, missing, result);
  expect(host.textContent).not.toMatch(/plan-id|融入方案/);
  await click('查看任务');
  expect(host.textContent).toContain(ui.missing);
  expect(host.textContent).not.toContain('合成明细');
  await click(ui.back);
  expect(host.textContent).toContain('查看任务');
});

it('从本人计划进入可见任务，按返回字段展示，返回列表遇 403 不保留任务或拒绝明细', async () => {
  const plan = { id: 'plan-id', name: { 'zh-CN': '合成方案' } };
  const completedAt = '2026-12-12T23:30:00Z';
  const task = { id: 'task-id', name: '合成任务', status: 'scheduled', dueOn: '2026-12-12', completedAt };
  const requests = await visit(grants, { items: [plan], todos: [] }, { ...plan, tasks: [task] });
  expect(requests).toEqual([plans + first]);
  expect(host.textContent).toContain('合成方案');
  await click('查看任务');
  expect(requests[1]).toBe(plans + '/plan-id' + first);
  expect(fieldTitles()).toEqual(['任务名称', '任务状态', '截止日期', '完成日期']);
  const cells = [...host.querySelectorAll('tbody td')].map((el) => el.textContent);
  expect(cells.slice(0, 4)).toEqual(['合成任务', '未开始', '2026-12-12', '2026-12-13']);
  expect(host.textContent).not.toMatch(/-id|提交/);
  await click(ui.back);
  expect(host.textContent).toContain(ui.denied);
  expect(host.textContent).not.toMatch(/合成|2026/);
});

it('没有本人计划仍可看受托待办，按待办满页翻页，拒权时清除旧值', async () => {
  const todos = Array.from({ length: 15 }, (_, i) => ({ id: String(i), name: '合成待办' + i, dueOn: '2026-12-21' }));
  const result = { items: [], todos };
  const second = Array.from({ length: 15 }, (_, i) => ({ id: 'n' + i, name: '新待办' + i, dueOn: '2026-12-22' }));
  const requests = await visit(grants, result, result, { items: [], todos: second });
  expect(host.textContent).toContain(ui.empty);
  expect(host.textContent).not.toContain('合成待办');
  await click('办理人待办');
  expect(fieldTitles()).toEqual(['任务名称', '截止日期']);
  expect(host.textContent).toContain('合成待办14');
  expect(host.textContent).toContain('2026-12-21');
  await click(ui.next);
  expect(requests.at(-1)).toBe(plans + '?page=2&pageSize=15');
  for (const value of ['新待办14', '2026-12-22']) expect(host.textContent).toContain(value);
  expect(host.textContent).not.toMatch(/合成待办|2026-12-21/);
  await click(ui.next);
  expect(requests.at(-1)).toBe(plans + '?page=3&pageSize=15');
  expect(host.textContent).toContain(ui.denied);
  expect(host.textContent).not.toMatch(/合成|新待办|2026/);
});
