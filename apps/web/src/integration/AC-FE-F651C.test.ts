// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useNavigate } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { AppPages } from '../foundation/AppPages.js';
import { ui } from '../foundation/messages.js';
import { PermissionsProvider } from '../foundation/Permissions.js';
import { SessionProvider, type Session } from '../foundation/Session.js';
import { confirmedText } from './StartPlans.js';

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
// 测试里模拟浏览器后退：拿到路由的 navigate（同 AC-FE-F651B）。
let go: (delta: number) => void;
function History() {
  const navigate = useNavigate();
  go = (delta) => void navigate(delta);
  return null;
}
const back = () => act(async () => go(-1));
const forward = () => act(async () => go(1));
// 每个用例一个合成身份：模块级存储的恢复槽按（租户 + 身份）隔离，用例之间不串锁，同一用例内仍共享。
let identities = 0;
async function openPage(replies: Record<string, Reply[]>, entries = ['/integration?view=not-started']) {
  const current = { ...session, identityKey: `starter-${++identities}` };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {} }));
  const sent: Sent[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/permission/me/snapshot')) {
      const entryObjects = ['TenantBase.EmploymentRecord', 'TenantBase.OnboardingIntegration'];
      return Response.json({
        session: { ...current, userId: current.identityKey },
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
  const router = h(MemoryRouter, { initialEntries: entries }, h(History), h(AppPages));
  await act(async () =>
    root.render(h(SessionProvider, { session: current, children: h(PermissionsProvider, { children: router }) })),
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
const key = (sent: Sent[]) => posts(sent)[0]!.headers.get('idempotency-key')!;
const resultPath = (id: string) => `/api/tenant/commands/${id}/result`;
const reads = (sent: Sent[], path: string) => sent.filter((item) => item.path === path).length;
// 形状照 F-120 + 融入结果投影：批量只有摘要（businessId / revision 为空、httpStatus 200），没有逐条结果。
const summary = (commandId: string, batch: boolean) =>
  Response.json({
    ...{ commandId, status: 'succeeded', commandType: `POST ${base}/plans${batch ? '/start-batch' : ''}` },
    ...{ businessType: null, businessId: batch ? null : uuid(901), revision: batch ? null : 1 },
    ...{ httpStatus: batch ? 200 : 201, completedAt: '2026-04-01T00:00:00Z' },
  });
// 形状照 F-120 validRollback：台账写入阶段已确认回滚，原命令未执行。
const rolledBack = (commandId: string) =>
  Response.json({
    ...{ commandId, status: 'not_executed', commandType: `POST ${base}/plans`, businessType: null },
    ...{ businessId: null, revision: null, httpStatus: 503, completedAt: '2026-04-01T00:00:00Z' },
  });
const unknown = () => Response.json({ error: { code: 'INTERNAL' } }, { status: 503 });
const openSingle = () => click('发起融入计划', host);
const openBatch =
  (...rows: number[]) =>
  async () => {
    for (const index of rows) await checkRow(index);
    await click('批量发起融入计划', host);
  };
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
  expect(lines).toEqual(['合成新人1发起成功', '合成新人2没有匹配的融入方案', '合成新人3员工信息已变更，请刷新后重试']);
  // 后端按当前范围滤掉的目标只留匿名提示，整个弹窗不出现其姓名、工号（r1 P2-1）。
  expect(dialog().textContent).toContain('另有 1 人未返回结果');
  expect(dialog().textContent).not.toMatch(/合成新人4|ZZ4/);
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
  sent.length = 0;
  // 结果查询路径不在融入前缀下，按完整路径应答。
  replies[resultPath(id)] = [summary(id, false)];
  await click('查询结果', dialog());
  expect(sent.map((item) => item.path)).toContain(`/api/tenant/commands/${id}/result`);
  expect(posts(sent)).toHaveLength(0);
  expect(dialog().textContent).toContain('合成新人1已确认发起成功');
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

it('AC-FE-F651C 发起被拒 403 且列表重读也 403：整页清屏，弹窗连同人员与拒绝明细一起收起', async () => {
  const denied = { error: { code: 'FORBIDDEN', message: '合成拒绝明细' } };
  const sent = await openPage({
    '/views': [counts(), counts()],
    [list]: [page(row(1)), Response.json(denied, { status: 403 })],
    '/plans': [Response.json(denied, { status: 403 })],
  });
  await click('发起融入计划', host);
  await click('确定', dialog());
  // 列表重读也 403：整页按统一清屏收起弹窗，页面明确提示无权限；旧的人员姓名与服务端拒绝明细都不留。
  expect(host.textContent).toContain(ui.denied);
  expect(document.body.textContent).not.toMatch(/合成新人1|合成拒绝明细/);
  expect(posts(sent)).toHaveLength(1);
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

// 批量全员失败与部分失败，回查拿到的是同一份摘要（结果投影不带逐条 items），两种情形走同一条断言。
it('AC-FE-F651C 批量结果未知后回查（全员失败 / 部分失败）：只有批次摘要，不提示发起成功，按原命令 ID 不另发写请求', async () => {
  const replies: Record<string, Reply[]> = {
    '/views': [counts(2), counts(2)],
    [list]: [page(row(1), row(2)), page(row(1), row(2))],
    '/plans/start-batch': [unknown()],
  };
  const sent = await openPage(replies);
  await openBatch(0, 1)();
  await click('确定', dialog());
  replies[resultPath(key(sent))] = [summary(key(sent), true)];
  await click('查询结果', dialog());
  expect(sent.map((item) => item.path)).toContain(resultPath(key(sent)));
  expect(dialog().textContent).toContain('批次已处理');
  expect(dialog().textContent).not.toContain('发起成功');
  expect(posts(sent)).toHaveLength(1);
  expect(reads(sent, '/views')).toBe(2);
});

it.each([
  ['单个转批量', openSingle, openBatch(0, 1), false, '合成新人1已确认发起成功'],
  ['批量转单个', openBatch(0, 1), openSingle, true, '批次已处理'],
  ['部分重叠批次', openBatch(0, 1), openBatch(0, 2), true, '批次已处理'],
])('AC-FE-F651C 交叉回查（%s）：按原命令落定，重读列表与计数、清空勾选，旧选择不能直接重提', async (...args) => {
  const [, first, second, batch, text] = args;
  const replies: Record<string, Reply[]> = {
    '/views': [counts(3), counts(3)],
    [list]: [page(row(1), row(2), row(3)), page(row(1), row(2), row(3))],
    [batch ? '/plans/start-batch' : '/plans']: [unknown()],
  };
  const sent = await openPage(replies);
  await first();
  await click('确定', dialog());
  await click('关闭', dialog());
  await second();
  expect(dialog().textContent).toContain('结果待确认');
  replies[resultPath(key(sent))] = [summary(key(sent), batch)];
  await click('查询结果', dialog());
  expect(dialog().textContent).toContain(text);
  expect(buttons(dialog())).not.toContain('确定');
  expect(posts(sent)).toHaveLength(1);
  expect(reads(sent, '/views')).toBe(2);
  expect(host.querySelectorAll('tr.ant-table-row input:checked')).toHaveLength(0);
});

it.each([
  [201, '发起成功'],
  [403, ui.denied],
  [404, ui.missing],
])('AC-FE-F651C 提交在途不能关窗，迟到的 %s 落在同一弹窗', async (status, text) => {
  let finish!: (response: Response) => void;
  const sent = await openPage({
    '/views': [counts(), counts()],
    [list]: [page(row(1)), page(row(1))],
    '/plans': [new Promise((resolve) => (finish = resolve))],
  });
  await openSingle();
  await click('确定', dialog());
  await click('关闭', dialog());
  expect(document.querySelector('.ant-modal-close')).toBeNull();
  expect(dialog().textContent).toContain('处理中');
  const body = status === 201 ? { id: uuid(901), revision: 1, status: 'active' } : { error: { code: 'X' } };
  await act(async () => finish(Response.json(body, { status })));
  expect(dialog().textContent).toContain(text);
  expect(buttons(dialog())).not.toContain('确定');
  if (status !== 201) expect(dialog().textContent).not.toContain('合成新人1');
  expect(posts(sent)).toHaveLength(1);
});

it('AC-FE-F651C 结果查询 404 仍待确认；查询被拒 403 清掉人员展示并重读，命令锁不解', async () => {
  const replies: Record<string, Reply[]> = {
    '/views': [counts(2), counts(1)],
    [list]: [page(row(1), row(2)), page(row(2))],
    '/plans': [unknown()],
  };
  const sent = await openPage(replies);
  await openSingle();
  await click('确定', dialog());
  const denied = { error: { code: 'FORBIDDEN', message: '合成拒绝明细' } };
  replies[resultPath(key(sent))] = [Response.json({}, { status: 404 }), Response.json(denied, { status: 403 })];
  await click('查询结果', dialog());
  expect(dialog().textContent).toContain('合成新人1');
  expect(reads(sent, '/views')).toBe(1);
  await click('查询结果', dialog());
  expect(dialog().textContent).toContain(ui.denied);
  expect(dialog().textContent).toContain('结果待确认');
  expect(document.body.textContent).not.toMatch(/合成新人1|合成拒绝明细/);
  expect(reads(sent, '/views')).toBe(2);
  expect(posts(sent)).toHaveLength(1);
});

it('AC-FE-F651C 发起成功后列表单独 403：整页清屏，回执弹窗不留人员', async () => {
  await openPage({
    '/views': [counts(), counts()],
    [list]: [page(row(1)), Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })],
    '/plans': [Response.json({ id: uuid(901), revision: 1, status: 'active' }, { status: 201 })],
  });
  await openSingle();
  await click('确定', dialog());
  expect(host.textContent).toContain(ui.denied);
  expect(document.body.textContent).not.toContain('合成新人1');
});

it('AC-FE-F651C 只有批量发起权限：有勾选与批量入口，无单个按钮也无空操作列', async () => {
  await openPage({ '/views': [counts(2)], [list]: [page(row(1, ['startBatch']), row(2, ['startBatch']))] });
  expect(buttons(host)).not.toContain('发起融入计划');
  expect([...host.querySelectorAll('th')].map((node) => node.textContent)).not.toContain('操作');
  await checkRow(0);
  expect(buttons(host)).toContain('批量发起融入计划');
});

it.each([
  ['成功', true],
  ['被拒 403', false],
])('AC-FE-F651C 交叉回查在途不能关窗（%s）：旧选择不能再提交，拒权后不留人员且命令仍锁定', async (_, ok) => {
  let finish!: (response: Response) => void;
  const replies: Record<string, Reply[]> = {
    '/views': [counts(2), counts(1)],
    [list]: [page(row(1), row(2)), page(row(2))],
    '/plans': [unknown()],
  };
  const sent = await openPage(replies);
  await openSingle();
  await click('确定', dialog());
  await click('关闭', dialog());
  await openBatch(0, 1)();
  replies[resultPath(key(sent))] = [new Promise((resolve) => (finish = resolve))];
  await click('查询结果', dialog());
  await click('关闭', dialog());
  expect(document.querySelector('.ant-modal-close')).toBeNull();
  expect(dialog().textContent).toContain('合成新人2');
  const denied = Response.json({ error: { code: 'FORBIDDEN', message: '合成拒绝明细' } }, { status: 403 });
  await act(async () => finish(ok ? summary(key(sent), false) : denied));
  expect(buttons(dialog())).not.toContain('确定');
  expect(dialog().textContent).toContain(ok ? '合成新人1已确认发起成功' : '结果待确认');
  if (!ok) expect(dialog().textContent).not.toMatch(/合成新人|合成拒绝明细/);
  expect(host.querySelectorAll('tr.ant-table-row input:checked')).toHaveLength(0);
  expect(posts(sent)).toHaveLength(1);
});

// 单个甲与批量 [甲] 共用同一条目：交叉与否要看原命令与当前入口的类型，不能只看条目（r3 P2-3b）。
it.each([
  ['单个转批量，勾选甲乙', openBatch(0, 1), true],
  ['单个转批量，仅勾选甲', openBatch(0), true],
  ['原单个入口', openSingle, false],
])('AC-FE-F651C 回查确认原命令未执行（%s）：交叉入口清空旧勾选并重读，原入口保留输入可改正重提', async (...args) => {
  const [, second, cross] = args;
  const replies: Record<string, Reply[]> = {
    '/views': [counts(2), counts(2)],
    [list]: [page(row(1), row(2)), page(row(1), row(2))],
    '/plans': [unknown()],
  };
  const sent = await openPage(replies);
  await openSingle();
  await click('确定', dialog());
  await click('关闭', dialog());
  await second();
  replies[resultPath(key(sent))] = [rolledBack(key(sent))];
  await click('查询结果', dialog());
  // 同一拒绝只留一个提示出口（r4 P2-8：仅勾选甲时共用条目，内核状态与落定提示曾各出一次）。
  const alerts = [...dialog().querySelectorAll('[role="alert"]')].map((node) => node.textContent);
  expect(alerts.filter((text) => text?.includes('已确认原命令未执行，请核对后重新提交'))).toHaveLength(1);
  expect(buttons(dialog()).includes('确定')).toBe(!cross);
  expect(reads(sent, '/views')).toBe(cross ? 2 : 1);
  expect(reads(sent, list)).toBe(cross ? 2 : 1);
  expect(host.querySelectorAll('tr.ant-table-row input:checked')).toHaveLength(0);
  expect(posts(sent)).toHaveLength(1);
});

it('AC-FE-F651C 回执弹窗留着时后退到列表单独 403 的视图：整页清屏，不留回执与人员', async () => {
  const tasks = '/views/tasks?page=1&pageSize=15';
  await openPage(
    {
      '/views': [counts(), counts(), counts()],
      [list]: [page(row(1)), page()],
      [tasks]: [Response.json({ error: { code: 'FORBIDDEN', message: '合成拒绝明细' } }, { status: 403 })],
      '/plans': [Response.json({ id: uuid(901), revision: 1, status: 'active' }, { status: 201 })],
    },
    ['/integration?view=tasks', '/integration?view=not-started'],
  );
  await openSingle();
  await click('确定', dialog());
  expect(dialog().textContent).toContain('发起成功');
  await back();
  expect(host.textContent).toContain(ui.denied);
  expect(document.querySelector('.ant-modal')).toBeNull();
  expect(document.body.textContent).not.toMatch(/合成新人1|发起成功|合成拒绝明细/);
});

// r3 P2-7：在途时后退到列表 403 的视图、再前进重开，迟到结果由重开的、锁在同一条命令上的弹窗接手。
it.each([
  ['提交迟到 201', false, true],
  ['提交迟到 403', false, false],
  ['交叉查询迟到成功', true, true],
  ['交叉查询迟到 403', true, false],
])('AC-FE-F651C 在途后退再前进重开（%s）：迟到结果落在新弹窗，不重复提交、拒权不留人员', async (...args) => {
  const [, query, ok] = args;
  let finish!: (response: Response) => void;
  const late = new Promise<Response>((resolve) => (finish = resolve));
  const replies: Record<string, Reply[]> = {
    '/views': Array.from({ length: 6 }, () => counts(2)),
    [list]: [page(row(1), row(2)), page(row(1), row(2)), page(row(2))],
    '/views/tasks?page=1&pageSize=15': [Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })],
    '/plans': [query ? unknown() : late],
  };
  const sent = await openPage(replies, ['/integration?view=tasks', '/integration?view=not-started']);
  const reopen = query ? openBatch(0, 1) : openSingle;
  await openSingle();
  await click('确定', dialog());
  if (query) {
    await click('关闭', dialog());
    await reopen();
    replies[resultPath(key(sent))] = [late];
    await click('查询结果', dialog());
  }
  await back();
  expect(document.querySelector('.ant-modal')).toBeNull();
  await forward();
  await reopen();
  expect(buttons(dialog())).toContain('确定');
  const denied = Response.json({ error: { code: 'FORBIDDEN', message: '合成拒绝明细' } }, { status: 403 });
  const success = query
    ? summary(key(sent), false)
    : Response.json({ id: uuid(901), revision: 1, status: 'active' }, { status: 201 });
  await act(async () => finish(ok ? success : denied));
  expect(buttons(dialog())).not.toContain('确定');
  // 提交迟到带直接响应，逐条回执随之转交（r4 P2-7b）；只有查询摘要时才用摘要文案。
  if (ok) expect(dialog().textContent).toContain(query ? '合成新人1已确认发起成功' : '合成新人1发起成功');
  else expect(dialog().textContent).not.toMatch(/合成新人|合成拒绝明细/);
  if (query && !ok) expect(dialog().textContent).toContain('结果待确认');
  expect(host.querySelectorAll('tr.ant-table-row input:checked')).toHaveLength(0);
  if (ok) expect(host.textContent).not.toContain('合成新人1');
  expect(posts(sent)).toHaveLength(1);
});

const tasks403 = () => Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 });
const openSecond = () =>
  act(async () =>
    [...host.querySelectorAll<HTMLElement>('button')]
      .filter((node) => node.textContent?.replace(/\s/g, '') === '发起融入计划')[1]!
      .click(),
  );
// r4 P2-7a：重开的勾选里排在前面的是另一条待确认命令（甲）时，乙的迟到拒绝同样要让这次选择作废，甲的锁照旧。
it.each([
  ['甲、乙，乙提交迟到 403', [0, 1], false],
  ['乙、甲，乙提交迟到 403', [1, 0], false],
  ['甲、乙，乙交叉查询迟到 403', [0, 1], true],
  ['乙、甲，乙交叉查询迟到 403', [1, 0], true],
  ['甲、乙，乙提交迟到 404', [0, 1], false, 404],
])('AC-FE-F651C 重开勾选含多条未确认命令（%s）：乙不残留，甲的命令锁保留', async (...args) => {
  const [, order, query, status = 403] = args;
  let finish!: (response: Response) => void;
  const late = new Promise<Response>((resolve) => (finish = resolve));
  const replies: Record<string, Reply[]> = {
    '/views': Array.from({ length: 6 }, () => counts(2)),
    [list]: [page(row(1), row(2)), page(row(1), row(2)), page(row(1))],
    '/views/tasks?page=1&pageSize=15': [tasks403()],
    '/plans': [unknown(), query ? unknown() : late],
  };
  const sent = await openPage(replies, ['/integration?view=tasks', '/integration?view=not-started']);
  await openSingle();
  await click('确定', dialog());
  await click('关闭', dialog());
  await openSecond();
  await click('确定', dialog());
  if (query) {
    await click('关闭', dialog());
    await openBatch(1)();
    replies[resultPath(posts(sent)[1]!.headers.get('idempotency-key')!)] = [late];
    await click('查询结果', dialog());
  }
  await back();
  await forward();
  await openBatch(...order)();
  expect(dialog().textContent).toContain('合成新人2');
  await act(async () => finish(Response.json({ error: { code: 'FORBIDDEN', message: '合成拒绝明细' } }, { status })));
  expect(dialog().textContent).not.toMatch(/合成新人2|合成拒绝明细/);
  // r5 P2-9：提交被拒只出落定提示，回查被拒只出无权限提示，各一次。
  const notes = [...dialog().querySelectorAll('[role="alert"]')].map((node) => node.textContent);
  expect(notes.filter((text) => /暂无访问权限|页面或记录不存在/.test(text ?? ''))).toHaveLength(1);
  if (status === 404) expect(dialog().textContent).not.toContain('暂无访问权限');
  expect(buttons(dialog())).not.toContain('确定');
  expect(buttons(dialog())).toContain('查询结果');
  expect(host.querySelectorAll('tr.ant-table-row input:checked')).toHaveLength(0);
  expect(host.textContent).not.toContain('合成新人2');
  expect(posts(sent)).toHaveLength(2);
});

// F-732：回查被拒与另一条命令的提交被拒先后落在同一弹窗，两种顺序都两条提示并存、各出一次。
// r1 P2-1：乙迟到的是成功时同理，清屏后的成功提示不再从开窗时的人员里点名。
it.each([
  ['回查被拒→提交被拒', true, 404],
  ['提交被拒→回查被拒', false, 404],
  ['回查被拒→提交成功', true, 201],
  ['提交成功→回查被拒', false, 201],
])('AC-FE-F651C 先后两次落定（%s）：无权限提示与乙的结局都保留，人员清掉、不能再提交', async (...args) => {
  const [, queryFirst, status] = args;
  let finish!: (response: Response) => void;
  const late = new Promise<Response>((resolve) => (finish = resolve));
  const replies: Record<string, Reply[]> = {
    '/views': Array.from({ length: 6 }, () => counts(2)),
    [list]: [page(row(1), row(2)), page(row(1), row(2)), page(row(1)), page(row(1))],
    '/views/tasks?page=1&pageSize=15': [tasks403()],
    '/plans': [unknown(), late],
  };
  const sent = await openPage(replies, ['/integration?view=tasks', '/integration?view=not-started']);
  await openSingle();
  await click('确定', dialog());
  await click('关闭', dialog());
  await openSecond();
  await click('确定', dialog());
  await back();
  await forward();
  await openBatch(0, 1)();
  const forbidden = { error: { code: 'FORBIDDEN', message: '合成拒绝明细' } };
  replies[resultPath(key(sent))] = [Response.json(forbidden, { status: 403 })];
  const missing = { error: { code: 'NOT_FOUND', message: '合成缺失明细' } };
  const query = () => click('查询结果', dialog());
  const started = { id: uuid(902), revision: 1, status: 'active' };
  const reply = status === 404 ? Response.json(missing, { status }) : Response.json(started, { status });
  const reject = () => act(async () => finish(reply));
  for (const step of queryFirst ? [query, reject] : [reject, query]) await step();
  const notes = [...dialog().querySelectorAll('[role="alert"]')].map((node) => node.textContent ?? '');
  expect(notes.filter((text) => text.includes(ui.denied))).toHaveLength(1);
  if (status === 404) expect(notes.filter((text) => text.includes(ui.missing))).toHaveLength(1);
  expect(dialog().textContent).not.toMatch(/合成新人|ZZ|合成拒绝明细|合成缺失明细/);
  const shown = [...dialog().querySelectorAll('[role="status"]')].map((node) => node.textContent);
  if (status === 201) expect(shown.filter((text) => text === '已确认发起成功')).toHaveLength(1);
  expect(buttons(dialog())).not.toContain('确定');
  expect(posts(sent)).toHaveLength(2);
});

const denied = () =>
  [...dialog().querySelectorAll('[role="alert"]')].filter((node) => node.textContent?.includes(ui.denied));
// r1 P2-2：回查被拒过的弹窗，无权限提示只看 gone.denied，不随占槽命令的状态（在途 / 落定成功）收起。
it('AC-FE-F651C 甲提交在途时乙回查被拒：无权限提示出且只出一次，甲落定后仍在，乙仍锁定', async () => {
  let finishA!: (response: Response) => void;
  let finishB!: (response: Response) => void;
  const replies: Record<string, Reply[]> = {
    '/views': Array.from({ length: 8 }, () => counts(2)),
    [list]: Array.from({ length: 8 }, () => page(row(1), row(2))),
    '/views/tasks?page=1&pageSize=15': [tasks403(), tasks403()],
    '/plans': [unknown(), new Promise((resolve) => (finishA = resolve))],
  };
  const sent = await openPage(replies, ['/integration?view=tasks', '/integration?view=not-started']);
  await openSecond();
  await click('确定', dialog());
  await click('关闭', dialog());
  await openSecond();
  replies[resultPath(key(sent))] = [new Promise((resolve) => (finishB = resolve))];
  await click('查询结果', dialog());
  await back();
  await forward();
  await openSingle();
  await click('确定', dialog());
  await back();
  await forward();
  await openBatch(0, 1)();
  await act(async () => finishB(Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })));
  expect(denied()).toHaveLength(1);
  expect(dialog().textContent).not.toMatch(/合成新人|ZZ/);
  await act(async () => finishA(Response.json({ id: uuid(901), revision: 1, status: 'active' }, { status: 201 })));
  expect(denied()).toHaveLength(1);
  expect(dialog().textContent).not.toMatch(/合成新人|ZZ/);
  expect(buttons(dialog())).not.toContain('确定');
  expect(buttons(dialog())).toContain('查询结果');
  expect(posts(sent)).toHaveLength(2);
});

it.each([
  ['单个', false],
  ['批量', true],
])('AC-FE-F651C %s回查被拒后再查确认成功：无权限提示仍只出一次，命令解锁，不另发 POST', async (_, many) => {
  const replies: Record<string, Reply[]> = {
    '/views': [counts(2), counts(1), counts(1)],
    [list]: [page(row(1), row(2)), page(row(2)), page(row(2))],
    [many ? '/plans/start-batch' : '/plans']: [unknown()],
  };
  const sent = await openPage(replies);
  await (many ? openBatch(0, 1) : openSingle)();
  await click('确定', dialog());
  const forbidden = Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 });
  replies[resultPath(key(sent))] = [forbidden, summary(key(sent), many)];
  await click('查询结果', dialog());
  await click('查询结果', dialog());
  expect(denied()).toHaveLength(1);
  expect(dialog().textContent).toContain(many ? '批次已处理' : '已确认发起成功');
  expect(dialog().textContent).not.toMatch(/合成新人|ZZ|结果待确认/);
  expect(buttons(dialog())).not.toContain('查询结果');
  expect(buttons(dialog())).not.toContain('确定');
  expect(posts(sent)).toHaveLength(1);
});

// F-733：单个命令回查落定成功，提示点名本弹窗里属于该命令目标的人（显示规则同逐条回执），其余人员不点名。
it.each([
  ['重叠认领：乙的单个命令落在批量 [甲, 乙]', true],
  ['本弹窗自己的单个命令', false],
])('AC-FE-F651C 回查落定成功点名目标（%s）', async (_, overlap) => {
  const replies: Record<string, Reply[]> = {
    '/views': [counts(2), counts(2)],
    [list]: [page(row(1), row(2)), page(row(1), row(2))],
    '/plans': [unknown()],
  };
  const sent = await openPage(replies);
  await (overlap ? openSecond : openSingle)();
  await click('确定', dialog());
  if (overlap) await click('关闭', dialog());
  if (overlap) await openBatch(0, 1)();
  replies[resultPath(key(sent))] = [summary(key(sent), false)];
  await click('查询结果', dialog());
  const notes = [...dialog().querySelectorAll('[role="status"]')].map((node) => node.textContent);
  expect(notes.filter((text) => text === `合成新人${overlap ? 2 : 1}已确认发起成功`)).toHaveLength(1);
  if (overlap) expect(dialog().textContent).not.toMatch(/合成新人1|ZZ1/);
  expect(posts(sent)).toHaveLength(1);
});

// F-733：目标不在本弹窗所选里时只给人数。现有入口认领时单个命令的目标总在本弹窗勾选里，界面走不到，按函数验。
it('AC-FE-F651C 落定成功的目标不在本弹窗所选里：不出姓名、工号，只给人数', () => {
  const text = confirmedText({ staffId: uuid(3) }, [row(1), row(2)]);
  expect(text).toBe('其他 1 人已确认发起成功');
  expect(text).not.toMatch(/合成新人|ZZ/);
  expect(confirmedText({ staffId: uuid(2) }, [row(1), row(2)])).toBe('合成新人2已确认发起成功');
});

// r4 P2-7b：迟到的直接响应带逐条回执，同一命令、同一目标集合重开时一并转交，不退回摘要文案。
it.each([
  ['批量：甲成功、乙方案未匹配', true],
  ['单个：导师不可用', false],
])('AC-FE-F651C 在途后退再前进重开，迟到直接响应（%s）：逐条结果与原因照常显示', async (_, many) => {
  let finish!: (response: Response) => void;
  const replies: Record<string, Reply[]> = {
    '/views': Array.from({ length: 6 }, () => counts(2)),
    [list]: [page(row(1), row(2)), page(row(1), row(2)), page(row(2))],
    '/views/tasks?page=1&pageSize=15': [tasks403()],
    [many ? '/plans/start-batch' : '/plans']: [new Promise((resolve) => (finish = resolve))],
  };
  const sent = await openPage(replies, ['/integration?view=tasks', '/integration?view=not-started']);
  const reopen = many ? openBatch(0, 1) : openSingle;
  await reopen();
  await click('确定', dialog());
  await back();
  await forward();
  await reopen();
  const items = [
    { id: uuid(1), revision: 1, status: 'active' },
    { id: uuid(2), status: 'failed', code: 'INTEGRATION_SCHEME_NOT_MATCHED' },
  ];
  const mentor = { id: uuid(901), revision: 1, status: 'active', code: 'INTEGRATION_MENTOR_UNAVAILABLE' };
  await act(async () => finish(many ? Response.json({ items }) : Response.json(mentor, { status: 201 })));
  const lines = [...dialog().querySelectorAll('tbody tr')].map((node) => node.textContent);
  const expected = ['合成新人1发起成功（导师不可用，请另行安排）'];
  expect(lines).toEqual(many ? ['合成新人1发起成功', '合成新人2没有匹配的融入方案'] : expected);
  expect(dialog().textContent).not.toMatch(/逐条结果尚未取得|已确认发起成功/);
  expect(buttons(dialog())).not.toContain('确定');
  expect(posts(sent)).toHaveLength(1);
});
