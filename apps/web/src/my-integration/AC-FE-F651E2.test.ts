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
  identityKey: 'handler',
  timezone: 'Asia/Shanghai',
  tenantName: '',
  displayName: '',
  source: 'server',
};
const object = 'TenantBase.OnboardingIntegration';
const root$ = '/api/tenant/onboarding/my/integration';
const ids = Array.from({ length: 37 }, (_, n) => `00000000-0000-4000-8000-${String(n + 1).padStart(12, '0')}`);
const button = { buttonCode: 'BE16.IntegrationComplete', level: 'detail' };
const full = { update: true, editable: ['formValues'], buttons: [button] };
const formFields = [
  { code: 'note', label: '合成说明', kind: 'text', required: true },
  { code: 'done', label: '合成确认', kind: 'boolean', required: false },
];
// 真实 GET /my/integration/tasks/:id 形状：受托时带 formFields / formValues（integration-task-read.ts projectTask）
const taskOf = (id: string) => ({
  id,
  name: '合成任务',
  description: '合成描述',
  status: 'open',
  revision: 3,
  dueOn: '2026-12-20',
});
const delegated = (id: string) => ({ ...taskOf(id), formFields, formValues: null });
type Call = { method: string; url: string; headers: Headers; body?: string };
type Reply = Response | object | ((url: string) => Response | object | Promise<Response | object>);
let root: Root | undefined;
// 对象权限请求的排队应答：用于延迟或让某次权限复核失败；为空时按 grant 即时应答。
const objectReplies: ((grant: () => Response) => Promise<Response> | Response)[] = [];
const deferred = () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const open = async () => {
    await act(async () => release());
    await settle();
    await settle();
  };
  return { gate, release: open };
};
const host = document.createElement('div');

// 恢复槽由模块级存储持有（关闭重开仍锁定），各用例用不同任务 ID 互不影响。
async function visit(
  grant: typeof full,
  id: string | string[],
  detail: Reply[],
  complete: Reply[] = [],
  results: Reply[] = [],
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {} }));
  const calls: Call[] = [];
  const checks: string[] = [];
  const lists: object[] = [{ items: [], todos: [id].flat().map(taskOf) }];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    if (url.endsWith('/permission/me/snapshot')) {
      const apps = [{ app: 'transfer', visible: true, entryObjects: [object] }];
      return Response.json({ session: { ...session, userId: 'handler' }, apps, scope: [], adminMenus: [] });
    }
    if (url.includes('/permission/me/objects/')) {
      checks.push(url);
      const reply = () =>
        Response.json({
          objectCode: object,
          dataOperations: { view: true, update: grant.update },
          viewableFields: ['id', 'name', 'description', 'status', 'revision', 'dueOn', 'formValues'],
          editableFields: grant.editable,
          buttons: grant.buttons,
        });
      return (objectReplies.shift() ?? reply)(reply);
    }
    calls.push({ method: init.method ?? 'GET', url, headers: new Headers(init.headers), body: init.body as string });
    const queue = url.includes('/complete')
      ? complete
      : url.includes('/commands/')
        ? results
        : url.includes('/tasks/')
          ? detail
          : lists;
    const next = queue.length > 1 ? queue.shift() : queue[0];
    const value = await (typeof next === 'function' ? next(url) : next);
    return value instanceof Response ? value : Response.json(value ?? { items: [], todos: [] });
  });
  document.body.append(host);
  root = createRoot(host);
  const router = h(MemoryRouter, { initialEntries: ['/my-integration'], children: h(AppPages) });
  await act(async () =>
    root!.render(h(SessionProvider, { session, children: h(PermissionsProvider, { children: router }) })),
  );
  await act(async () => vi.dynamicImportSettled());
  await click('办理人待办');
  return { calls, lists, checks };
}
async function leave() {
  await act(() => root?.unmount());
  root = undefined;
  host.remove();
}
afterEach(async () => {
  objectReplies.length = 0;
  await leave();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
async function click(label: string, nth = 0) {
  await act(async () => {
    const all = [...document.body.querySelectorAll<HTMLElement>('button,[role="tab"]')];
    all.filter((el) => el.textContent?.replace(/\s/g, '') === label)[nth]!.click();
  });
  await settle();
}
const text = () => document.body.textContent ?? '';
const hasButton = (label: string) =>
  [...document.body.querySelectorAll('button')].some((el) => el.textContent?.replace(/\s/g, '') === label);
async function type(value: string) {
  const input = document.body.querySelector<HTMLInputElement>('.integration-task input[type="text"],textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const posts = (calls: Call[]) => calls.filter((call) => call.method === 'POST');
const closeDrawer = () => act(async () => document.body.querySelector<HTMLElement>('.ant-drawer-close')!.click());
const drawer = () => document.body.querySelector('.integration-task')?.textContent ?? '';
const draft = () => document.body.querySelector<HTMLInputElement>('.integration-task input[type="text"]')?.value;
const listReads = (calls: Call[]) => calls.filter((call) => call.url.includes(`${root$}/plans?`)).length;
const lost = () => Response.json({ error: { code: 'INTERNAL', message: '合成' } }, { status: 503 });
const conflict = () => Response.json({ error: { code: 'REVISION_CONFLICT', message: '合成' } }, { status: 409 });
const refused = (status: number) => () => Response.json({ error: { code: 'X', message: '合成拒绝明细' } }, { status });
// 真实结果投影（integration-task-result.ts）：commandType 是办理接口的命令类型
const commandType = 'POST /api/tenant/onboarding/my/integration/tasks/:id/complete';
const succeeded = (commandId: string, id: string) => ({
  commandId,
  status: 'succeeded',
  commandType,
  businessType: null,
  businessId: id,
  revision: 4,
  httpStatus: 200,
  completedAt: '2026-12-13T02:00:00.000Z',
});
// 多任务用例：详情、办理、回查按 URL 里的任务 ID 各自排队
const routed = (queues: Record<string, Reply[]>) => (url: string) => {
  const queue = Object.entries(queues).find(([id]) => url.includes(id))![1];
  const next = queue.length > 1 ? queue.shift() : queue[0];
  return typeof next === 'function' ? next(url) : (next ?? {});
};
const notExecuted = (commandId: string) => ({
  ...succeeded(commandId, ''),
  status: 'not_executed',
  businessId: null,
  revision: null,
  httpStatus: 503,
});
const failed = (commandId: string) => ({ ...notExecuted(commandId), status: 'failed', httpStatus: 422 });

it('办理人打开任务详情填写表单提交：带命令 ID 与版本，只提交表单值，成功后回读待办并关闭', async () => {
  const id = ids[0]!;
  const receipt = { id, revision: 4, status: 'completed' };
  const { calls, lists } = await visit(full, id, [delegated(id)], [receipt]);
  await click('详情');
  expect(calls.at(-1)!.url).toBe(`${root$}/tasks/${id}`);
  for (const value of ['合成任务', '合成描述', '未完成', '2026-12-20', '合成说明', '合成确认'])
    expect(text()).toContain(value);
  await type('合成办理意见');
  lists[0] = { items: [], todos: [] };
  await click('提交');
  const [post] = posts(calls);
  expect(post!.url).toBe(`${root$}/tasks/${id}/complete`);
  expect(post!.headers.get('if-match')).toBe('3');
  expect(post!.headers.get('idempotency-key')).toBeTruthy();
  expect(JSON.parse(post!.body!)).toEqual({ values: { note: '合成办理意见' } });
  expect(calls.at(-1)!.url).toContain(`${root$}/plans?`);
  expect(text()).not.toMatch(/合成任务|合成说明/);
});

it('缺办理按钮或表单写权时只读查看，不显示提交；本人计划任务无表单也只读', async () => {
  for (const grant of [
    { ...full, buttons: [] },
    { ...full, editable: [] },
    { ...full, update: false },
  ]) {
    const { calls } = await visit(grant, ids[1]!, [delegated(ids[1]!)]);
    await click('详情');
    expect(text()).toContain('合成说明');
    expect(hasButton('提交')).toBe(false);
    expect(posts(calls)).toEqual([]);
    await leave();
  }
  const { calls } = await visit(full, ids[1]!, [{ ...taskOf(ids[1]!), status: 'completed' }]);
  await click('详情');
  expect(text()).toContain('已完成');
  expect(hasButton('提交')).toBe(false);
  expect(posts(calls)).toEqual([]);
});

it('409 版本冲突保留输入、不自动重提；结果未知时只读锁定，关闭重开仍锁定且不换命令重发', async () => {
  const { calls } = await visit(full, ids[2]!, [delegated(ids[2]!)], [conflict]);
  await click('详情');
  await type('合成意见');
  await click('提交');
  expect(text()).toContain(kernel.conflict);
  expect(posts(calls)).toHaveLength(1);
  await leave();

  const second = await visit(full, ids[3]!, [delegated(ids[3]!)], [lost]);
  await click('详情');
  await type('合成意见');
  await click('提交');
  expect(text()).toContain(kernel.unknown);
  await click(ui.cancel);
  await click('详情');
  expect(text()).toContain(kernel.unknown);
  expect(document.body.querySelector('.integration-task button[type="button"].ant-btn-primary[disabled]')).toBeTruthy();
  expect(posts(second.calls)).toHaveLength(1);
});

it('任务详情 403 / 404 时清屏，不显示任务数据或拒绝明细', async () => {
  for (const [status, message] of [
    [403, ui.denied],
    [404, ui.missing],
  ] as const) {
    const denied = Response.json({ error: { code: 'X', message: '合成拒绝明细' } }, { status });
    await visit(full, ids[4]!, [denied]);
    await click('详情');
    expect(text()).toContain(message);
    expect(text()).not.toMatch(/合成描述|合成说明|合成拒绝明细/);
    expect(hasButton('提交')).toBe(false);
    await leave();
  }
});

it('结果未知后用原命令 ID 回查：本任务新版本已办理则放开并回读待办，不重发提交', async () => {
  const id = ids[5]!;
  let key = '';
  const { calls, lists } = await visit(full, id, [delegated(id)], [lost], [() => succeeded(key, id)]);
  await click('详情');
  await type('合成意见');
  await click('提交');
  key = posts(calls)[0]!.headers.get('idempotency-key')!;
  lists[0] = { items: [], todos: [] };
  await click(kernel.query);
  expect(calls.some((call) => call.url === `/api/tenant/commands/${key}/result`)).toBe(true);
  expect(calls.at(-1)!.url).toContain(`${root$}/plans?`);
  expect(text()).not.toMatch(/合成任务|合成说明/);
  expect(posts(calls)).toHaveLength(1);
});

it('P2-1 提交被拒（403）而详情仍可读：进入拒绝状态，不再显示原任务、说明、草稿与提交，重开草稿已清', async () => {
  const id = ids[6]!;
  const { calls } = await visit(full, id, [delegated(id)], [refused(403)]);
  await click('详情');
  await type('合成草稿意见');
  await click('提交');
  await settle();
  expect(drawer()).toContain(ui.denied);
  expect(drawer()).not.toMatch(/合成任务|合成描述|合成说明|合成拒绝明细/);
  expect(draft()).toBeUndefined();
  expect(hasButton('提交')).toBe(false);
  expect(posts(calls)).toHaveLength(1);
  await closeDrawer();
  await click('详情');
  expect(draft()).toBe('');
  expect(posts(calls)).toHaveLength(1);
});

it('P2-1 冲突后重读 403 / 404：停在拒绝状态，详情再读到 200 也不恢复旧数据与提交', async () => {
  for (const [status, label, id] of [
    [403, ui.denied, ids[7]!],
    [404, ui.missing, ids[8]!],
  ] as const) {
    const { calls } = await visit(full, id, [delegated(id), refused(status), delegated(id)], [conflict]);
    await click('详情');
    await type('合成草稿意见');
    await click('提交');
    await click(kernel.reload);
    await settle();
    expect(drawer()).toContain(label);
    expect(drawer()).not.toMatch(/合成任务|合成描述|合成说明|合成拒绝明细/);
    expect(draft()).toBeUndefined();
    expect(hasButton('提交')).toBe(false);
    await settle();
    expect(drawer()).not.toMatch(/合成任务|合成描述|合成说明/);
    expect(posts(calls)).toHaveLength(1);
    await leave();
  }
});

it('P2-2 冲突重读按最新完整详情刷新：文本变了显示新名称说明；表单被裁或已完成则只读、确认后不发提交', async () => {
  const renamed = (id: string) => ({ ...delegated(id), name: '合成新任务', description: '合成新描述', revision: 4 });
  const trimmed = (id: string) => ({ ...taskOf(id), revision: 4 });
  const completed = (id: string) => ({ ...delegated(id), status: 'completed', revision: 4, formValues: {} });
  for (const [latest, id] of [
    [renamed, ids[9]!],
    [trimmed, ids[10]!],
    [completed, ids[11]!],
  ] as const) {
    const { calls } = await visit(full, id, [delegated(id), latest(id)], [conflict]);
    await click('详情');
    await type('合成意见');
    await click('提交');
    await click(kernel.reload);
    if (latest === renamed) {
      expect(drawer()).toContain('合成新任务');
      expect(drawer()).toContain('合成新描述');
      expect(drawer()).not.toContain('合成描述');
      expect(hasButton('提交')).toBe(true);
    } else {
      if (hasButton(kernel.confirm)) await click(kernel.confirm);
      expect(hasButton('提交')).toBe(false);
      expect(posts(calls)).toHaveLength(1);
    }
    if (latest === trimmed) expect(drawer()).not.toContain('合成说明');
    if (latest === completed) expect(drawer()).toContain('已完成');
    await leave();
  }
});

it('P2-3 结果未知后关闭、跨新版本重开，原命令回查成功则关闭并只刷新一次待办，未执行仍给出明确提示', async () => {
  const done = (id: string) => ({ ...delegated(id), status: 'completed', revision: 4, formValues: { note: '合成' } });
  for (const [verdict, id] of [
    [succeeded, ids[12]!],
    [notExecuted, ids[13]!],
  ] as const) {
    let key = '';
    const reply = () => verdict(key, id);
    const { calls, lists } = await visit(full, id, [delegated(id), done(id)], [lost], [reply]);
    await click('详情');
    await type('合成意见');
    await click('提交');
    key = posts(calls)[0]!.headers.get('idempotency-key')!;
    await click(ui.cancel);
    await click('详情');
    expect(drawer()).toContain(kernel.unknown);
    lists[0] = { items: [], todos: [] };
    const before = listReads(calls);
    await click(kernel.query);
    await settle();
    expect(calls.filter((call) => call.url === `/api/tenant/commands/${key}/result`)).toHaveLength(1);
    expect(posts(calls)).toHaveLength(1);
    if (verdict === succeeded) {
      expect(document.body.querySelector('.integration-task')).toBeNull();
      expect(listReads(calls) - before).toBe(1);
    } else expect(text()).toContain(kernel.resultNotExecuted);
    await leave();
  }
});

it('P2-4 结果未知后重开时缺办理按钮、表单写权或 update：不显示提交，仍保留原命令的查询结果入口', async () => {
  for (const [grant, id] of [
    [{ ...full, buttons: [] }, ids[14]!],
    [{ ...full, editable: [] }, ids[15]!],
    [{ ...full, update: false }, ids[16]!],
  ] as [typeof full, string][]) {
    const first = await visit(full, id, [delegated(id)], [lost]);
    await click('详情');
    await type('合成意见');
    await click('提交');
    expect(drawer()).toContain(kernel.unknown);
    await leave();
    const { calls } = await visit(grant, id, [delegated(id)]);
    await click('详情');
    expect(drawer()).toContain(kernel.unknown);
    expect(hasButton(kernel.query)).toBe(true);
    expect(hasButton('提交')).toBe(false);
    expect(posts(first.calls).length + posts(calls).length).toBe(1);
    await leave();
  }
});

it('P2-A 同一应用内撤权后重开或冲突重读：重新核对对象权限，不显示提交且不发提交', async () => {
  // 重开：先有办理权打开，关闭后服务端撤销 update，再打开
  const reopenId = ids[17]!;
  const grant = { ...full };
  const first = await visit(grant, reopenId, [delegated(reopenId)]);
  await click('详情');
  expect(hasButton('提交')).toBe(true);
  await click(ui.cancel);
  grant.update = false;
  await click('详情');
  await settle();
  expect(drawer()).toContain('合成说明');
  expect(hasButton('提交')).toBe(false);
  expect(posts(first.calls)).toHaveLength(0);
  await leave();
  // 冲突重读：409 后服务端撤销办理按钮，重读到新版本、确认差异后仍不得提交
  const rereadId = ids[18]!;
  const revoked = { ...full };
  const latest = { ...delegated(rereadId), revision: 4 };
  const { calls } = await visit(revoked, rereadId, [delegated(rereadId), latest], [conflict]);
  await click('详情');
  await type('合成意见');
  await click('提交');
  revoked.buttons = [];
  await click(kernel.reload);
  if (hasButton(kernel.confirm)) await click(kernel.confirm);
  expect(hasButton('提交')).toBe(false);
  expect(posts(calls)).toHaveLength(1);
  await leave();
  // 结果未知后关闭、撤销表单写权再重开：不显示提交，保留查询结果入口
  const unknownId = ids[19]!;
  const narrowed = { ...full };
  const third = await visit(narrowed, unknownId, [delegated(unknownId)], [lost]);
  await click('详情');
  await type('合成意见');
  await click('提交');
  await click(ui.cancel);
  narrowed.editable = [];
  await click('详情');
  await settle();
  expect(drawer()).toContain(kernel.unknown);
  expect(hasButton(kernel.query)).toBe(true);
  expect(hasButton('提交')).toBe(false);
  expect(posts(third.calls)).toHaveLength(1);
});

it('P2-B 结果未知后别人已办完、跨版本回查未执行：只读表单显示服务端真实值，不含本人草稿', async () => {
  const id = ids[20]!;
  const actual = { note: '合成实际办理值' };
  const done = { ...delegated(id), status: 'completed', revision: 4, formValues: actual };
  let key = '';
  const { calls } = await visit(full, id, [delegated(id), done], [lost], [() => notExecuted(key)]);
  await click('详情');
  await type('合成未执行输入');
  await click('提交');
  key = posts(calls)[0]!.headers.get('idempotency-key')!;
  await click(ui.cancel);
  await click('详情');
  expect(drawer()).toContain(kernel.unknown);
  await click(kernel.query);
  await settle();
  expect(text()).toContain(kernel.resultNotExecuted);
  expect(draft()).toBe('合成实际办理值');
  expect(hasButton('提交')).toBe(false);
  expect(posts(calls)).toHaveLength(1);
});

it('P2-A 详情初读 503 后撤权、点“重新加载”成功：重新核对对象权限，不显示提交且不发提交', async () => {
  const id = ids[21]!;
  const grant = { ...full };
  const { calls, checks } = await visit(grant, id, [lost, delegated(id)]);
  await click('详情');
  expect(hasButton(ui.retry)).toBe(true);
  const before = checks.length;
  grant.update = false;
  await click(ui.retry);
  await settle();
  expect(drawer()).toContain('合成说明');
  expect(checks.length).toBeGreaterThan(before);
  expect(hasButton('提交')).toBe(false);
  expect(posts(calls)).toHaveLength(0);
});

it('P2-A 结果未知后重开、首次复核迟到：回查原单时的复核 503 后，迟到的旧复核不得放开提交', async () => {
  const id = ids[22]!;
  let key = '';
  const { calls } = await visit(full, id, [delegated(id)], [lost], [() => notExecuted(key)]);
  await click('详情');
  await type('合成意见');
  await click('提交');
  key = posts(calls)[0]!.headers.get('idempotency-key')!;
  await click(ui.cancel);
  const first = deferred();
  objectReplies.push((reply) => first.gate.then(reply), lost);
  await click('详情');
  await click(kernel.original);
  await click(kernel.query);
  expect(text()).toContain(kernel.resultNotExecuted);
  await first.release();
  expect(hasButton('提交')).toBe(false);
  expect(posts(calls)).toHaveLength(1);
});

it('P2-B 跨版本回查发出后、回执返回前关闭重开：回执未执行时表单为服务端真实值并给出提示', async () => {
  const id = ids[23]!;
  const done = { ...delegated(id), status: 'completed', revision: 4, formValues: { note: '合成实际办理值' } };
  const answer = deferred();
  let key = '';
  const result = () => answer.gate.then(() => notExecuted(key));
  const { calls } = await visit(full, id, [delegated(id), done], [lost], [result]);
  await click('详情');
  await type('合成未执行输入');
  await click('提交');
  key = posts(calls)[0]!.headers.get('idempotency-key')!;
  await click(ui.cancel);
  await click('详情');
  await click(kernel.query);
  await click(ui.cancel);
  await click('详情');
  await answer.release();
  expect(text()).toContain(kernel.resultNotExecuted);
  expect(draft()).toBe('合成实际办理值');
  expect(hasButton('提交')).toBe(false);
  expect(posts(calls)).toHaveLength(1);
});

it('P2-B 同版本回查：重开时详情先到、权限复核稍后成功，未执行后保留本人输入并可改正重提', async () => {
  const id = ids[24]!;
  let key = '';
  const receipt = { id, revision: 4, status: 'completed' };
  const { calls } = await visit(full, id, [delegated(id)], [lost, receipt], [() => notExecuted(key)]);
  await click('详情');
  await type('合成应保留意见');
  await click('提交');
  key = posts(calls)[0]!.headers.get('idempotency-key')!;
  await click(kernel.original);
  await click(ui.cancel);
  const check = deferred();
  objectReplies.push((reply) => check.gate.then(reply));
  await click('详情');
  await check.release();
  await click(kernel.query);
  expect(text()).toContain(kernel.resultNotExecuted);
  expect(draft()).toBe('合成应保留意见');
  await type('合成改正意见');
  await click('提交');
  expect(posts(calls)).toHaveLength(2);
  expect(JSON.parse(posts(calls)[1]!.body!)).toEqual({ values: { note: '合成改正意见' } });
});

it('P2-B① 重开详情加载中原命令回执先到：未执行 / 失败结论不丢，详情返回后显示真实值与提示，不显示提交', async () => {
  const actual = { note: '合成实际办理值' };
  for (const [verdict, notice, id] of [
    [notExecuted, kernel.resultNotExecuted, ids[25]!],
    [failed, kernel.resultFailed, ids[26]!],
  ] as const) {
    const done = { ...delegated(id), status: 'completed', revision: 4, formValues: actual };
    const answer = deferred();
    const reading = deferred();
    let key = '';
    const result = () => answer.gate.then(() => verdict(key));
    const detail = [delegated(id), done, () => reading.gate.then(() => done)];
    const { calls } = await visit(full, id, detail, [lost], [result]);
    await click('详情');
    await type('合成未执行输入');
    await click('提交');
    key = posts(calls)[0]!.headers.get('idempotency-key')!;
    await click(ui.cancel);
    await click('详情');
    await click(kernel.query);
    await click(ui.cancel);
    await click('详情');
    await answer.release();
    await reading.release();
    expect(drawer()).toContain(notice);
    expect(draft()).toBe('合成实际办理值');
    expect(hasButton('提交')).toBe(false);
    expect(posts(calls)).toHaveLength(1);
    await leave();
  }
});

it('P2-B② 任务 A 已关闭、回查成功：刷新一次待办，不关闭正在填写的任务 B、不丢输入、不发额外提交', async () => {
  const [a, b] = [ids[27]!, ids[28]!];
  const done = { ...delegated(a), status: 'completed', revision: 4, formValues: { note: '合成' } };
  const answer = deferred();
  let key = '';
  const detail = routed({ [a]: [delegated(a), done], [b]: [delegated(b)] });
  const result = () => answer.gate.then(() => succeeded(key, a));
  const { calls, lists } = await visit(full, [a, b], [detail], [lost], [result]);
  await click('详情');
  await type('合成A意见');
  await click('提交');
  key = posts(calls)[0]!.headers.get('idempotency-key')!;
  await click(ui.cancel);
  await click('详情');
  await click(kernel.query);
  await click(ui.cancel);
  lists[0] = { items: [], todos: [{ ...taskOf(a), status: 'completed' }, taskOf(b)] };
  await click('详情', 1);
  await type('合成B未保存输入');
  const before = listReads(calls);
  await answer.release();
  expect(document.body.querySelector('.integration-task')).toBeTruthy();
  expect(draft()).toBe('合成B未保存输入');
  expect(listReads(calls) - before).toBe(1);
  expect(posts(calls)).toHaveLength(1);
});

it('P2-B③ 权限快照刷新后重开、对象权限明细迟到：同版本未执行后立即保留本人输入；真实撤权仍不显示提交', async () => {
  for (const [revoke, a, b] of [
    [false, ids[29]!, ids[30]!],
    [true, ids[31]!, ids[32]!],
  ] as const) {
    const grant = { ...full };
    let key = '';
    const detail = routed({ [a]: [delegated(a)], [b]: [delegated(b)] });
    const complete = routed({ [a]: [lost], [b]: [refused(403)] });
    const { calls } = await visit(grant, [a, b], [detail], [complete], [() => notExecuted(key)]);
    await click('详情');
    await type('合成输入A');
    await click('提交');
    key = posts(calls)[0]!.headers.get('idempotency-key')!;
    await click(kernel.original);
    await click(ui.cancel);
    await click('详情', 1);
    await type('合成B输入');
    await click('提交');
    expect(drawer()).toContain(ui.denied);
    const check = deferred();
    objectReplies.length = 0;
    for (let n = 0; n < 4; n++) objectReplies.push((reply) => check.gate.then(reply));
    // 重新验权刷新权限快照：整页重挂回到“我的计划”，回办理人待办重开 A
    await click(ui.retry);
    await click('办理人待办');
    await click('详情');
    if (revoke) grant.update = false;
    await check.release();
    await click(kernel.query);
    expect(text()).toContain(kernel.resultNotExecuted);
    if (!revoke) expect(draft()).toBe('合成输入A');
    expect(hasButton('提交')).toBe(!revoke);
    expect(posts(calls)).toHaveLength(2);
    await leave();
  }
});

it('P2-1 成功回执先到、重开的详情随后 503 或加载中被关闭：仍刷新一次待办、已完成任务移出待办，不发额外提交', async () => {
  for (const [shut, id] of [
    [false, ids[33]!],
    [true, ids[34]!],
  ] as const) {
    const done = { ...delegated(id), status: 'completed', revision: 4, formValues: { note: '合成' } };
    const answer = deferred();
    const reading = deferred();
    let key = '';
    const result = () => answer.gate.then(() => succeeded(key, id));
    const detail = [delegated(id), done, () => reading.gate.then(() => (shut ? done : lost()))];
    const { calls, lists } = await visit(full, id, detail, [lost], [result]);
    await click('详情');
    await type('合成意见');
    await click('提交');
    key = posts(calls)[0]!.headers.get('idempotency-key')!;
    await click(ui.cancel);
    await click('详情');
    await click(kernel.query);
    await click(ui.cancel);
    await click('详情');
    lists[0] = { items: [], todos: [] };
    const before = listReads(calls);
    await answer.release();
    // 用户在详情加载中关闭抽屉（成功回执若已关掉详情则无需再关）
    if (shut) await act(async () => document.body.querySelector<HTMLElement>('.ant-drawer-close')?.click());
    await reading.release();
    expect(listReads(calls) - before).toBe(1);
    expect(posts(calls)).toHaveLength(1);
    expect(text()).not.toContain('合成任务');
    await leave();
  }
});

it('P2-2 A 回查成功后待办回读临时 503、点“重新加载”成功：正在填写的 B 抽屉与输入都在，不发额外提交', async () => {
  const [a, b] = [ids[35]!, ids[36]!];
  const done = { ...delegated(a), status: 'completed', revision: 4, formValues: { note: '合成' } };
  const answer = deferred();
  let key = '';
  const detail = routed({ [a]: [delegated(a), done], [b]: [delegated(b)] });
  const result = () => answer.gate.then(() => succeeded(key, a));
  const { calls, lists } = await visit(full, [a, b], [detail], [lost], [result]);
  await click('详情');
  await type('合成A意见');
  await click('提交');
  key = posts(calls)[0]!.headers.get('idempotency-key')!;
  await click(ui.cancel);
  await click('详情');
  await click(kernel.query);
  await click(ui.cancel);
  await click('详情', 1);
  await type('合成B未保存输入');
  lists.splice(0, lists.length, lost, { items: [], todos: [taskOf(b)] });
  const before = listReads(calls);
  await answer.release();
  expect(hasButton(ui.retry)).toBe(true);
  expect(draft()).toBe('合成B未保存输入');
  await click(ui.retry);
  expect(hasButton(ui.retry)).toBe(false);
  expect(draft()).toBe('合成B未保存输入');
  expect(listReads(calls) - before).toBe(2);
  expect(posts(calls)).toHaveLength(1);
});
