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
type Sent = { path: string; method: string; key: string | null; ifMatch: string | null; body: unknown };
let identities = 0;
/** 每个用例一个合成身份；同一用例内的“刷新”沿用它，恢复记录按（租户 + 身份）找回。 */
const user = (): Session => ({
  ...{ tenantId: 'tenant', identityKey: `f737-${++identities}`, timezone: 'Asia/Shanghai' },
  ...{ tenantName: '', displayName: '', source: 'server' },
});
/** 打开页面：先卸载并重新加载全部页面模块，模拟整页刷新（模块级存储清空，localStorage 保留）；keep 时沿用页面模块。 */
async function boot(session: Session, replies: Record<string, Reply[]>, sent: Sent[], entry: string, keep = false) {
  if (root) await act(() => root!.unmount());
  if (!keep) vi.resetModules();
  const [{ AppPages }, { PermissionsProvider }, { SessionProvider }] = await Promise.all([
    import('../foundation/AppPages.js'),
    import('../foundation/Permissions.js'),
    import('../foundation/Session.js'),
  ]);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {} }));
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/permission/me/snapshot')) {
      const apps = [{ app: 'transfer', visible: true, entryObjects: ['TenantBase.OnboardingIntegration'] }];
      return Response.json({ session: { ...session, userId: session.identityKey }, apps, scope: [], adminMenus: [] });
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
  const router = h(PermissionsProvider, {
    children: h(MemoryRouter, { initialEntries: [entry], children: h(AppPages) }),
  });
  await act(async () => root!.render(h(SessionProvider, { session, children: router })));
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
  Reflect.deleteProperty(navigator, 'locks');
});

const text = (node: Element | null | undefined) => (node?.textContent ?? '').replace(/\s/g, '');
const buttons = (scope: string, label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(`${scope} button`)].filter((node) => text(node) === label);
const click = (scope: string, label: string) => act(async () => buttons(scope, label)[0]!.click());
const press = (label: string) => click('', label);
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
const syncs = (sent: Sent[], id: string) => posts(sent).filter((each) => each.path === `/plans/${id}/sync-task-text`);
const progress = (done: number, left: number) =>
  m.syncPartial.replace('{done}', String(done)).replace('{left}', String(left)).replace(/\s/g, '');
it('AC-FE-F737 101 条同步第 2 批冲突后整页刷新：仍提示进度，续提只发剩余 1 条，不重发已同步的 100 条', async () => {
  const [session, sent, id] = [user(), [] as Sent[], uuid(1)];
  const conflict = Response.json({ error: { code: 'REVISION_CONFLICT', message: '合成冲突' } }, { status: 409 });
  const receipt = (revision: number) => Response.json({ id, revision });
  const replies = planReplies(id, [receipt(4), conflict, receipt(6)], [3, 5, 6]);
  await boot(session, replies, sent, '/integration');
  await press('合成员工甲');
  await click('.detail-drawer', '同步任务文本');
  expect(syncs(sent, id).map((each) => ids(each).length)).toEqual([100, 1]);
  await boot(session, replies, sent, '/integration');
  await press('合成员工甲');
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
  await press('合成员工甲');
  await click('.detail-drawer', '同步任务文本');
  const lost = syncs(sent, id)[1]!.key!;
  await boot(session, replies, sent, '/integration');
  await press('合成员工甲');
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
const row = (n: number) => ({
  ...{ cycleId: uuid(n), startOn: '2026-04-01', employeeName: `合成新人${n}`, employeeCode: `ZZ${n}` },
  ...{ availableActions: ['start', 'startBatch'], revision: 10 + n },
});
const startReplies = (): Record<string, Reply[]> => ({
  '/views': [1, 2, 3, 4].map(() => Response.json({ counts: { initiated: 0, 'not-started': 2 } })),
  '/views/not-started?page=1&pageSize=15': [1, 2, 3, 4].map(() => Response.json({ items: [row(1), row(2)], total: 2 })),
  '/plans/start-batch': [refusal(503)],
});
const dialog = '.ant-modal';
async function batchLost(session: Session, replies: Record<string, Reply[]>, sent: Sent[]) {
  const entry = '/integration?view=not-started';
  const pick = async () => {
    for (const box of [...host.querySelectorAll<HTMLElement>('tr.ant-table-row input[type="checkbox"]')])
      await act(async () => box.click());
    await press('批量发起融入计划');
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
  const code = 'INTEGRATION_SCHEME_NOT_MATCHED';
  const items = [
    { id: uuid(1), status: 'active', revision: 1 },
    { id: uuid(2), status: 'failed', code },
  ];
  replies[`/api/tenant/commands/${key}/result`] = [result(key, { items })];
  await click(dialog, kernel.query);
  const rows = [...document.querySelectorAll(`${dialog} tr.ant-table-row`)].map(text);
  expect(rows).toEqual(['合成新人1发起成功', `合成新人2${m.start.codes[code]}`]);
  expect(buttons(dialog, kernel.query)).toHaveLength(0);
  expect(posts(sent)).toHaveLength(1);
});
it('AC-FE-F737 批量发起刷新后回查 404 不重提；再查 403 清屏、锁不解；再查成功（带 items）只出匿名落定提示', async () => {
  const [session, sent, replies] = [user(), [] as Sent[], startReplies()];
  const key = await batchLost(session, replies, sent);
  const items = [{ id: uuid(1), status: 'active', revision: 1 }];
  replies[`/api/tenant/commands/${key}/result`] = [refusal(404), refusal(403), result(key, { items })];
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
  await click(dialog, kernel.query);
  expect(text(document.querySelector(dialog))).toContain(m.start.batchSettled);
  expect(text(document.querySelector(dialog))).toContain(ui.denied);
  expect(text(document.querySelector(dialog))).not.toMatch(/合成新人1|合成拒绝明细/);
  expect(buttons(dialog, kernel.query)).toHaveLength(0);
});

// r1：真实后端发起成功后，未发起视图按 NOT EXISTS 排除这些周期，列表为空（views/not-started）。
const pendingKey = 'italent.commands.pending:integration-start';
function list(replies: Record<string, Reply[]>, ...rows: object[]) {
  replies['/views'] = [1, 2, 3].map(() => Response.json({ counts: { initiated: 0, 'not-started': rows.length } }));
  replies['/views/not-started?page=1&pageSize=15'] = [1, 2, 3].map(() => Response.json({ items: rows, total: 2 }));
  replies['/views/initiated?page=1&pageSize=15'] = [Response.json({ items: [], total: 0 })];
}
it('AC-FE-F737 批量全部成功后刷新、列表已空：页面级入口按原命令查询，只出匿名汇总，不重发；记录只存周期 ID', async () => {
  const [session, sent, replies] = [user(), [] as Sent[], startReplies()];
  const key = await batchLost(session, replies, sent);
  const [record] = JSON.parse(localStorage.getItem(pendingKey)!) as { context: unknown }[];
  expect(record!.context).toEqual({ targets: [{ id: uuid(1) }, { id: uuid(2) }] });
  list(replies);
  await boot(session, replies, sent, '/integration?view=not-started');
  expect(host.querySelectorAll('tr.ant-table-row')).toHaveLength(0);
  expect(text(document.body)).toContain('有1条发起融入计划的结果待确认');
  await press('查看');
  const code = 'INTEGRATION_SCHEME_NOT_MATCHED';
  const items = [
    { id: uuid(1), status: 'active', revision: 1 },
    { id: uuid(2), status: 'failed', code },
  ];
  const odd = [{ ...items[0], status: 'in_progress' }, items[1]];
  replies[`/api/tenant/commands/${key}/result`] = [result(key, { items: odd }), result(key, { items })];
  await click(dialog, kernel.query);
  expect(buttons(dialog, kernel.query)).toHaveLength(1);
  await click(dialog, kernel.query);
  expect(text(document.querySelector(dialog))).toContain(`${m.start.started}1人；${m.start.codes[code]}1人`);
  expect(text(document.querySelector(dialog))).not.toContain('合成新人');
  expect([buttons(dialog, kernel.query).length, posts(sent).length, localStorage.getItem(pendingKey)]).toEqual([
    0,
    1,
    null,
  ]);
  expect(text(document.body)).not.toContain('结果待确认');
});
it('AC-FE-F737 待确认入口只查结果：原命令确认未执行后也不出“确定”，不另起命令', async () => {
  const [session, sent, replies] = [user(), [] as Sent[], startReplies()];
  const key = await batchLost(session, replies, sent);
  list(replies);
  await boot(session, replies, sent, '/integration?view=not-started');
  await press('查看');
  replies[`/api/tenant/commands/${key}/result`] = [result(key, { status: 'not_executed', httpStatus: 503 })];
  await click(dialog, kernel.query);
  expect([buttons(dialog, kernel.query).length, buttons(dialog, '确定').length, posts(sent).length]).toEqual([0, 0, 1]);
});
it('AC-FE-F737 待确认发起入口按身份隔离：本人刷新后可见，换身份刷新看不到', async () => {
  const [session, sent, replies] = [user(), [] as Sent[], startReplies()];
  await batchLost(session, replies, sent);
  list(replies);
  await boot(session, replies, sent, '/integration');
  expect(text(document.body)).toContain('有1条发起融入计划的结果待确认');
  await boot(user(), replies, sent, '/integration?view=not-started');
  expect(text(document.body)).not.toContain('结果待确认');
});
it('AC-FE-F737 回查带 items、目标与所选部分重叠（批量或单个）时不解锁；同一批换顺序重选照常逐条显示', async () => {
  const [session, sent, replies] = [user(), [] as Sent[], startReplies()];
  const key = await batchLost(session, replies, sent);
  const items = [
    { id: uuid(1), status: 'active', revision: 1 },
    { id: uuid(2), status: 'failed', code: 'X' },
  ];
  replies[`/api/tenant/commands/${key}/result`] = [1, 2, 3].map(() => result(key, { items }));
  list(replies, row(2));
  await boot(session, replies, sent, '/integration?view=not-started');
  await act(async () => host.querySelector<HTMLElement>('tr.ant-table-row input[type="checkbox"]')!.click());
  await press('批量发起融入计划');
  await click(dialog, kernel.query);
  expect([buttons(dialog, kernel.query).length, !!localStorage.getItem(pendingKey)]).toEqual([1, true]);
  await click(dialog, '关闭');
  await press('发起融入计划');
  await click(dialog, kernel.query);
  expect([buttons(dialog, kernel.query).length, !!localStorage.getItem(pendingKey)]).toEqual([1, true]);
  list(replies, row(2), row(1));
  await boot(session, replies, sent, '/integration?view=not-started');
  for (const box of [...host.querySelectorAll<HTMLElement>('tr.ant-table-row input[type="checkbox"]')])
    await act(async () => box.click());
  await press('批量发起融入计划');
  await click(dialog, kernel.query);
  const rows = [...document.querySelectorAll(`${dialog} tr.ant-table-row`)].map(text);
  expect(rows).toEqual([`合成新人2${m.start.failed('X')}`, '合成新人1发起成功']);
  expect(posts(sent)).toHaveLength(1);
});

/** r2：两个不重叠的批次先后发起、都结果未知（各一条恢复记录）；刷新后列表已空，返回两条命令 ID。 */
async function twoLost(session: Session, replies: Record<string, Reply[]>, sent: Sent[]) {
  replies['/plans/start-batch'] = [refusal(503), refusal(503)];
  for (const n of [1, 2]) {
    list(replies, row(n));
    await boot(session, replies, sent, '/integration?view=not-started');
    await act(async () => host.querySelector<HTMLElement>('tr.ant-table-row input[type="checkbox"]')!.click());
    await press('批量发起融入计划');
    await click(dialog, '确定');
  }
  list(replies);
  await boot(session, replies, sent, '/integration?view=not-started');
  return posts(sent).map((post) => post.key!);
}
const active = (...ns: number[]) => ns.map((n) => ({ id: uuid(n), status: 'active', revision: 1 }));
it('AC-FE-F737 两条待确认批次各有入口：首批一直 404 不挡次批，次批按原命令单独落定', async () => {
  const [session, sent, replies] = [user(), [] as Sent[], {} as Record<string, Reply[]>];
  const [first, second] = await twoLost(session, replies, sent);
  expect(text(document.body)).toContain('有2条发起融入计划的结果待确认');
  expect([buttons('', '查看1').length, buttons('', '查看2').length]).toEqual([1, 1]);
  replies[`/api/tenant/commands/${first}/result`] = [refusal(404), refusal(404)];
  replies[`/api/tenant/commands/${second}/result`] = [result(second!, { items: active(2) })];
  await press('查看1');
  await click(dialog, kernel.query);
  expect(text(document.querySelector(dialog))).toContain(kernel.resultPending);
  await click(dialog, '关闭');
  await press('查看2');
  await click(dialog, kernel.query);
  expect(text(document.querySelector(dialog))).toContain(`${m.start.started}1人`);
  await click(dialog, '关闭');
  expect(text(document.body)).toContain('有1条发起融入计划的结果待确认');
  await press('查看');
  await click(dialog, kernel.query);
  expect(buttons(dialog, kernel.query)).toHaveLength(1);
  const asked = sent.filter((each) => each.path.endsWith('/result')).map((each) => each.path);
  expect(asked).toEqual([first, second, first].map((key) => `/api/tenant/commands/${key}/result`));
  expect(posts(sent)).toHaveLength(2);
});
it('AC-FE-F737 待确认命令落定后删记录在 Web Lock 排队：关窗期间入口不回弹，删完后也不再计入', async () => {
  const [session, sent, replies] = [user(), [] as Sent[], startReplies()];
  const key = await batchLost(session, replies, sent);
  list(replies);
  await boot(session, replies, sent, '/integration?view=not-started');
  let release = () => {};
  const queued = new Promise<void>((resolve) => (release = resolve));
  // 同源别页占着锁：删记录排队，回查结果已在内存落定。
  const request = async (_name: string, _options: object, run: () => unknown) => (await queued, run());
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
  replies[`/api/tenant/commands/${key}/result`] = [result(key, { items: active(1, 2) })];
  await press('查看');
  await click(dialog, kernel.query);
  expect(text(document.body)).not.toContain('结果待确认');
  await click(dialog, '关闭');
  expect([text(document.body).includes('结果待确认'), !!localStorage.getItem(pendingKey)]).toEqual([false, true]);
  await act(async () => release());
  expect([text(document.body).includes('结果待确认'), localStorage.getItem(pendingKey)]).toEqual([false, null]);
});
it('AC-FE-F737 本页落定只排除当前租户、身份下的命令：同页换租户或换身份后，同一命令 ID 的待确认记录仍有入口和计数', async () => {
  const [session, sent, replies] = [user(), [] as Sent[], startReplies()];
  const key = await batchLost(session, replies, sent);
  const saved = localStorage.getItem(pendingKey)!;
  list(replies);
  await boot(session, replies, sent, '/integration?view=not-started');
  replies[`/api/tenant/commands/${key}/result`] = [result(key, { items: active(1, 2) })];
  await press('查看');
  await click(dialog, kernel.query);
  await click(dialog, '关闭');
  expect([text(document.body).includes('结果待确认'), localStorage.getItem(pendingKey)]).toEqual([false, null]);
  // 恢复记录的条目键与恢复槽以 [租户, 身份] 开头（存储里是转义后的 JSON）；同一命令 ID 改挂到别的会话下。
  const own = (each: Session) => JSON.stringify(JSON.stringify([each.tenantId, each.identityKey])).slice(1, -2);
  for (const change of [{ tenantId: 'tenant-b' }, { identityKey: `${session.identityKey}-b` }]) {
    const other = { ...session, ...change };
    localStorage.setItem(pendingKey, saved.replaceAll(own(session), own(other)));
    list(replies);
    await boot(other, replies, sent, '/integration?view=not-started', true);
    expect(text(document.body)).toContain('有1条发起融入计划的结果待确认');
    expect(buttons('', '查看')).toHaveLength(1);
  }
  expect(posts(sent)).toHaveLength(1);
});
