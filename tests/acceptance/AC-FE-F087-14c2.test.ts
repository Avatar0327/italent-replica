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
const later = '2027-01-02';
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
    h('button', { type: 'button', disabled, onClick: () => onChange(later) }, value || '填日期'),
}));
const { SessionProvider } = await import(resolve('apps/web/src/foundation/Session.tsx'));
const { DutyTransferPage } = await import(resolve('apps/web/src/duty-transfer/DutyTransferPage.tsx'));
const base = '/api/tenant/duty-transfers';
const path = base + '/people/' + employeeId;
const org = { dutyType: 1, orgId: '87140000-0000-4000-8000-000000000004', orgRole: 'hrbp' };
const sub = { dutyType: 2, subordinateId: '87140000-0000-4000-8000-000000000005', relation: 'direct' };
const pending = { recordId: 'p', revision: 7, receiverId: b, transferDate: '2026-12-24' };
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
let tenantId: string;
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
    const code = status === 409 ? 'REVISION_CONFLICT' : status === 403 ? 'FORBIDDEN' : 'VALIDATION_FAILED';
    return Response.json({ error: { code, message: '合成拒绝' } }, { status });
  }
  if (url.endsWith('/result'))
    return Response.json({
      commandId: url.split('/').at(-2),
      status: verdict,
      businessType: null,
      businessId: null,
      revision: null,
      completedAt: '2026-12-21T01:02:03.000Z',
      httpStatus: { failed: 422, not_executed: 500, succeeded: 200 }[verdict],
    });
  if (url.startsWith(base + '/records'))
    return Response.json({ total: 1, items: [{ id: 'r', dutyDetails: '合成旧记录' }] });
  if (url.startsWith(base + '/departed')) {
    const row = { employeeId, name: '合成退休', kind: 'retirement', date: '2026-12-01', dutyCount: 1 };
    const first = Array.from({ length: 20 }, (_, i) => ({
      ...row,
      employeeId: 'e' + i,
      name: '合成离职' + i,
      kind: 'leave',
    }));
    return Response.json({ total: 21, items: url.includes('page=2&') ? [row] : first });
  }
  if (url.endsWith('/duties'))
    return Response.json({
      employeeId: url.split('/').at(-2),
      items,
      total: items.length,
      hint: null,
      pendingCount: items.filter((i) => i.pending).length,
    });
  if (url.endsWith('/check')) {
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
  tenantId = 't';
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
        { session: { tenantId, identityKey, timezone: 'Asia/Shanghai', today: '2026-12-21' } },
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
const radio = (name: string) =>
  act(async () =>
    Array.from(document.querySelectorAll('label'))
      .find((el) => el.textContent === name)!
      .querySelector('input')!
      .click(),
  );
const confirm = () => click('确认转交', 0, document.querySelector('[role="dialog"]')!);
const chooseRow = (index: number, name: string) => click(name, 0, document.querySelectorAll('.ant-form-item')[index]!);

it('AC-FE-F087-14c2 回填待生效接收人与日期，逐项设下属，立即生效省略日期，确认提示前后只交同一份内容', async () => {
  await open();
  expect(document.querySelector('.ant-form-item [data-choice]')?.getAttribute('data-choice')).toBe(b);
  expect(text()).toContain(pending.transferDate);
  await chooseRow(1, '合成丙');
  await radio('立即生效');
  await click('确定');
  expect(posts.map((p) => p.url)).toEqual([path + '/check']);
  expect(posts[0]!.body).toEqual({
    timing: 'immediate',
    items: [
      { ...org, receiverId: b, revision: 7 },
      { ...sub, receiverId: c },
    ],
  });
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain('请确认以下信息：2个 职责将转交给 合成乙、合成丙');
  expect(dialog?.textContent).toMatch(/合成丙.*离职/);
  await confirm();
  expect(posts).toHaveLength(2);
  expect(posts[1]!.url).toBe(path);
  expect(posts[1]!.body).toEqual(posts[0]!.body);
  expect(posts[1]!.headers.get('if-match')).toBe('0');
  expect(posts[1]!.headers.get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/);
  expect(reads.filter((url) => url.startsWith(base + '/records'))).toHaveLength(2);
});
it('AC-FE-F087-14c2 一键更新所有接收人，指定日期必填，取消确认不写，重新确认带日期', async () => {
  items[0]!.pending = null;
  await open();
  await click('合成丙', 1);
  await click('一键更新');
  await radio('指定日期');
  expect(buttons('确定')[0]?.disabled).toBe(true);
  await click('填日期');
  await click('确定');
  await click('取消', 0, document.querySelector('[role="dialog"]')!);
  expect(posts.map((p) => p.url)).toEqual([path + '/check']);
  await click('确定');
  await confirm();
  expect(posts[2]!.body).toEqual({
    timing: 'scheduled',
    transferDate: later,
    items: [
      { ...org, receiverId: c },
      { ...sub, receiverId: c },
    ],
  });
});
it('AC-FE-F087-14c2 检查离职退休人员，由行进入补转交，带清空记录版本且仅立即生效', async () => {
  items = [{ ...duties()[1], cleared: { recordId: 'c', source: 4, revision: 9 } }];
  await render();
  await click('检查离职退休人员');
  expect(text()).toContain('合成离职19');
  await act(async () => document.querySelector<HTMLElement>('.ant-pagination-item-2')!.click());
  expect(reads.filter((url) => url.startsWith(base + '/departed'))).toEqual([
    base + '/departed?page=1&pageSize=20',
    base + '/departed?page=2&pageSize=20',
  ]);
  expect(text()).toContain('合成退休');
  await click('补转交');
  await chooseRow(0, '合成乙');
  await click('确定');
  await confirm();
  expect(posts[1]!.body).toEqual({ timing: 'immediate', items: [{ ...sub, receiverId: b, revision: 9 }] });
});
it.each(['create', 'button', 'receiverId', 'transferDate'])(
  'AC-FE-F087-14c2 缺少 %s 时隐藏设置及补转交入口',
  async (field) => {
    await render();
    expect(text()).toContain('指定被转交人');
    if (field === 'create') permission.dataOperations.create = false;
    else if (field === 'button') permission.buttons = [];
    else permission.editableFields = permission.editableFields.filter((f) => f !== field);
    await render();
    expect(text()).toContain('合成旧记录');
    expect(text()).not.toMatch(/指定被转交人|设置接收人|补转交/);
  },
);
it('AC-FE-F087-14c2 409 自动重读，用最新版本和未改行，保留修改，核对后显式重提', async () => {
  await open();
  await chooseRow(1, '合成乙');
  await click('确定');
  items[0]!.pending = { ...pending, revision: 8, receiverId: c };
  fail = path;
  status = 409;
  await confirm();
  fail = 'none';
  expect(text()).toContain('版本冲突');
  expect(reads.filter((u) => u.endsWith('/duties'))).toHaveLength(2);
  expect(posts).toHaveLength(2);
  await click('已核对差异，继续编辑');
  await click('确定');
  await confirm();
  expect(posts[3]!.body.items).toEqual([
    { ...org, receiverId: c, revision: 8 },
    { ...sub, receiverId: b },
  ]);
  expect(posts[3]!.headers.get('idempotency-key')).not.toBe(posts[1]!.headers.get('idempotency-key'));
});
async function conflict() {
  fail = path;
  status = 409;
  await confirm();
  fail = 'none';
  await click('已核对差异，继续编辑');
}
it('AC-FE-F087-14c2 409 重提不把别人刚设的组织职责改到本人选择的日期', async () => {
  items[0]!.pending = null;
  await open();
  await chooseRow(1, '合成丙');
  await radio('指定日期');
  await click('填日期');
  await click('确定');
  items[0]!.pending = pending;
  await conflict();
  await click('确定');
  await confirm();
  const expected = { timing: 'scheduled', transferDate: later, items: [{ ...sub, receiverId: c }] };
  expect(posts.slice(2).map(({ url, body }) => ({ url, body }))).toEqual([
    { url: path + '/check', body: expected },
    { url: path, body: expected },
  ]);
});
it('AC-FE-F087-14c2 核对版本 8 后重选人员，按版本 9 回填未改职责并保留本人修改', async () => {
  await open();
  await chooseRow(1, '合成乙');
  await click('确定');
  items[0]!.pending = { ...pending, revision: 8, receiverId: c };
  await conflict();
  await click('合成乙');
  items[0]!.pending = { ...pending, revision: 9, transferDate: later };
  await click('合成甲');
  await click('设置接收人');
  expect(reads.filter((url) => url === path + '/duties')).toHaveLength(3);
  expect(
    Array.from(document.querySelectorAll('.ant-form-item [data-choice]'), (el) => el.getAttribute('data-choice')),
  ).toEqual([b, b]);
  expect(text()).toContain(later);
  await click('确定');
  await confirm();
  expect(posts[2]!.body).toEqual({
    timing: 'scheduled',
    transferDate: later,
    items: [
      { ...org, receiverId: b, revision: 9 },
      { ...sub, receiverId: b },
    ],
  });
  expect(posts[3]!.body).toEqual(posts[2]!.body);
});
it.each(['/duties', '/check', '/departed', '提交'])(
  'AC-FE-F087-14c2 %s 403 清空已显示职责、人员、记录和确认内容',
  async (step) => {
    await render();
    expect(text()).toContain('合成旧记录');
    if (step === '/departed') {
      fail = base + step;
      await click('检查离职退休人员');
    } else {
      if (step === '/duties') fail = path + step;
      await click('合成甲');
      if (step !== '/duties') {
        await click('设置接收人');
        if (step === '/check') fail = path + step;
        await click('确定');
        if (step === '提交') {
          fail = path;
          await confirm();
        }
      }
    }
    expect(text()).toContain('暂无访问权限');
    expect(text()).not.toMatch(/合成|请确认以下信息/);
  },
);
async function unknownReceipt() {
  await open();
  await click('确定');
  fail = path;
  status = 200;
  await confirm();
  expect(text()).toContain('结果待确认');
  fail = 'none';
}
async function verifyRecovery() {
  expect(text()).toContain('结果待确认');
  expect(buttons('确定')[0]?.disabled).toBe(true);
  const key = posts[1]!.headers.get('idempotency-key');
  expect(key).toMatch(/^[0-9a-f-]{36}$/);
  const url = '/api/tenant/commands/' + key + '/result';
  const query = { url, method: 'GET' };
  fail = url;
  status = 404;
  await click('查询结果');
  expect(queries).toEqual([query]);
  expect(text()).toContain('结果待确认');
  expect(buttons('确定')[0]?.disabled).toBe(true);
  fail = 'none';
  items = duties();
  await click('查询结果');
  expect(queries).toEqual([query, query]);
  expect(text()).not.toMatch(/结果待确认|查询结果/);
  await click('合成甲');
  await click('设置接收人');
  expect(buttons('确定')[0]?.disabled).toBe(false);
  expect(posts).toHaveLength(2);
}
it('AC-FE-F087-14c2 切走菜单再回来仍锁原命令，其他身份不受影响', async () => {
  await unknownReceipt();
  const original = identityKey;
  await act(async () => root.render(null));
  identityKey = uniqueSuffix();
  await open();
  expect(buttons('确定')[0]?.disabled).toBe(false);
  await act(async () => root.render(null));
  identityKey = original;
  tenantId = 'other';
  await open();
  expect(buttons('确定')[0]?.disabled).toBe(false);
  await act(async () => root.render(null));
  tenantId = 't';
  await open();
  await verifyRecovery();
});
it.each([false, true])('AC-FE-F087-14c2 无效回执换人后仍锁原单（职责已清空 %s）', async (empty) => {
  await unknownReceipt();
  await click('合成乙');
  expect(text()).not.toContain('结果待确认');
  if (empty) items = [];
  await click('合成甲');
  if (buttons('设置接收人').length) await click('设置接收人');
  await verifyRecovery();
});
it('AC-FE-F087-14c2 明确拒绝保留输入，允许修改后重新检查', async () => {
  await open();
  await chooseRow(1, '合成乙');
  await click('确定');
  fail = path;
  status = 422;
  await confirm();
  expect(text()).toContain('合成拒绝');
  expect(document.querySelectorAll('.ant-form-item [data-choice]')[1]?.getAttribute('data-choice')).toBe(b);
  await chooseRow(1, '合成丙');
  await click('确定');
  expect(posts[2]!.body.items[1]?.receiverId).toBe(c);
});

async function submitLatest(receiverId: string, edited: string) {
  expect(posts).toHaveLength(2);
  await click('确定');
  await confirm();
  const resent = posts.slice(2);
  expect(resent.map(({ url }) => url)).toEqual([path + '/check', path]);
  expect(resent.map(({ body }) => body.items[0]?.revision)).toEqual([9, 9]);
  expect(resent[0]!.body).toEqual({
    timing: 'scheduled',
    transferDate: later,
    items: [
      { ...org, receiverId, revision: 9 },
      { ...sub, receiverId: edited },
    ],
  });
  expect(resent[1]!.body).toEqual(resent[0]!.body);
  expect(resent[1]!.headers.get('idempotency-key')).not.toBe(posts[1]!.headers.get('idempotency-key'));
}
it.each(['版本 8', '403'])('AC-FE-F087-14c2 409 重读迟到（%s）不覆盖重选人员的新版本 9', async (reply) => {
  await open();
  await chooseRow(1, '合成乙');
  await click('确定');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // 故意忽略 signal，即使旧请求已取消也交付迟到的响应。
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const result = respond(url, init);
    if (url === path + '/duties' && reads.filter((u) => u === url).length === 2) {
      await gate;
      if (reply === '403')
        return Response.json({ error: { code: 'FORBIDDEN', message: '旧读取拒绝' } }, { status: 403 });
    }
    return result;
  });
  items[0]!.pending = { ...pending, revision: 8, receiverId: c };
  fail = path;
  status = 409;
  await confirm();
  fail = 'none';
  expect(reads.filter((u) => u === path + '/duties')).toHaveLength(2);
  await click('合成乙');
  items[0]!.pending = { ...pending, revision: 9, transferDate: later };
  await click('合成甲');
  await click('设置接收人');
  expect(reads.filter((u) => u === path + '/duties')).toHaveLength(3);
  await act(async () => release());
  expect(text()).not.toContain('暂无访问权限');
  await click('已核对差异，继续编辑');
  await submitLatest(b, b);
});
it.each(['not_executed', 'failed'] as const)(
  'AC-FE-F087-14c2 跨菜单查单 %s 后按新版本 9 编辑，保留原输入和原因',
  async (result) => {
    await open();
    await chooseRow(1, '合成乙');
    await click('确定');
    fail = path;
    status = 200;
    await confirm();
    const key = posts[1]!.headers.get('idempotency-key');
    await act(async () => root.render(null));
    fail = 'none';
    items[0]!.pending = { ...pending, receiverId: c, revision: 9, transferDate: later };
    await open();
    expect(buttons('确定')[0]?.disabled).toBe(true);
    verdict = result;
    await click('查询结果');
    expect(queries).toEqual([{ method: 'GET', url: '/api/tenant/commands/' + key + '/result' }]);
    expect(text()).toContain(result === 'failed' ? '已确认原命令未执行成功' : '已确认原命令未执行，请核对');
    expect(document.querySelectorAll('.ant-form-item [data-choice]')[1]?.getAttribute('data-choice')).toBe(b);
    expect(buttons('确定')[0]?.disabled).toBe(false);
    await chooseRow(1, '合成丙');
    await submitLatest(c, c);
  },
);
it('AC-FE-F087-14c2 409 自动重读后手动再读按版本 9 核对，保留本人修改', async () => {
  await open();
  await chooseRow(1, '合成乙');
  await click('确定');
  items[0]!.pending = { ...pending, revision: 8 };
  fail = path;
  status = 409;
  await confirm();
  fail = 'none';
  items[0]!.pending = { ...pending, revision: 9, receiverId: c, transferDate: later };
  await click('重读最新版本');
  expect(reads.filter((u) => u === path + '/duties')).toHaveLength(3);
  expect(buttons('确定')[0]?.disabled).toBe(true);
  await click('已核对差异，继续编辑');
  await submitLatest(c, b);
});
