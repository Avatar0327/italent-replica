// @vitest-environment happy-dom
// F-737：整页刷新（模块重新加载、localStorage 保留）后，分批同步只续提剩余批次，结果未知的命令仍给“查询结果”。
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { ui } from '../foundation/messages.js';
import { messages as kernel } from '../foundation/forms/messages.js';
import type { Session } from '../foundation/Session.js';
import { m } from './messages.js';

const base = '/api/tenant/onboarding/integration';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const host = document.createElement('div');
let root: Root | undefined;
type Reply = Response | (() => Promise<Response>);
interface Sent {
  path: string;
  method: string;
  key: string | null;
  ifMatch: string | null;
  body: unknown;
}
let identities = 0;
/** 每个用例一个合成身份；同一用例内的“刷新”沿用它，恢复记录按（租户 + 身份）找回。 */
function user(): Session {
  const identityKey = `f737-${++identities}`;
  return {
    tenantId: 'tenant',
    identityKey,
    timezone: 'Asia/Shanghai',
    tenantName: '',
    displayName: '',
    source: 'server',
  };
}
/** 打开页面；refresh 为真时先卸载并重新加载全部页面模块（模块级存储清空，localStorage 保留）。 */
async function boot(session: Session, replies: Record<string, Reply[]>, sent: Sent[], entry: string) {
  if (root) await act(() => root!.unmount());
  vi.resetModules();
  const [{ AppPages }, { PermissionsProvider }, { SessionProvider }] = await Promise.all([
    import('../foundation/AppPages.js'),
    import('../foundation/Permissions.js'),
    import('../foundation/Session.js'),
  ]);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {} }));
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/permission/me/snapshot')) {
      const entryObjects = ['TenantBase.EmploymentRecord', 'TenantBase.OnboardingIntegration'];
      return Response.json({
        session: { ...session, userId: session.identityKey },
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
    const reply = replies[path]?.shift();
    if (!reply) throw new Error(`未预置响应：${method} ${path}`);
    return typeof reply === 'function' ? reply() : reply;
  });
  document.body.append(host);
  root = createRoot(host);
  const router = h(MemoryRouter, { initialEntries: [entry], children: h(AppPages) });
  await act(async () =>
    root!.render(h(SessionProvider, { session, children: h(PermissionsProvider, { children: router }) })),
  );
  await act(async () => vi.dynamicImportSettled());
}
afterEach(async () => {
  if (root) await act(() => root!.unmount());
  root = undefined;
  host.remove();
  document.body.innerHTML = '';
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const text = (node: Element | null | undefined) => (node?.textContent ?? '').replace(/\s/g, '');
const buttons = (scope: string, label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(`${scope} button`)].filter((node) => text(node) === label);
const click = (scope: string, label: string) => act(async () => buttons(scope, label)[0]!.click());
const drawer = () => text(document.querySelector('.detail-drawer'));
const posts = (sent: Sent[]) => sent.filter((each) => each.method === 'POST');
const ids = (post?: Sent) => (post!.body as { targets: { id: string }[] }).targets.map((each) => each.id);
const result = (commandId: string, extra: object) =>
  Response.json({
    ...{ commandId, status: 'succeeded', commandType: 'x', businessType: null, businessId: null, revision: null },
    ...{ httpStatus: 200, completedAt: '2026-04-01T00:00:00Z', ...extra },
  });
const refusal = (status: number) => Response.json({ error: { code: 'X', message: '合成拒绝明细' } }, { status });
const offline = () => Promise.reject(new TypeError('合成断网'));

// —— 计划动作：形状同 AC-FE-F651D（GET /plans/:id 与同步回执）。
const task = (n: number) => ({
  ...{ id: uuid(1000 + n), revision: 1, name: `合成任务${n}`, status: 'open', availableActions: [] },
  ...{ stageKey: 'stage-a', stageName: '合成入职当天', startOn: '2026-03-01', dueOn: '2026-03-02', completedAt: null },
});
const plan = (id: string, revision: number, n = 101) => ({
  ...{ id, revision, cycleId: uuid(21), schemeId: uuid(22), name: { 'zh-CN': '合成方案甲' }, status: 'active' },
  ...{ startOn: '2026-03-01', attempt: 1, snapshot: { stages: [] }, history: [{ id, attempt: 1, status: 'active' }] },
  ...{ employeeName: '合成员工甲', employeeCode: 'ZZ01', availableActions: ['terminate', 'syncTaskText'] },
  tasks: Array.from({ length: n }, (_, i) => task(i)),
});
const listed = (id: string) =>
  Response.json({ items: [{ id, revision: 3, employeeName: '合成员工甲', status: 'active' }], total: 1 });
const planReplies = (id: string, syncs: Reply[], details: number[]): Record<string, Reply[]> => ({
  '/views': [1, 2, 3, 4].map(() => Response.json({ counts: { initiated: 1 } })),
  '/views/initiated?page=1&pageSize=15': [1, 2, 3, 4].map(() => listed(id)),
  [`/plans/${id}`]: details.map((revision) => Response.json(plan(id, revision))),
  [`/plans/${id}/sync-task-text`]: syncs,
});
const openPlan = () =>
  act(async () => [...host.querySelectorAll<HTMLElement>('button')].find((n) => text(n) === '合成员工甲')!.click());
const syncs = (sent: Sent[], id: string) => posts(sent).filter((each) => each.path === `/plans/${id}/sync-task-text`);
const progress = (done: number, left: number) =>
  m.syncPartial.replace('{done}', String(done)).replace('{left}', String(left)).replace(/\s/g, '');

it('AC-FE-F737 101 条同步第 2 批冲突后整页刷新：仍提示进度，续提只发剩余 1 条，不重发已同步的 100 条', async () => {
  const [session, sent, id] = [user(), [] as Sent[], uuid(1)];
  const conflict = Response.json({ error: { code: 'REVISION_CONFLICT', message: '合成冲突' } }, { status: 409 });
  const replies = planReplies(
    id,
    [Response.json({ id, revision: 4 }), conflict, Response.json({ id, revision: 6 })],
    [3, 5, 6],
  );
  await boot(session, replies, sent, '/integration');
  await openPlan();
  await click('.detail-drawer', '同步任务文本');
  expect(syncs(sent, id).map((each) => ids(each).length)).toEqual([100, 1]);
  await boot(session, replies, sent, '/integration');
  await openPlan();
  expect(drawer()).toContain(progress(100, 1));
  await click('.detail-drawer', '同步任务文本');
  const resumed = syncs(sent, id).slice(2);
  expect(resumed.map(ids)).toEqual([[uuid(1100)]]);
  expect(resumed[0]).toMatchObject({ ifMatch: '5' });
  expect(drawer()).not.toContain('分批同步未完成');
});

it('AC-FE-F737 第 2 批结果未知后整页刷新：仍给“查询结果”且锁定；回查 404 保持锁定不重提，确认后整轮完成', async () => {
  const [session, sent, id] = [user(), [] as Sent[], uuid(2)];
  const replies = planReplies(id, [Response.json({ id, revision: 4 }), offline], [3, 5, 5]);
  await boot(session, replies, sent, '/integration');
  await openPlan();
  await click('.detail-drawer', '同步任务文本');
  const lost = syncs(sent, id)[1]!.key!;
  await boot(session, replies, sent, '/integration');
  await openPlan();
  expect(buttons('.detail-drawer', kernel.query)).toHaveLength(1);
  expect(buttons('.detail-drawer', '同步任务文本')[0]!.disabled).toBe(true);
  expect(drawer()).toContain(progress(100, 1));
  replies[`/api/tenant/commands/${lost}/result`] = [refusal(404), result(lost, { businessId: id, revision: 5 })];
  await click('.detail-drawer', kernel.query);
  expect(drawer()).toContain(kernel.resultPending);
  expect(buttons('.detail-drawer', kernel.query)).toHaveLength(1);
  await click('.detail-drawer', kernel.query);
  expect(buttons('.detail-drawer', kernel.query)).toHaveLength(0);
  expect(drawer()).not.toContain('分批同步未完成');
  expect(syncs(sent, id)).toHaveLength(2);
  expect(localStorage.length).toBe(0);
});

// —— 批量发起：形状同 AC-FE-F651C；回查成功行带 F-734 的 items（与直接响应同形状，按当前权限过滤）。
const notStarted = '/views/not-started?page=1&pageSize=15';
const row = (n: number) => ({
  ...{ cycleId: uuid(n), startOn: '2026-04-01', employeeName: `合成新人${n}`, employeeCode: `ZZ${n}` },
  ...{ availableActions: ['start', 'startBatch'], revision: 10 + n },
});
const startReplies = (): Record<string, Reply[]> => ({
  '/views': [1, 2, 3, 4].map(() => Response.json({ counts: { initiated: 0, 'not-started': 2 } })),
  [notStarted]: [1, 2, 3, 4].map(() => Response.json({ items: [row(1), row(2)], total: 2 })),
  '/plans/start-batch': [refusal(503)],
});
const dialog = '.ant-modal';
async function batchLost(session: Session, replies: Record<string, Reply[]>, sent: Sent[]) {
  const entry = '/integration?view=not-started';
  const pick = async () => {
    for (const box of [...host.querySelectorAll<HTMLElement>('tr.ant-table-row input[type="checkbox"]')])
      await act(async () => box.click());
    await act(async () =>
      [...host.querySelectorAll<HTMLElement>('button')].find((n) => text(n) === '批量发起融入计划')!.click(),
    );
  };
  await boot(session, replies, sent, entry);
  await pick();
  await click(dialog, '确定');
  await boot(session, replies, sent, entry);
  await pick();
  return posts(sent)[0]!.key!;
}

it('AC-FE-F737 批量发起结果未知后整页刷新：重选同一批仍给“查询结果”，回查带 items 时逐条显示，不重发', async () => {
  const [session, sent, replies] = [user(), [] as Sent[], startReplies()];
  const key = await batchLost(session, replies, sent);
  expect(text(document.querySelector(dialog))).toContain(kernel.restored);
  expect(buttons(dialog, '确定')[0]!.disabled).toBe(true);
  const items = [
    { id: uuid(1), status: 'active', revision: 1 },
    { id: uuid(2), status: 'failed', code: 'INTEGRATION_SCHEME_NOT_MATCHED' },
  ];
  replies[`/api/tenant/commands/${key}/result`] = [result(key, { items })];
  await click(dialog, kernel.query);
  const rows = [...document.querySelectorAll(`${dialog} tr.ant-table-row`)].map(text);
  expect(rows).toEqual(['合成新人1发起成功', `合成新人2${m.start.codes.INTEGRATION_SCHEME_NOT_MATCHED}`]);
  expect(buttons(dialog, kernel.query)).toHaveLength(0);
  expect(posts(sent)).toHaveLength(1);
});

it('AC-FE-F737 批量发起刷新后回查 404：提示查不到，锁与“查询结果”都在、不重提；再查 403 照旧清屏、锁不解', async () => {
  const [session, sent, replies] = [user(), [] as Sent[], startReplies()];
  const key = await batchLost(session, replies, sent);
  replies[`/api/tenant/commands/${key}/result`] = [refusal(404), refusal(403)];
  await click(dialog, kernel.query);
  expect(text(document.querySelector(dialog))).toContain(kernel.resultPending);
  expect(buttons(dialog, kernel.query)).toHaveLength(1);
  expect(buttons(dialog, '确定')[0]!.disabled).toBe(true);
  expect(text(document.querySelector(dialog))).toContain('合成新人1');
  await click(dialog, kernel.query);
  expect(text(document.querySelector(dialog))).toContain(ui.denied);
  expect(text(document.querySelector(dialog))).not.toMatch(/合成新人1|合成拒绝明细/);
  expect(buttons(dialog, kernel.query)).toHaveLength(1);
  expect(posts(sent)).toHaveLength(1);
});
