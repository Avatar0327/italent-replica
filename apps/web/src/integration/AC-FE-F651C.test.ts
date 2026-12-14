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
  identityKey: 'starter',
  timezone: 'Asia/Shanghai',
  tenantName: '',
  displayName: '',
  source: 'server',
};
const host = document.createElement('div');
let root: Root;
const base = '/api/tenant/onboarding/integration';
const list = '/views/not-started?page=1&pageSize=15';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const counts = (value = 3) => Response.json({ counts: { initiated: 1, tasks: 0, 'not-started': value } });
// 形状照 GET /views/not-started（NOT_STARTED_ROW + projectEmployeeDisplay + rowActions：startBatch 时带员工 revision）。
const row = (n: number, actions: string[] = ['start', 'startBatch']) => ({
  ...{ cycleId: uuid(n), startOn: '2026-04-01', employeeName: `合成新人${n}`, employeeCode: `ZZ${n}` },
  availableActions: actions,
  ...(actions.includes('startBatch') ? { revision: 10 + n } : {}),
});
const page = (...items: object[]) => Response.json({ items, total: items.length });
type Reply = Response | Promise<Response>;
interface Sent {
  path: string;
  method: string;
  headers: Headers;
  body?: unknown;
}
async function openPage(replies: Record<string, Reply[]>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {} }));
  const sent: Sent[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/permission/me/snapshot')) {
      const entryObjects = ['TenantBase.EmploymentRecord', 'TenantBase.OnboardingIntegration'];
      return Response.json({
        session: { ...session, userId: 'starter' },
        apps: [{ app: 'transfer', visible: true, entryObjects }],
        scope: [],
        adminMenus: [],
      });
    }
    const path = String(url).startsWith(base) ? String(url).slice(base.length) : String(url);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    sent.push({ path, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body });
    const reply = replies[path]?.shift();
    if (!reply) throw new Error(`unexpected ${path}`);
    return reply;
  });
  document.body.append(host);
  root = createRoot(host);
  const router = h(MemoryRouter, { initialEntries: ['/integration?view=not-started'] }, h(AppPages));
  await act(async () =>
    root.render(h(SessionProvider, { session, children: h(PermissionsProvider, { children: router }) })),
  );
  await act(async () => vi.dynamicImportSettled());
  return sent;
}
const buttons = (scope: ParentNode = document) =>
  [...scope.querySelectorAll('button')].map((node) => node.textContent?.replace(/\s/g, ''));
const click = (text: string, scope: ParentNode = document) =>
  act(async () =>
    [...scope.querySelectorAll<HTMLElement>('button')]
      .find((node) => node.textContent?.replace(/\s/g, '') === text)!
      .click(),
  );
const dialog = () => document.querySelector<HTMLElement>('.ant-modal')!;
const checkRow = (index: number) =>
  act(async () => host.querySelectorAll<HTMLElement>('tr.ant-table-row input[type="checkbox"]')[index]!.click());
const posts = (sent: Sent[]) => sent.filter((item) => item.method === 'POST');
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('AC-FE-F651C 单个发起：行按钮按 availableActions 显示，POST /plans 带 staffId 与 If-Match 0，成功后回执并重读列表与计数', async () => {
  const sent = await openPage({
    '/views': [counts(), counts(2)],
    [list]: [page(row(1), row(2, [])), page(row(2, []))],
    '/plans': [Response.json({ id: uuid(901), revision: 1, status: 'active' }, { status: 201 })],
  });
  expect(host.textContent).toContain('合成新人1');
  // 只有带 start 的行出发起按钮。
  expect(buttons(host).filter((text) => text === '发起融入计划')).toHaveLength(1);
  await click('发起融入计划', host);
  expect(dialog().textContent).toContain('合成新人1');
  await click('确定', dialog());
  const [post] = posts(sent);
  expect(post).toMatchObject({ path: '/plans', body: { staffId: uuid(1) } });
  expect(post!.headers.get('if-match')).toBe('0');
  expect(post!.headers.get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/);
  expect(dialog().textContent).toContain('发起成功');
  expect(buttons(dialog())).not.toContain('确定');
  // 发起成功后列表与计数都重读（复用 B 的视图与计数读口）。
  expect(sent.filter((item) => item.path === '/views')).toHaveLength(2);
  expect(sent.filter((item) => item.path === list)).toHaveLength(2);
  await click('关闭', dialog());
  expect(host.textContent).not.toContain('合成新人1');
});

it('AC-FE-F651C 批量发起逐条回执：成功、方案未匹配、版本冲突、未返回回执分别显示，不吞错', async () => {
  const items = [
    { id: uuid(1), revision: 1, status: 'active' },
    { id: uuid(2), status: 'failed', code: 'INTEGRATION_SCHEME_NOT_MATCHED' },
    { id: uuid(3), status: 'failed', code: 'REVISION_CONFLICT' },
  ];
  const sent = await openPage({
    '/views': [counts(4), counts(2)],
    [list]: [page(row(1), row(2), row(3), row(4)), page(row(2), row(3))],
    '/plans/start-batch': [Response.json({ items })],
  });
  for (const index of [0, 1, 2, 3]) await checkRow(index);
  await click('批量发起融入计划', host);
  expect(dialog().textContent).toContain('4');
  await click('确定', dialog());
  const [post] = posts(sent);
  expect(post!.path).toBe('/plans/start-batch');
  expect(post!.headers.get('if-match')).toBe('0');
  expect(post!.body).toEqual({
    targets: [1, 2, 3, 4].map((n) => ({ id: uuid(n), revision: 10 + n })),
  });
  const lines = [...dialog().querySelectorAll('tbody tr')].map((node) => node.textContent);
  expect(lines).toEqual([
    '合成新人1发起成功',
    '合成新人2没有匹配的融入方案',
    '合成新人3员工信息已变更，请刷新后重试',
    '合成新人4未返回结果（无权限或已不可发起）',
  ]);
  expect(sent.filter((item) => item.path === '/views')).toHaveLength(2);
});

it('AC-FE-F651C 未识别的失败码原样带出，不吞错', async () => {
  await openPage({
    '/views': [counts(1), counts(1)],
    [list]: [page(row(1)), page(row(1))],
    '/plans/start-batch': [Response.json({ items: [{ id: uuid(1), status: 'failed', code: 'SOMETHING_NEW' }] })],
  });
  await checkRow(0);
  await click('批量发起融入计划', host);
  await click('确定', dialog());
  expect(dialog().textContent).toContain('发起失败（SOMETHING_NEW）');
});

it('AC-FE-F651C 提交中防重复点击：在途时只发出一次请求', async () => {
  let finish!: (response: Response) => void;
  const sent = await openPage({
    '/views': [counts(), counts()],
    [list]: [page(row(1)), page(row(1))],
    '/plans': [new Promise((resolve) => (finish = resolve))],
  });
  await click('发起融入计划', host);
  await click('确定', dialog());
  await click('确定', dialog());
  expect(posts(sent)).toHaveLength(1);
  expect(dialog().textContent).toContain('处理中');
  await act(async () => finish(Response.json({ id: uuid(901), revision: 1, status: 'active' }, { status: 201 })));
  expect(dialog().textContent).toContain('发起成功');
});

it('AC-FE-F651C 结果未知：只读锁定，关闭重开仍锁定不另发命令，查询结果按原命令 ID 回查', async () => {
  const replies: Record<string, Reply[]> = {
    '/views': [counts(), counts()],
    [list]: [page(row(1)), page(row(1))],
    '/plans': [Response.json({ error: { code: 'INTERNAL' } }, { status: 503 })],
  };
  const sent = await openPage(replies);
  await click('发起融入计划', host);
  await click('确定', dialog());
  expect(dialog().textContent).toContain('结果待确认');
  const id = posts(sent)[0]!.headers.get('idempotency-key')!;
  await click('关闭', dialog());
  await click('发起融入计划', host);
  expect(dialog().textContent).toContain('结果待确认');
  await click('确定', dialog());
  expect(posts(sent)).toHaveLength(1);
  const result = {
    ...{ commandId: id, status: 'succeeded', commandType: 'POST /api/tenant/onboarding/integration/plans' },
    ...{ businessType: null, businessId: uuid(901), revision: 1, httpStatus: 201, completedAt: '2026-04-01T00:00:00Z' },
  };
  sent.length = 0;
  // 结果查询路径不在融入前缀下，按完整路径应答。
  replies[`/api/tenant/commands/${id}/result`] = [Response.json(result)];
  await click('查询结果', dialog());
  expect(sent.map((item) => item.path)).toContain(`/api/tenant/commands/${id}/result`);
  expect(posts(sent)).toHaveLength(0);
  expect(dialog().textContent).toContain('已确认发起成功');
  expect(sent.filter((item) => item.path === '/views')).toHaveLength(1);
});

it('AC-FE-F651C 权限负例：行无发起动作时不出操作列、不出勾选与批量发起', async () => {
  const sent = await openPage({
    '/views': [counts(2)],
    [list]: [page(row(1, []), row(2, []))],
  });
  expect(host.textContent).toContain('合成新人1');
  expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
  expect(host.textContent).not.toMatch(/发起融入计划|批量发起|操作/);
  expect(posts(sent)).toHaveLength(0);
});

it('AC-FE-F651C 权限负例：只有单个发起动作时不出勾选与批量发起', async () => {
  await openPage({
    '/views': [counts(1)],
    [list]: [page(row(1, ['start']))],
  });
  expect(buttons(host)).toContain('发起融入计划');
  expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
  expect(host.textContent).not.toContain('批量发起');
});

it('AC-FE-F651C 权限负例：勾选里有不可批量发起的行时批量按钮置灰，不发请求', async () => {
  const sent = await openPage({
    '/views': [counts(2)],
    [list]: [page(row(1), row(2, ['start']))],
  });
  for (const index of [0, 1]) await checkRow(index);
  const batch = [...host.querySelectorAll<HTMLButtonElement>('button')].find((node) =>
    node.textContent?.includes('批量发起融入计划'),
  );
  expect(batch?.disabled).toBe(true);
  await act(async () => batch!.click());
  expect(document.querySelector('.ant-modal')).toBeNull();
  expect(posts(sent)).toHaveLength(0);
});

it('AC-FE-F651C 发起被拒 403：弹窗提示无权限并清掉所选人员，列表 403 时清屏不留旧行', async () => {
  const denied = { error: { code: 'FORBIDDEN', message: '合成拒绝明细' } };
  const sent = await openPage({
    '/views': [counts(), counts()],
    [list]: [page(row(1)), Response.json(denied, { status: 403 })],
    '/plans': [Response.json(denied, { status: 403 })],
  });
  await click('发起融入计划', host);
  await click('确定', dialog());
  // 明确提示，不静默关窗；旧的人员姓名与服务端拒绝明细都不留。
  expect(dialog().textContent).toContain(ui.denied);
  expect(document.body.textContent).not.toMatch(/合成新人1|合成拒绝明细/);
  expect(buttons(dialog())).not.toContain('确定');
  expect(host.textContent).toContain(ui.denied);
  expect(posts(sent)).toHaveLength(1);
  await click('关闭', dialog());
  expect(document.body.textContent).not.toContain('合成新人1');
});

it('AC-FE-F651C 发起遇 404（员工已不在范围）：弹窗提示并按当前授权重读列表与计数', async () => {
  const sent = await openPage({
    '/views': [counts(2), counts(1)],
    [list]: [page(row(1), row(2)), page(row(2))],
    '/plans': [Response.json({ error: { code: 'NOT_FOUND', message: '合成缺失明细' } }, { status: 404 })],
  });
  await click('发起融入计划', host);
  await click('确定', dialog());
  expect(dialog().textContent).toContain(ui.missing);
  expect(document.body.textContent).not.toMatch(/合成新人1|合成缺失明细/);
  expect(host.textContent).toContain('合成新人2');
  expect(sent.filter((item) => item.path === '/views')).toHaveLength(2);
});
