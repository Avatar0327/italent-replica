/// <reference lib="dom" />
// @vitest-environment happy-dom
// 规格 30 DT-R2/R5/R6。只替换底座选人、选日和权限，挂真实页面、确认弹窗、提交内核和 HTTP 客户端。
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DUTY_TRANSFER_FIELDS, DUTY_TRANSFER_OBJECT, dutyConfirmMessage } from '@italent/domain';
import { uniqueSuffix } from './support/unique.js';

const web = createRequire(resolve('apps/web/package.json'));
const { createElement: h, act } = web('react');
const { createRoot } = web('react-dom/client');
const button = { buttonCode: 'SetDutyTransferReceiver', level: 'list' };
const access = () => ({
  dataOperations: { create: true },
  viewableFields: DUTY_TRANSFER_FIELDS,
  editableFields: ['receiverId', 'transferDate'],
  buttons: [button],
});
let permission = access();
vi.mock('../../apps/web/src/foundation/Permissions.js', () => ({
  usePermissions: () => ({ snapshot: { objects: { [DUTY_TRANSFER_OBJECT]: permission } } }),
}));
const people = ['合成甲', '合成乙', '合成丙'].map((label, i) => ({
  value: `87140000-0000-4000-8000-00000000000${i + 1}`,
  label,
}));
const employeeId = people[0]!.value;
const b = people[1]!.value;
const c = people[2]!.value;
// 选日控件、租户业务日、查单时间及服务端计划都来自同一合成夹具。
const dates = { today: '2031-05-12', departed: '2031-05-03', scheduled: '2031-05-15', later: '2031-05-22' };
type Picker = { value?: { value: string }; disabled?: boolean; onChange(value: unknown): void };
vi.mock('../../apps/web/src/foundation/selectors.js', () => ({
  PersonSelect: ({ value, onChange, disabled }: Picker) =>
    h(
      'div',
      { 'data-choice': value?.value ?? '' },
      ...people.map((p) =>
        h('button', { key: p.value, type: 'button', disabled, onClick: () => onChange(p) }, p.label),
      ),
    ),
  TenantDatePicker: ({ value, onChange, disabled }: Picker) =>
    h('button', { type: 'button', disabled, onClick: () => onChange(dates.later) }, value || '填日期'),
}));
const { SessionProvider } = await import(resolve('apps/web/src/foundation/Session.tsx'));
const { DutyTransferPage } = await import(resolve('apps/web/src/duty-transfer/DutyTransferPage.tsx'));
const base = '/api/tenant/duty-transfers';
const path = base + '/people/' + employeeId;
const org = { dutyType: 1, orgId: '87140000-0000-4000-8000-000000000004', orgRole: 'hrbp' };
const sub = { dutyType: 2, subordinateId: '87140000-0000-4000-8000-000000000005', relation: 'direct' };
const pending = { recordId: 'p', revision: 7, receiverId: b, transferDate: dates.scheduled };
const duties = () => [
  { ...org, key: 'org:o:hrbp', description: '合成组织', pending, cleared: null },
  { ...sub, key: 'sub:s:direct', description: '合成下属', pending: null, cleared: null },
];
let items: Record<string, unknown>[];
let root: ReturnType<typeof createRoot>;
let fail: string;
let status: number;
let reads: string[];
let identityKey: string;
let empty: boolean;
let verdict: 'not_executed' | 'failed' | 'succeeded';
let queries: { url: string; method: string }[];
let posts: { url: string; headers: Headers; body: { items: { receiverId: string | null; revision?: number }[] } }[];
function respond(url: string, init: RequestInit) {
  const body = init.body && JSON.parse(String(init.body));
  if (body) posts.push({ url, body, headers: new Headers(init.headers) });
  else reads.push(url);
  if (url.endsWith('/result')) queries.push({ url, method: init.method ?? 'GET' });
  if (url === fail || url.startsWith(fail + '?')) {
    if (status === 200) return Response.json({ batchId: 'x', records: [], count: 1 });
    const code = status === 409 ? 'REVISION_CONFLICT' : status === 403 ? 'FORBIDDEN' : 'UNAVAILABLE';
    return Response.json({ error: { code, message: '合成拒绝' } }, { status });
  }
  if (url.endsWith('/result'))
    return Response.json({
      commandId: url.split('/').at(-2),
      status: verdict,
      businessType: null,
      businessId: null,
      revision: null,
      completedAt: dates.today + 'T01:02:03.000Z',
      httpStatus: { failed: 422, not_executed: 500, succeeded: 200 }[verdict],
    });
  if (url.startsWith(base + '/departed')) {
    if (empty) return Response.json({ total: 0, items: [] });
    const row = { employeeId, name: '合成退休', kind: 'retirement', date: dates.departed, dutyCount: 1 };
    const first = Array.from({ length: 20 }, (_, i) => ({
      ...row,
      employeeId: 'e' + i,
      name: '合成离职' + i,
      kind: 'leave',
    }));
    return Response.json({ total: 21, items: url.includes('page=2&') ? [row] : first });
  }
  if (url.startsWith(base + '/records'))
    return Response.json({ total: 1, items: [{ id: 'r', dutyDetails: '合成旧记录' }] });
  if (url.endsWith('/duties'))
    return Response.json({
      employeeId: url.split('/').at(-2),
      items,
      total: items.length,
      hint: null,
      pendingCount: items.filter((i) => i.pending).length,
    });
  if (url.endsWith('/check')) {
    if (!body.items.length)
      return Response.json({ error: { code: 'VALIDATION_FAILED', message: '职责为空' } }, { status: 400 });
    const ids = (body.items as { receiverId: string | null }[]).flatMap((i) => i.receiverId ?? []);
    const receivers = [...new Set(ids)].map((receiverId) => ({
      receiverId,
      name: people.find((p) => p.value === receiverId)!.label,
      count: ids.filter((id) => id === receiverId).length,
    }));
    const warnings = ids.includes(c) ? [{ receiverId: c, reason: 'RECEIVER_LEAVING' }] : [];
    return Response.json({
      count: ids.length,
      receivers,
      message: dutyConfirmMessage(
        ids.length,
        receivers.map((r) => r.name),
      ),
      warnings,
    });
  }
  if (url === path) {
    const records = body.items
      .filter((i: { receiverId: string | null }) => i.receiverId)
      .map((i: object, n: number) => ({ ...i, id: String(n), employeeId, batchId: 'batch' }));
    return Response.json({ batchId: 'batch', count: records.length, records });
  }
  return Response.json({ id: b, name: '合成乙' });
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {} }));
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => respond(url, init));
  items = duties();
  identityKey = uniqueSuffix();
  empty = false;
  verdict = 'succeeded';
  queries = [];
  reads = [];
  posts = [];
  fail = 'none';
  status = 403;
  permission = access();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});
const render = () =>
  act(async () =>
    root.render(
      h(
        SessionProvider,
        { session: { tenantId: 't', identityKey, timezone: 'Asia/Shanghai', today: dates.today } },
        h(DutyTransferPage),
      ),
    ),
  );
const text = () => document.body.textContent ?? '';
const buttons = (name: string, parent: ParentNode = document) =>
  Array.from(parent.querySelectorAll('button')).filter((el) => el.textContent?.replace(/\s/g, '') === name);
async function click(name: string, index = 0, parent: ParentNode = document) {
  const el = buttons(name, parent)[index];
  expect(el, '应有按钮 ' + name).toBeDefined();
  expect(el!.disabled).toBe(false);
  await act(async () => el!.click());
}
async function open() {
  await render();
  await click('合成甲');
  await click('设置接收人');
  expect(reads).toContain(path + '/duties');
  expect(text()).toContain('合成组织');
}
const confirm = () => click('确认转交', 0, document.querySelector('[role="dialog"]')!);
const chooseRow = (index: number, name: string) => click(name, 0, document.querySelectorAll('.ant-form-item')[index]!);

it('AC-FE-F087-14c3 检查离职退休人员，由行进入补转交，带清空记录版本且仅立即生效', async () => {
  items = [{ ...duties()[1], cleared: { recordId: 'c', source: 4, revision: 9 } }];
  await render();
  expect(reads.some((url) => url.startsWith(base + '/departed'))).toBe(false);
  await click('检查离职退休人员');
  expect(text()).toContain('合成离职19');
  await act(async () => document.querySelector<HTMLElement>('.ant-pagination-item-2')!.click());
  expect(reads.filter((url) => url.startsWith(base + '/departed'))).toEqual([
    base + '/departed?page=1&pageSize=20',
    base + '/departed?page=2&pageSize=20',
  ]);
  expect(text()).toContain('合成退休');
  expect(text()).toContain(dates.departed);
  expect(text()).toMatch(/合成退休.*退休.*1/);
  await click('补转交');
  expect(reads).toContain(path + '/duties');
  await chooseRow(0, '合成乙');
  const scheduled = Array.from(document.querySelectorAll('label')).find((el) => el.textContent === '指定日期');
  expect(scheduled?.querySelector('input')?.disabled).toBe(true);
  await click('确定');
  await confirm();
  expect(posts.map(({ url }) => url)).toEqual([path + '/check', path]);
  expect(posts[0]!.body).toEqual(posts[1]!.body);
  expect(posts[1]!.body).toEqual({ timing: 'immediate', items: [{ ...sub, receiverId: b, revision: 9 }] });
});

it('AC-FE-F087-14c3 名单从 21 人缩至 20 人，第 2 页越界后只重读一次第 1 页', async () => {
  const first = base + '/departed?page=1&pageSize=20';
  const second = base + '/departed?page=2&pageSize=20';
  const requests = () => reads.filter((url) => url.startsWith(base + '/departed'));
  await render();
  await click('检查离职退休人员');
  expect(text()).toContain('合成离职19');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = respond(url, init);
    if (url === second) {
      await gate;
      return Response.json({ total: 20, items: [] });
    }
    if (url !== first) return response;
    const page = (await response.json()) as { items: { name: string }[] };
    page.items[0]!.name = '合成剩余人员';
    return Response.json({ total: 20, items: page.items });
  });
  await act(async () => document.querySelector<HTMLElement>('.ant-pagination-item-2')!.click());
  expect(text()).toContain('正在加载…');
  expect(requests()).toEqual([first, second]);
  await act(async () => release());
  expect(requests()).toEqual([first, second, first]);
  expect(text()).toContain('合成剩余人员');
  expect(buttons('补转交')).toHaveLength(20);
});

it('AC-FE-F087-14c3 行内进入仍持有的职责，可选未来日期并按普通转交提交', async () => {
  items = [duties()[1]!];
  await render();
  await click('检查离职退休人员');
  await act(async () => document.querySelector<HTMLElement>('.ant-pagination-item-2')!.click());
  await click('补转交');
  expect(reads).toContain(path + '/duties');
  await chooseRow(0, '合成乙');
  const scheduled = Array.from(document.querySelectorAll('label')).find((el) => el.textContent === '指定日期');
  expect(scheduled?.querySelector('input')?.disabled).toBe(false);
  await act(async () => scheduled!.querySelector('input')!.click());
  await click('填日期');
  await click('确定');
  await confirm();
  const expected = { timing: 'scheduled', transferDate: dates.later, items: [{ ...sub, receiverId: b }] };
  expect(posts.map(({ url, body }) => ({ url, body }))).toEqual([
    { url: path + '/check', body: expected },
    { url: path, body: expected },
  ]);
});

it('AC-FE-F087-14c3 /departed 403 清空已显示职责、人员、记录和确认内容', async () => {
  await open();
  expect(text()).toContain('合成旧记录');
  fail = base + '/departed';
  await click('检查离职退休人员');
  expect(text()).toContain('暂无访问权限');
  expect(text()).not.toMatch(/合成|请确认以下信息/);
});

it.each(['create', 'button', 'receiverId', 'transferDate'])(
  'AC-FE-F087-14c3 缺少 %s 时隐藏设置及补转交入口',
  async (field) => {
    await render();
    expect(text()).toContain('指定被转交人');
    expect(text()).toContain('检查离职退休人员');
    await click('检查离职退休人员');
    expect(text()).toContain('补转交');
    if (field === 'create') permission.dataOperations.create = false;
    else if (field === 'button') permission.buttons = [];
    else permission.editableFields = permission.editableFields.filter((f) => f !== field);
    await render();
    expect(text()).toContain('合成旧记录');
    expect(text()).not.toContain('检查离职退休人员');
    expect(text()).not.toContain('合成离职19');
    expect(text()).not.toMatch(/指定被转交人|设置接收人|补转交/);
  },
);

it('AC-FE-F087-14c3 离职退休列表加载中、空列表均无行内操作', async () => {
  empty = true;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.startsWith(base + '/departed')) await gate;
    return respond(url, init);
  });
  await render();
  await click('检查离职退休人员');
  expect(text()).toContain('正在加载…');
  expect(buttons('补转交')).toHaveLength(0);
  await act(async () => release());
  expect(text()).not.toContain('正在加载…');
  expect(text()).toContain('这里什么都没有…');
  expect(buttons('补转交')).toHaveLength(0);
});

it('AC-FE-F087-14c3 翻页失败清掉上一页人员并显示错误，保留转交记录', async () => {
  await render();
  await click('检查离职退休人员');
  expect(text()).toContain('合成离职19');
  fail = base + '/departed';
  status = 503;
  await act(async () => document.querySelector<HTMLElement>('.ant-pagination-item-2')!.click());
  expect(text()).toContain('加载失败，请稍后重试');
  expect(text()).toContain('合成旧记录');
  expect(text()).not.toContain('合成离职19');
  expect(buttons('补转交')).toHaveLength(0);
});

const rescheduled = { timing: 'scheduled', transferDate: dates.later, items: [{ ...org, receiverId: b, revision: 7 }] };

async function recoverDate(result: 'not_executed' | 'failed') {
  await open();
  await click(dates.scheduled);
  await click('确定');
  fail = path;
  status = 200;
  await confirm();
  expect(posts[1]!.body).toEqual(rescheduled);
  expect(text()).toContain('结果待确认');
  const key = posts[1]!.headers.get('idempotency-key');
  // 在途时跨菜单重开，触发原单重读，再查单落定。
  await act(async () => root.render(null));
  fail = 'none';
  await open();
  expect(buttons('确定')[0]?.disabled).toBe(true);
  verdict = result;
  await click('查询结果');
  expect(queries).toEqual([{ method: 'GET', url: '/api/tenant/commands/' + key + '/result' }]);
  expect(text()).toContain(result === 'failed' ? '已确认原命令未执行成功' : '已确认原命令未执行，请核对');
  expect(posts).toHaveLength(2);
  await click('合成乙');
}

async function resubmit(expected: object) {
  await click('合成甲');
  await click('设置接收人');
  expect(text()).toContain(dates.later);
  await click('确定');
  expect(posts[2]!.url).toBe(path + '/check');
  expect(posts[2]!.body).toEqual(expected);
  await confirm();
  expect(posts[3]!.url).toBe(path);
  expect(posts[3]!.body).toEqual(expected);
  expect(posts[3]!.headers.get('idempotency-key')).not.toBe(posts[1]!.headers.get('idempotency-key'));
}

it.each(['not_executed', 'failed'] as const)(
  'AC-FE-F087-14c3 F-762 单项只改期，查单 %s 后切走重开，预检和提交均保留职责与新日期',
  async (result) => {
    items = [duties()[0]!];
    await recoverDate(result);
    await resubmit(rescheduled);
  },
);

it('AC-FE-F087-14c3 F-762 只更新描述时原计划仍可改期', async () => {
  items = [duties()[0]!];
  await recoverDate('failed');
  items[0]!.description = '合成组织更名';
  await resubmit(rescheduled);
});

it.each([{ receiverId: c }, { revision: 8 }])(
  'AC-FE-F087-14c3 F-762 另一项计划变化 %j 时只改原计划的日期',
  async (change) => {
    items[1]!.pending = { ...pending, recordId: 'p2' };
    await open();
    await click(dates.scheduled);
    await click('确定');
    fail = path;
    status = 200;
    await confirm();
    fail = 'none';
    expect(text()).toContain('结果待确认');
    verdict = 'not_executed';
    await click('查询结果');
    await click('合成乙');
    items[1]!.pending = { ...pending, recordId: 'p2', ...change };
    await resubmit(rescheduled);
  },
);

it('AC-FE-F087-14c3 409 核对后切走再打开，仍排除他人新增的异日计划', async () => {
  items[0]!.pending = null;
  await open();
  await chooseRow(1, '合成乙');
  const scheduled = Array.from(document.querySelectorAll('label')).find((el) => el.textContent === '指定日期');
  await act(async () => scheduled!.querySelector('input')!.click());
  await click('填日期');
  await click('确定');
  items[0]!.pending = pending;
  fail = path;
  status = 409;
  await confirm();
  fail = 'none';
  await click('已核对差异，继续编辑');
  await click('合成乙');
  await resubmit({ timing: 'scheduled', transferDate: dates.later, items: [{ ...sub, receiverId: b }] });
});
