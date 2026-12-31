// @vitest-environment happy-dom
import { App as AntApp, ConfigProvider } from 'antd';
import zhCN from 'antd/es/locale/zh_CN.js';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionProvider } from '../foundation/Session.js';
import { AdjustmentPage } from './AdjustmentPage.js';
import { collection, path } from './model.js';

const { hidden, readonly, ensure } = vi.hoisted(() => ({
  hidden: new Set<string>(),
  readonly: new Set<string>(),
  ensure: async () => undefined,
}));
vi.mock('../foundation/Permissions.js', async (original) => ({
  ...(await original<object>()),
  usePermissions: (object: string) => ({
    ensure,
    snapshot: { objects: { [object]: { dataOperations: { create: true, update: true }, editableFields: ['x'] } } },
    can: () => true,
    field: (key: string) => ({ visible: !hidden.has(key), editable: !hidden.has(key) && !readonly.has(key) }),
  }),
}));

type Row = Record<string, unknown>;
const session = {
  tenantId: 'tenant',
  identityKey: 'writer',
  userId: 'writer',
  tenantName: '合成租户',
  displayName: '申请人',
  timezone: 'Asia/Shanghai',
  source: 'server' as const,
};
const detail = collection + '/adjust';
const list = detail + '/items/transfer';
const endpoint = detail + '/transfer-items';
const fixture = { date: '2032-04-30', trialStart: '2032-06-01', contractEnd: '2035-04-30' };
const names = ['合成员工甲', '合成员工乙', '合成经理'];
const [a, b, manager] = names.map<string>(() => crypto.randomUUID());
const customId = crypto.randomUUID();
const minimum = { employeeId: a, department: { orgId: 'old' }, transferTypeCode: 'move', formId: 'formA' };

/** 与 projectTransfer 的真实返回同形：四项补齐项总带键，合同平铺，自定义字段用 `custom:<id>`。 */
const duty = {
  orgRoles: [{ role: 'person_in_charge', orgId: crypto.randomUUID(), receiverId: b }],
  subordinates: [
    { relation: 'direct', employeeId: crypto.randomUUID(), receiverId: b },
    { relation: 'dotted', employeeId: crypto.randomUUID(), receiverId: manager },
  ],
};
const otherDuty = { orgRoles: [], subordinates: [{ ...duty.subordinates[0], receiverId: manager }] };
const targetId = crypto.randomUUID();
const standard = { endDate: fixture.contractEnd, signingDate: null, number: '合成编号' };
const contractChange = { targetId, ...standard, ['custom:' + customId]: false };
const contract = { targetId, fields: { ...standard, customFields: { [customId]: false } } };
const blank: Row = {
  id: 'manual',
  employeeId: a,
  generatedByItemId: null,
  generatedReason: null,
  baseRecordId: crypto.randomUUID(),
  baseEmployeeRevision: 1,
  departmentId: 'old',
  departmentItemId: null,
  departmentName: '已有部门',
  originalDepartmentName: '原部门甲',
  positionId: null,
  positionItemId: null,
  postId: null,
  levelId: null,
  directManagerId: manager,
  dottedManagerId: null,
  transferTypeCode: 'move',
  formId: 'formA',
  reasonCode: null,
  withEstablishment: false,
  dutyTransfer: null,
  trial: null,
  adjustSalary: false,
  contractChange: null,
  executionResult: null,
  executionResultLabel: null,
  executionReason: null,
  executionMessage: null,
};
const trial = { months: 3, startDate: fixture.trialStart };
const full: Row = { ...blank, withEstablishment: true, dutyTransfer: duty, trial, adjustSalary: true, contractChange };
const linkage = { dutyTransfer: duty, onTrial: trial, adjustSalary: true, contract };
const generated: Row = {
  ...full,
  id: 'generated',
  employeeId: b,
  generatedByItemId: crypto.randomUUID(),
  generatedReason: 'deactivation_transfer',
};
const uuid = /[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i;
let root: ReturnType<typeof createRoot>;
let reads: string[];
let writes: unknown[][];
let status: number;
let revision: number;
let rows: Row[];
let next: Row[] | undefined;
let notExecuted: boolean;

const refusal: Record<number, [string, string]> = {
  403: ['FORBIDDEN', '无权执行该操作'],
  404: ['NOT_FOUND', '合同数据不存在'],
  409: ['REVISION_CONFLICT', '版本冲突'],
  412: ['PRECONDITION_FAILED', '原单版本已变化'],
};
/** 他人先改好的行随版本一起换上：409 与断网两条路径都从下一次读回开始看到。 */
function advance() {
  if (!next) return;
  rows = next;
  next = undefined;
  revision++;
}
function write(url: string, init: RequestInit) {
  writes.push([url, init.method, new Headers(init.headers).get('if-match'), JSON.parse(String(init.body))]);
  if (!status) {
    advance();
    throw new TypeError('offline');
  }
  if (status !== 200) {
    if (status === 409 || status === 412) advance();
    const [code, message] = refusal[status]!;
    return Response.json({ error: { code, message } }, { status });
  }
  advance();
  revision = Number(new Headers(init.headers).get('if-match')) + 1;
  const id = init.method === 'POST' ? 'saved' : url.split('/').at(-1);
  return Response.json({ adjustmentId: 'adjust', revision, items: [{ id }] });
}
const clipped = (row: Row) =>
  Object.fromEntries(
    Object.entries(row)
      .filter(([key]) => key === 'contractChange' || !hidden.has('transferItems.' + key))
      .map(([key, value]) => [key, hidden.has('transferItems.' + key) ? null : value]),
  );
function read(url: string): unknown {
  if (url.includes('/commands/'))
    return {
      commandId: url.split('/').at(-2),
      commandType: 'PATCH ' + collection + '/:id/transfer-items/:id',
      businessId: null,
      businessType: null,
      revision: null,
      status: notExecuted ? 'not_executed' : 'pending',
      httpStatus: 503,
      completedAt: fixture.date + 'T12:00:00.000Z',
    };
  if (url === detail)
    return {
      id: 'adjust',
      revision,
      effectiveDate: fixture.date,
      createdBy: 'writer',
      subject: '合成申请',
      approvalStatus: 0,
      approvalInstanceId: null,
      contentView: { mode: 'live' },
      sections: { org: { count: 0 }, position: { count: 0 }, transfer: { count: rows.length, hiddenRowCount: 0 } },
    };
  if (url === detail + '/preview')
    return {
      effectiveDate: fixture.date,
      roots: [{ key: 'old', orgId: 'old', itemId: null, name: '已有部门', mark: null, masked: [], children: [] }],
    };
  if (url === list) return { adjustmentId: 'adjust', section: 'transfer', items: rows.map(clipped), hiddenRowCount: 0 };
  if (url.startsWith('/api/tenant/employment/transfers/catalog'))
    return { types: [{ code: 'move', name: '平调', formId: 'formA' }], reasons: [] };
  const people = [a, b, manager].map((id, index) => ({ id, name: names[index] }));
  if (url.startsWith('/api/tenant/employment/employees?')) return { items: people };
  if (url.startsWith('/api/tenant/personnel/employees/')) return people.find((p) => url.endsWith(p.id!)) ?? {};
  return { items: [], total: 0 };
}

beforeEach(() => {
  hidden.clear();
  readonly.clear();
  session.identityKey = crypto.randomUUID();
  reads = [];
  writes = [];
  status = 200;
  revision = 1;
  rows = [full];
  next = undefined;
  notExecuted = true;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.body.appendChild(document.createElement('div')));
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method !== 'GET') return write(url, init);
    reads.push(url);
    return Response.json(read(url));
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

async function open(page: 'transfer' | 'detail' = 'transfer') {
  const suffix = page === 'detail' ? '' : '&action=editor&view=transfer';
  const children = h(MemoryRouter, { initialEntries: [path + '?id=adjust' + suffix] }, h(AdjustmentPage));
  await act(async () =>
    root.render(h(ConfigProvider, { locale: zhCN }, h(AntApp, null, h(SessionProvider, { session, children })))),
  );
}
const button = (label: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll('button')].find((el) => el.textContent?.replace(/\s/g, '') === label)!;
async function click(label: string, scope?: ParentNode) {
  const target = button(label, scope);
  expect(target?.disabled, label).toBe(false);
  await act(async () => target.click());
}
const modal = () => document.querySelector('.ant-modal')!;
const field = (label: string) =>
  [...document.querySelectorAll('.ant-modal .ant-form-item')].find(
    (el) => el.querySelector('label')?.textContent === label,
  );
/** 控件外的显示文字：下拉看选中项，只读看整块。 */
const shown = (label: string) => {
  const item = field(label);
  expect(item, label).toBeTruthy();
  return (item!.querySelector('.ant-select') ?? item!.querySelector('.ant-form-item-control'))!.textContent;
};
const locked = (label: string) => !field(label)?.querySelector('input, select, textarea');
const dropdowns = new WeakMap<Element, Element>();
async function pick(label: string, name: string) {
  const native = field(label)?.querySelector('select');
  if (native) {
    const option = [...native.options].find((el) => el.textContent === name);
    expect(option, label + ' ' + name).toBeTruthy();
    return act(async () => {
      native.value = option!.value;
      native.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
  const select = field(label)?.querySelector('.ant-select');
  expect(select, label).toBeTruthy();
  const overlays = () => [...document.querySelectorAll('.ant-select-dropdown')];
  const before = new Set(overlays());
  await act(async () => {
    select!.querySelector('.ant-select-selector')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  const added = overlays().find((el) => !before.has(el));
  if (added) dropdowns.set(select!, added);
  const options = [...dropdowns.get(select!)!.querySelectorAll<HTMLElement>('.ant-select-item-option')];
  const option = options.find((el) => el.textContent === name);
  expect(option, label + ' ' + name).toBeTruthy();
  await act(async () => option!.click());
}
const trialInput = (name: 'Months' | 'StartDate') =>
  field('设置试岗')?.querySelector<HTMLInputElement>(`input[name="onTrial${name}"]`);
async function type(name: 'Months' | 'StartDate', value: string) {
  const input = trialInput(name);
  expect(input, '设置试岗 ' + name).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const draft = () => [trialInput('Months')?.value, trialInput('StartDate')?.value];
const row = (id: string) => document.querySelector<HTMLTableRowElement>(`tr[data-row-key="${id}"]`)!;
function cells(id = 'manual') {
  const heads = [...row(id).closest('table')!.querySelectorAll('thead th')].map((el) => el.textContent!);
  return Object.fromEntries(heads.map((head, index) => [head, row(id).cells[index]?.textContent]));
}
/** 核对表一行：[原值, 最新值, 我的输入]。 */
function difference(label: string) {
  const line = [...modal().querySelectorAll('table tbody tr')].find(
    (el) => el.querySelector('td')?.textContent === label,
  );
  // 内核核对表给文案加引号（CommandStatus display），各字段一致，这里只比内容。
  return line && [...line.querySelectorAll('td')].slice(1).map((el) => el.textContent.replace(/^"(.*)"$/, '$1'));
}
async function edit(...items: Row[]) {
  if (items.length) rows = items;
  await open();
  await click('编辑明细', row('manual'));
}
async function editGenerated(item = generated) {
  rows = [item];
  await open();
  const target = row('generated').querySelector<HTMLButtonElement>('button[aria-label="编辑"]');
  expect(target?.disabled, '停用转移生成行编辑入口').toBe(false);
  await act(async () => target!.click());
}
const patch = (body: object, version = 1) => [endpoint + '/manual', 'PATCH', String(version), body];
const confirm = '已核对差异，继续编辑';
const hint = '部分补齐项无权查看或编辑，试岗和调薪只能查看';
const unseen = '（不在可见范围）';
/** DEC-1612：没改过的项不列旧值，写明这一笔怎么处理；改过但现在不能写的项保留草稿并写明原因。 */
const keepLatest = '未修改，按最新值提交';
const keepEmpty = '未修改，按空提交';
const held = '（有未提交的改动，现在不能改）';
/** DEC-1615：没提交的草稿在其他字段保存后不保留，发送前就要写明。 */
const dropped = (fields: string) => `本次不提交：${fields}；保存后这些内容不保留，需要时请重新填写`;
/** 任何位置不出现内部 ID、原始原因码、请求键或未转换的对象。 */
function clean() {
  expect(document.body.textContent).not.toMatch(uuid);
  expect(document.body.textContent).not.toMatch(/\[object|months|subordinates|targetId|[A-Z]{4,}_[A-Z]/);
}

it.each([
  ['带编', { withEstablishment: true }, { 带编调动: '是', 设置试岗: '--', 调薪标志: '否' }],
  ['试岗含开始日期', { trial }, { 设置试岗: '3 个月，2032-06-01 开始', 带编调动: '否' }],
  ['试岗不含开始日期', { trial: { months: 3, startDate: null } }, { 设置试岗: '3 个月' }],
  ['调薪', { adjustSalary: true }, { 调薪标志: '是', 设置试岗: '--' }],
  ['四项都有', full, { 带编调动: '是', 调薪标志: '是', 职责转交: '有', 变更合同: '有' }],
] as const)('L1 往返 %s：读出后只改直属经理，不带补齐项，读回不变', async (_name, values, texts) => {
  const item: Row = { ...blank, ...values };
  next = [{ ...item, directManagerId: b }];
  await edit(item);
  expect(cells()).toMatchObject(texts);
  const value = item.trial as typeof trial | null;
  expect(draft()).toEqual([String(value?.months ?? ''), value?.startDate ?? '']);
  expect(shown('带编调动')).toBe(item.withEstablishment ? '是' : '否');
  expect(shown('调薪标志')).toBe(item.adjustSalary ? '是' : '否');
  await pick('直属经理', '合成员工乙');
  await click('保存');
  expect(writes).toEqual([patch({ directManagerId: b })]);
  expect(cells()).toMatchObject({ ...texts, 直属经理: '合成员工乙' });
  clean();
});

it('L1 改了又改回原值不算改动，不发请求', async () => {
  await edit();
  await type('Months', '5');
  await type('Months', '3');
  await pick('调薪标志', '否');
  await pick('调薪标志', '是');
  await pick('带编调动', '否');
  await pick('带编调动', '是');
  await click('保存');
  expect(writes).toEqual([]);
  expect(cells()).toMatchObject({ 设置试岗: '3 个月，2032-06-01 开始', 调薪标志: '是', 带编调动: '是' });
});

const { onTrial: _onTrial, ...noTrial } = linkage;
const { adjustSalary: _adjustSalary, ...noSalary } = linkage;
it.each([
  ['改试岗', () => type('Months', '5'), { ...linkage, onTrial: { ...trial, months: 5 } }],
  ['清空开始日期', () => type('StartDate', ''), { ...linkage, onTrial: { months: 3 } }],
  ['清空试岗', () => type('Months', '').then(() => type('StartDate', '')), noTrial],
  ['取消调薪', () => pick('调薪标志', '否'), noSalary],
])('L2 只%s，职责转交、合同和其余项按原值整份带回', async (_name, change, expected) => {
  await edit();
  await change();
  await click('保存');
  expect(writes).toEqual([patch({ linkage: expected })]);
});

it('L2 原来没有调薪，只加调薪，其余三项原样带回', async () => {
  await edit({ ...full, adjustSalary: false });
  await pick('调薪标志', '是');
  await click('保存');
  expect(writes).toEqual([patch({ linkage })]);
});

it.each([
  ['试岗', { trial }, () => type('Months', '').then(() => type('StartDate', ''))],
  ['调薪', { adjustSalary: true }, () => pick('调薪标志', '否')],
] as const)('L2 清掉唯一的%s，发空的整份补齐项', async (_name, values, change) => {
  await edit({ ...blank, ...values });
  await change();
  await click('保存');
  expect(writes).toEqual([patch({ linkage: {} })]);
});

it('L2 带编和试岗一起改，各发各的键', async () => {
  await edit({ ...blank, adjustSalary: true });
  await pick('带编调动', '是');
  await type('Months', '60');
  await click('保存');
  expect(writes).toEqual([
    patch({ withEstablishment: true, linkage: { onTrial: { months: 60 }, adjustSalary: true } }),
  ]);
});

it.each([
  ['只填开始日期', '', fixture.trialStart],
  ['期限为 0', '0', ''],
  ['期限超过 60', '61', ''],
  ['期限不是整数', '1.5', ''],
])('试岗%s，提示后零请求，草稿保留', async (_name, months, startDate) => {
  await edit(blank);
  await type('StartDate', startDate);
  await type('Months', months);
  await click('保存');
  expect(writes).toEqual([]);
  expect(field('设置试岗')?.textContent).toContain('试岗期限须为 1 至 60 的整数');
  expect(draft()).toEqual([months, startDate]);
});

it('新增可填三项，换员工和重开都清空，提交时合成整份补齐项', async () => {
  await open();
  await click('新增调动');
  await pick('员工', '合成员工乙');
  await type('Months', '6');
  await type('StartDate', fixture.trialStart);
  await pick('调薪标志', '是');
  await pick('带编调动', '是');
  await pick('员工', '合成员工甲');
  expect(draft()).toEqual(['', '']);
  for (const label of ['带编调动', '调薪标志']) expect(shown(label)).not.toBe('是');
  await type('Months', '6');
  await click('取消', modal());
  await click('新增调动');
  expect(draft()).toEqual(['', '']);
  await pick('员工', '合成员工甲');
  await pick('目标部门', '已有部门');
  await pick('调动类型', '平调');
  await type('Months', '6');
  await pick('调薪标志', '是');
  await pick('带编调动', '是');
  await click('保存');
  expect(writes).toEqual([
    [
      endpoint,
      'POST',
      '1',
      { ...minimum, withEstablishment: true, linkage: { onTrial: { months: 6 }, adjustSalary: true } },
    ],
  ]);
});

const labels = { dutyTransfer: '职责转交', trial: '设置试岗', adjustSalary: '调薪标志' } as const;
async function onlyEstablishment() {
  for (const label of ['设置试岗', '调薪标志']) expect(locked(label), label).toBe(true);
  expect(modal().textContent).toContain(hint);
  await pick('带编调动', '否');
  await click('保存');
  expect(writes).toEqual([patch({ withEstablishment: false })]);
  clean();
}
it.each(['dutyTransfer', 'trial', 'adjustSalary'] as const)(
  'L3 只缺 %s，试岗和调薪整块只读并提示，带编仍可改',
  async (key) => {
    const { [key]: _missing, ...item } = full;
    await edit(item);
    expect(shown(labels[key])).toBe(unseen);
    if (key !== 'trial') expect(shown('设置试岗')).toBe('3 个月，2032-06-01 开始');
    if (key !== 'adjustSalary') expect(shown('调薪标志')).toBe('是');
    await onlyEstablishment();
  },
);
it('L3 只没有变更合同查看权，试岗和调薪整块只读并提示，带编仍可改', async () => {
  hidden.add('transferItems.contractChange');
  await edit();
  expect(field('变更合同')).toBeUndefined();
  expect(shown('设置试岗')).toBe('3 个月，2032-06-01 开始');
  await onlyEstablishment();
});
it.each([
  ['dutyTransfer', '职责转交'],
  ['contractChange', '变更合同'],
])('L3 已填的%s只读，改试岗必被拒绝，整块只读并提示；没填则不受影响', async (key) => {
  readonly.add('transferItems.' + key);
  await edit();
  await onlyEstablishment();
  writes = [];
  rows = [{ ...full, [key]: null }];
  await act(async () => root.unmount());
  root = createRoot(document.body.appendChild(document.createElement('div')));
  session.identityKey = crypto.randomUUID();
  revision = 1;
  await open();
  await click('编辑明细', row('manual'));
  expect(modal().textContent).not.toContain(hint);
  await type('Months', '5');
  await click('保存');
  const rest = Object.fromEntries(
    Object.entries(linkage).filter(([name]) => name !== (key === 'contractChange' ? 'contract' : key)),
  );
  expect(writes).toEqual([patch({ linkage: { ...rest, onTrial: { ...trial, months: 5 } } })]);
});
it('L3 试岗没填且只读，调薪按自己的编辑权仍可改', async () => {
  readonly.add('transferItems.trial');
  await edit(blank);
  expect(locked('设置试岗')).toBe(true);
  expect(shown('设置试岗')).toBe('--');
  await pick('调薪标志', '是');
  await click('保存');
  expect(writes).toEqual([patch({ linkage: { adjustSalary: true } })]);
});

it.each([404, 403])('L4 页面 服务端 %i 拒绝只改试岗，显示原文，草稿保留，不加猜测', async (code) => {
  const visible = code === 404 ? null : { targetId, signingDate: null };
  await edit({ ...full, contractChange: visible });
  expect(modal().textContent).not.toContain(hint);
  await type('Months', '5');
  status = code;
  await click('保存');
  const sent = visible ? { contract: { targetId, fields: { signingDate: null } } } : {};
  const { contract: _contract, ...rest } = linkage;
  expect(writes).toEqual([patch({ linkage: { ...rest, ...sent, onTrial: { ...trial, months: 5 } } })]);
  expect(modal().textContent).toContain(refusal[code]![1]);
  expect(modal().textContent).not.toMatch(/没有变更合同|合同范围/);
  expect(draft()).toEqual(['5', fixture.trialStart]);
  expect(button('保存', modal()).disabled).toBe(false);
  clean();
});

const base: Row = { ...full, trial: null, adjustSalary: false };
const theirs: Row = { ...base, adjustSalary: true, dutyTransfer: otherDuty };
const mine = { months: 5 };
async function conflict(first = base, latest = theirs, code = 409) {
  await edit(first);
  await type('Months', '5');
  status = code;
  next = [latest];
  await click('保存');
  expect(button('保存', modal()).disabled).toBe(true);
}
it('L5 本人只改试岗，他人改调薪和职责转交，四项都列出，确认后带最新值加本人试岗', async () => {
  await conflict();
  expect(difference('设置试岗')).toEqual(['--', '--', '5 个月']);
  expect(difference('调薪标志')).toEqual(['否', '是', keepLatest]);
  expect(difference('职责转交')).toEqual(['有', '有（内容已变）', keepLatest]);
  expect(difference('变更合同')).toEqual(['有', '有', keepLatest]);
  expect(difference('带编调动')).toBeUndefined();
  clean();
  await click(confirm, modal());
  expect(draft()).toEqual(['5', '']);
  status = 200;
  await click('保存');
  const sent = { dutyTransfer: duty, onTrial: mine, contract };
  expect(writes).toEqual([
    patch({ linkage: sent }),
    patch({ linkage: { ...sent, dutyTransfer: otherDuty, adjustSalary: true } }, 2),
  ]);
});
it('L5 HTTP 412 同样重读核对，四项按读回的最新值合成', async () => {
  await conflict(base, theirs, 412);
  expect(modal().textContent).toContain(refusal[412]![1]);
  expect(difference('设置试岗')).toEqual(['--', '--', '5 个月']);
  expect(difference('调薪标志')).toEqual(['否', '是', keepLatest]);
  await click(confirm, modal());
  status = 200;
  await click('保存');
  const sent = { dutyTransfer: otherDuty, onTrial: mine, adjustSalary: true, contract };
  expect(writes[1]).toEqual(patch({ linkage: sent }, 2));
});
it('L5 再次 409，核对表改列第二次读回的内容，提交合成再取最新', async () => {
  await conflict();
  await click(confirm, modal());
  next = [{ ...theirs, dutyTransfer: null, trial: { months: 9, startDate: null }, withEstablishment: false }];
  await click('保存');
  expect(difference('设置试岗')).toEqual(['--', '9 个月', '5 个月']);
  expect(difference('调薪标志')).toEqual(['是', '是', keepLatest]);
  expect(difference('职责转交')).toEqual(['有', '无', keepEmpty]);
  expect(difference('带编调动')).toEqual(['是', '否', keepLatest]);
  await click(confirm, modal());
  status = 200;
  await click('保存');
  expect(writes[2]).toEqual(patch({ linkage: { onTrial: mine, adjustSalary: true, contract } }, 3));
});
it('L5 冲突后关窗再在页内确认，重开不带旧草稿，提交按最新合成', async () => {
  await conflict();
  await click('取消', modal());
  await click(confirm);
  await click('编辑明细', row('manual'));
  expect(draft()).toEqual(['', '']);
  expect(shown('调薪标志')).toBe('是');
  await type('Months', '7');
  status = 200;
  await click('保存');
  const sent = { dutyTransfer: otherDuty, onTrial: { months: 7 }, adjustSalary: true, contract };
  expect(writes[1]).toEqual(patch({ linkage: sent }, 2));
});
it('L5 重读时职责转交收权，试岗不再发送，其他改动照发', async () => {
  const { dutyTransfer: _duty, ...clippedRow } = theirs;
  await edit(base);
  await type('Months', '5');
  await pick('直属经理', '合成员工乙');
  status = 409;
  next = [clippedRow];
  await click('保存');
  expect(difference('职责转交')?.[1]).toBe(unseen);
  expect(modal().textContent).toContain(hint);
  expect(locked('设置试岗')).toBe(true);
  clean();
  await click(confirm, modal());
  status = 200;
  await click('保存');
  expect(writes[1]).toEqual(patch({ directManagerId: b }, 2));
});
it('L5 收权后再次重读恢复，试岗草稿重新可用，核对后带回恢复的职责转交', async () => {
  const { dutyTransfer: _duty, ...clippedRow } = theirs;
  await conflict(base, clippedRow);
  await click(confirm, modal());
  expect(locked('设置试岗')).toBe(true);
  await pick('直属经理', '合成员工乙');
  next = [theirs];
  await click('保存');
  expect(writes[1]).toEqual(patch({ directManagerId: b }, 2));
  await click(confirm, modal());
  expect(modal().textContent).not.toContain(hint);
  expect(draft()).toEqual(['5', '']);
  status = 200;
  await click('保存');
  const sent = { dutyTransfer: otherDuty, onTrial: mine, adjustSalary: true, contract };
  expect(writes[2]).toEqual(patch({ directManagerId: b, linkage: sent }, 3));
});

const { dutyTransfer: _otherDuty, ...withoutDuty } = theirs;
const nine = { months: 9, startDate: null };
it('P2-1 重读不再返回带编，确认后不带带编，其余改动照发，草稿和原因都看得到', async () => {
  const { withEstablishment: _with, ...latest } = base;
  await edit(base);
  await pick('带编调动', '否');
  await pick('直属经理', '合成员工乙');
  status = 409;
  next = [latest];
  await click('保存');
  expect(writes).toEqual([patch({ withEstablishment: false, directManagerId: b })]);
  expect(difference('带编调动')).toEqual(['是', unseen, '否']);
  const skipped = difference('补齐项');
  await click(confirm, modal());
  const kept = shown('带编调动');
  status = 200;
  await click('保存');
  expect(writes[1]).toEqual(patch({ directManagerId: b }, 2));
  expect(skipped?.[2]).toBe(dropped('带编调动'));
  expect(kept).toBe('否' + held);
});
it('P2-1 只改了带编且重读不再返回，保存不发请求也不关窗', async () => {
  const { withEstablishment: _with, ...latest } = base;
  await edit(base);
  await pick('带编调动', '否');
  status = 409;
  next = [latest];
  await click('保存');
  await click(confirm, modal());
  status = 200;
  await click('保存');
  expect(writes).toEqual([patch({ withEstablishment: false })]);
  expect(modal()).toBeTruthy();
  expect(shown('带编调动')).toBe('否' + held);
});
it('P2-2 重读后试岗和调薪变只读，草稿不被最新值盖掉；再撞一次冲突仍保留且不提交', async () => {
  await edit(base);
  await type('Months', '5');
  await type('StartDate', fixture.trialStart);
  await pick('调薪标志', '是');
  await pick('直属经理', '合成员工乙');
  status = 409;
  const latest = { ...withoutDuty, trial: nine, adjustSalary: false };
  for (const version of [2, 3]) {
    next = [{ ...latest, baseEmployeeRevision: version }];
    await click('保存');
    expect(shown('设置试岗')).toBe('5 个月，2032-06-01 开始' + held);
    expect(shown('调薪标志')).toBe('是' + held);
    expect(difference('设置试岗')?.slice(1)).toEqual(['9 个月', '5 个月，2032-06-01 开始']);
    // 第一次确认后基线里已没有职责转交，第二次重读对它没有新变化，不再列出。
    const lost = version === 2 ? [unseen, '未修改，本次不提交'] : undefined;
    expect(difference('职责转交')?.slice(1)).toEqual(lost);
    expect(difference('补齐项')?.[2]).toBe(dropped('设置试岗、调薪标志'));
    clean();
    await click(confirm, modal());
    expect(shown('设置试岗')).toBe('5 个月，2032-06-01 开始' + held);
    expect(shown('调薪标志')).toBe('是' + held);
  }
  status = 200;
  await click('保存');
  expect(writes.slice(1)).toEqual([patch({ directManagerId: b }, 2), patch({ directManagerId: b }, 3)]);
});
it('P2-2 没有别的可提交字段，保存不发请求也不关窗，草稿和原因都看得到', async () => {
  await conflict(base, { ...withoutDuty, trial: nine });
  await click(confirm, modal());
  status = 200;
  const before = reads.length;
  await click('保存');
  expect(writes).toHaveLength(1);
  expect(reads).toHaveLength(before);
  expect(modal()).toBeTruthy();
  expect(locked('设置试岗')).toBe(true);
  expect(shown('设置试岗')).toBe('5 个月' + held);
  expect(modal().textContent).toContain('本次不提交：设置试岗');
  expect(button('保存', modal()).disabled).toBe(false);
});
it.each([
  [
    '设置试岗',
    '5 个月',
    () => type('Months', '5'),
    { ...withoutDuty, adjustSalary: false, trial: { ...nine, ...mine } },
  ],
  ['调薪标志', '是', () => pick('调薪标志', '是'), withoutDuty],
  ['带编调动', '否', () => pick('带编调动', '否'), { ...base, withEstablishment: false }],
])('第 2 轮 P2-2 只改%s，重读值碰巧相同但已不能写，保存不发请求也不关窗', async (label, value, change, latest) => {
  await edit(base);
  await change();
  status = 409;
  next = [latest];
  // 带编单独判权，与最新值相同又不能写只会来自收回编辑权。
  if (label === '带编调动') readonly.add('transferItems.withEstablishment');
  await click('保存');
  expect(difference(label)?.slice(1)).toEqual([value, value]);
  await click(confirm, modal());
  expect(locked(label)).toBe(true);
  status = 200;
  const before = reads.length;
  await click('保存');
  expect(writes).toHaveLength(1);
  expect(reads).toHaveLength(before);
  expect(modal(), '窗口还开着').toBeTruthy();
  expect(shown(label)).toBe(value + held);
  expect(modal().textContent).toContain('本次不提交：' + label);
  expect(button('保存', modal()).disabled).toBe(false);
});
it('第 2 轮 P2-1 四项都改、三项不能提交，发送前写明不保留；只发经理，成功后关窗，重开显示库里的值', async () => {
  const stored: Row = { ...base, trial: nine };
  const { withEstablishment: _with, dutyTransfer: _duty, ...latest } = stored;
  await edit(base);
  await pick('带编调动', '否');
  await type('Months', '5');
  await pick('调薪标志', '是');
  await pick('直属经理', '合成员工乙');
  status = 409;
  next = [latest];
  await click('保存');
  const first = { dutyTransfer: duty, onTrial: mine, adjustSalary: true, contract };
  expect(writes).toEqual([patch({ withEstablishment: false, directManagerId: b, linkage: first })]);
  expect(difference('补齐项')?.[2]).toBe(dropped('带编调动、设置试岗、调薪标志'));
  await click(confirm, modal());
  expect(shown('补齐项')).toContain(dropped('带编调动、设置试岗、调薪标志'));
  expect(['带编调动', '设置试岗', '调薪标志'].map(shown)).toEqual(['否', '5 个月', '是'].map((text) => text + held));
  status = 200;
  next = [{ ...stored, directManagerId: b }];
  await click('保存');
  expect(writes.slice(1)).toEqual([patch({ directManagerId: b }, 2)]);
  expect(modal(), '成功后关窗').toBeNull();
  await click('编辑明细', row('manual'));
  expect(['带编调动', '调薪标志', '直属经理'].map(shown)).toEqual(['是', '否', '合成员工乙']);
  expect(draft()).toEqual(['9', '']);
  expect(modal().textContent).not.toMatch(/未提交的改动|本次不提交/);
  clean();
});
it('P2-2 只有试岗变只读，同时改了调薪的只发调薪那一组，核对表写明试岗不提交', async () => {
  await edit(base);
  await type('Months', '3');
  await pick('调薪标志', '是');
  status = 409;
  next = [{ ...base, dutyTransfer: otherDuty }];
  readonly.add('transferItems.trial');
  await click('保存');
  const first = { dutyTransfer: duty, onTrial: { months: 3 }, adjustSalary: true, contract };
  expect(writes).toEqual([patch({ linkage: first })]);
  const [mineOnly, skipped] = [difference('设置试岗'), difference('补齐项')];
  await click(confirm, modal());
  const kept = shown('设置试岗');
  status = 200;
  await click('保存');
  expect(writes[1]).toEqual(patch({ linkage: { dutyTransfer: otherDuty, adjustSalary: true, contract } }, 2));
  expect(kept).toBe('3 个月' + held);
  expect(mineOnly).toEqual(['--', '--', '3 个月']);
  expect(skipped?.[2]).toBe(dropped('设置试岗'));
});
it('P2-2 重新读取后恢复可编辑，草稿重新可用，按当时最新值核对后提交', async () => {
  const { withEstablishment: _with, ...latest } = withoutDuty;
  await edit(base);
  await type('Months', '5');
  await pick('带编调动', '否');
  status = 409;
  next = [latest];
  await click('保存');
  const fixed = ['设置试岗', '带编调动'].map(locked);
  rows = [{ ...theirs, trial: nine }];
  revision++;
  await click('重读最新版本', modal());
  expect(difference('设置试岗')).toEqual(['--', '9 个月', '5 个月']);
  expect(difference('带编调动')).toEqual(['是', '是', '否']);
  expect(difference('补齐项')).toBeUndefined();
  expect(fixed).toEqual([true, true]);
  await click(confirm, modal());
  expect(draft()).toEqual(['5', '']);
  expect(shown('带编调动')).toBe('否');
  expect(modal().textContent).not.toContain(held);
  status = 200;
  await click('保存');
  const sent = { dutyTransfer: otherDuty, onTrial: mine, adjustSalary: true, contract };
  expect(writes[1]).toEqual(patch({ withEstablishment: false, linkage: sent }, 3));
});
it('P2-4 没改过的项写明按最新值或按空提交，请求体与核对表一致', async () => {
  await conflict(base, { ...theirs, dutyTransfer: null, contractChange: null });
  const listed = ['调薪标志', '职责转交', '变更合同'].map(difference);
  await click(confirm, modal());
  status = 200;
  await click('保存');
  expect(writes[1]).toEqual(patch({ linkage: { onTrial: mine, adjustSalary: true } }, 2));
  expect(listed).toEqual([
    ['否', '是', keepLatest],
    ['有', '无', keepEmpty],
    ['有', '无或不可见', keepEmpty],
  ]);
});
it('P2-4 主动清空的试岗仍显示为空，不当成没改过', async () => {
  await edit();
  await type('Months', '');
  await type('StartDate', '');
  status = 409;
  next = [{ ...full, trial: nine }];
  await click('保存');
  const listed = ['设置试岗', '调薪标志'].map(difference);
  await click(confirm, modal());
  status = 200;
  await click('保存');
  expect(writes[1]).toEqual(patch({ linkage: { dutyTransfer: duty, adjustSalary: true, contract } }, 2));
  expect(listed).toEqual([
    ['3 个月，2032-06-01 开始', '9 个月', '--'],
    ['是', '是', keepLatest],
  ]);
});
it('P2-4 只取消调薪，他人清空了试岗，试岗写按空提交，请求不带试岗', async () => {
  await edit();
  await pick('调薪标志', '否');
  status = 409;
  next = [{ ...full, trial: null }];
  await click('保存');
  const listed = ['设置试岗', '调薪标志'].map(difference);
  await click(confirm, modal());
  status = 200;
  await click('保存');
  expect(writes[1]).toEqual(patch({ linkage: { dutyTransfer: duty, contract } }, 2));
  expect(listed).toEqual([
    ['3 个月，2032-06-01 开始', '--', keepEmpty],
    ['是', '是', '否'],
  ]);
});
it('P2-4 只改经理时，他人改过的带编和试岗写按最新值，请求只带经理', async () => {
  await edit(base);
  await pick('直属经理', '合成员工乙');
  status = 409;
  next = [{ ...base, withEstablishment: false, trial: nine }];
  await click('保存');
  const listed = ['带编调动', '设置试岗'].map(difference);
  await click(confirm, modal());
  status = 200;
  await click('保存');
  expect(writes[1]).toEqual(patch({ directManagerId: b }, 2));
  expect(listed).toEqual([
    ['是', '否', keepLatest],
    ['--', '9 个月', keepLatest],
  ]);
});

it('L6 主动清空试岗、取消调薪和带编，核对区显示为空或否，不显示无权', async () => {
  await edit();
  await type('Months', '');
  await type('StartDate', '');
  await pick('调薪标志', '否');
  await pick('带编调动', '否');
  status = 409;
  next = [{ ...full, trial: { months: 9, startDate: null }, directManagerId: null }];
  await click('保存');
  expect(difference('设置试岗')).toEqual(['3 个月，2032-06-01 开始', '9 个月', '--']);
  expect(difference('调薪标志')).toEqual(['是', '是', '否']);
  expect(modal().querySelector('table')?.textContent).not.toContain(unseen);
  await click(confirm, modal());
  expect(draft()).toEqual(['', '']);
  status = 200;
  await click('保存');
  expect(writes[1]).toEqual(patch({ withEstablishment: false, linkage: { dutyTransfer: duty, contract } }, 2));
});
it('L6 对照 重读真的缺带编和试岗的键，最新值显示无权', async () => {
  const { withEstablishment: _with, trial: _trial, ...latest } = theirs;
  await edit(base);
  await type('Months', '5');
  await pick('带编调动', '否');
  status = 409;
  next = [latest];
  await click('保存');
  expect(difference('带编调动')).toEqual(['是', unseen, '否']);
  expect(difference('设置试岗')?.[1]).toBe(unseen);
});

it.each([
  [{ status: 'pending' }, '待执行'],
  [{ status: 'executed', failedItemCount: 0 }, '已执行'],
  [{ status: 'executed', failedItemCount: 2 }, '已执行，2 项失败'],
  [{ status: 'failed', reason: 'PREDECESSOR_FAILED' }, '执行失败：前序业务生效失败'],
  [{ status: 'failed', reason: 'RULE_REJECTED' }, '执行失败'],
  [{ status: 'failed', reason: 'constructor' }, '执行失败'],
  [{ status: 'failed', reason: null }, '执行失败'],
])('L7 执行状态 %j 显示“%s”，没有该键的行留空', async (linkageStatus, expected) => {
  rows = [{ ...full, linkageStatus }, generated];
  for (const page of ['transfer', 'detail'] as const) {
    await open(page);
    expect(cells().执行状态, page).toBe(expected);
    expect(cells('generated').执行状态, page).toBe('--');
    expect(document.body.textContent).not.toMatch(/未执行|constructor/);
    clean();
    await act(async () => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement('div')));
  }
});
it('L7 没有一行返回执行状态时不出现该列', async () => {
  await open();
  expect(cells()).toMatchObject({ 设置试岗: '3 个月，2032-06-01 开始', 职责转交: '有' });
  expect(Object.keys(cells())).not.toContain('执行状态');
});

it.each(['transfer', 'detail'] as const)('列表 %s 合同为空不写成没有，职责转交为空写无，不显示内容', async (page) => {
  rows = [blank, { ...full, id: 'second' }];
  await open(page);
  expect(cells()).toMatchObject({
    带编调动: '否',
    设置试岗: '--',
    调薪标志: '否',
    职责转交: '无',
    变更合同: '无或不可见',
  });
  expect(cells('second')).toMatchObject({ 带编调动: '是', 职责转交: '有', 变更合同: '有' });
  expect(document.body.textContent).not.toMatch(/合成编号|2035-04-30/);
  clean();
});
it('列表 无权查看的补齐项不出列', async () => {
  for (const key of ['trial', 'contractChange']) hidden.add('transferItems.' + key);
  await open();
  const heads = Object.keys(cells());
  expect(heads).toEqual(expect.arrayContaining(['带编调动', '调薪标志', '职责转交']));
  expect(heads).not.toContain('设置试岗');
  expect(heads).not.toContain('变更合同');
});

it('L8 生成行补齐项只读，不提示收权，请求体只有改动的经理', async () => {
  await editGenerated();
  expect(shown('带编调动')).toBe('是');
  expect(shown('设置试岗')).toBe('3 个月，2032-06-01 开始');
  expect(shown('调薪标志')).toBe('是');
  for (const label of ['带编调动', '设置试岗', '调薪标志', '职责转交', '变更合同'])
    expect(locked(label), label).toBe(true);
  expect(modal().textContent).not.toContain(hint);
  await pick('直属经理', '合成员工甲');
  status = 409;
  next = [{ ...generated, adjustSalary: false, trial: null }];
  await click('保存');
  expect(difference('直属经理')).toEqual(['合成经理', '合成经理', '合成员工甲']);
  await click(confirm, modal());
  status = 200;
  await click('保存');
  const url = endpoint + '/generated';
  expect(writes).toEqual([
    [url, 'PATCH', '1', { directManagerId: a }],
    [url, 'PATCH', '2', { directManagerId: a }],
  ]);
  clean();
});

const snapshot = () => {
  const items = [...modal().querySelectorAll('.ant-descriptions-item')];
  return Object.fromEntries(
    items.map((el) => [
      el.querySelector('.ant-descriptions-item-label')?.textContent,
      el.querySelector('.ant-descriptions-item-content')?.textContent,
    ]),
  );
};
it('L9 手工行结果未知，回查列出新值，草稿保留；未执行后重提撞 409，核对后按最新合成', async () => {
  await edit(base);
  await type('Months', '5');
  await pick('调薪标志', '是');
  status = 0;
  next = [{ ...base, trial: { months: 9, startDate: null }, dutyTransfer: null, withEstablishment: false }];
  await click('保存');
  expect(button('保存', modal()).disabled).toBe(true);
  await click('回查原单', modal());
  expect(snapshot()).toMatchObject({
    带编调动: '否',
    设置试岗: '9 个月',
    调薪标志: '否',
    职责转交: '无',
    变更合同: '有',
  });
  expect(draft()).toEqual(['5', '']);
  expect(shown('调薪标志')).toBe('是');
  expect(button('保存', modal()).disabled).toBe(true);
  clean();
  await click('查询结果', modal());
  expect(draft()).toEqual(['5', '']);
  status = 409;
  const again = rows;
  await click('保存');
  const sent = { dutyTransfer: duty, onTrial: mine, adjustSalary: true, contract };
  expect(writes).toEqual([patch({ linkage: sent }), patch({ linkage: sent })]);
  expect(rows).toBe(again);
  expect(difference('设置试岗')).toEqual(['--', '9 个月', '5 个月']);
  expect(difference('职责转交')).toEqual(['有', '无', keepEmpty]);
  await click(confirm, modal());
  status = 200;
  await click('保存');
  expect(writes[2]).toEqual(patch({ linkage: { onTrial: mine, adjustSalary: true, contract } }, 2));
});
it('L9 手工行回查缺调薪的键，回查区写无权，草稿不丢也不被新值覆盖', async () => {
  const { adjustSalary: _salary, ...latest } = base;
  await edit(base);
  await type('Months', '5');
  status = 0;
  next = [latest];
  await click('保存');
  await click('回查原单', modal());
  expect(snapshot().调薪标志).toBe(unseen);
  expect(draft()).toEqual(['5', '']);
  expect(shown('调薪标志')).toBe('否');
  expect(writes).toHaveLength(1);
});
it('L9 生成行回查列出补齐项新值，未执行后先重读再放开，仍只发经理', async () => {
  await editGenerated();
  await pick('直属经理', '合成员工甲');
  status = 0;
  await click('保存');
  rows = [{ ...generated, trial: null, adjustSalary: false }];
  await click('回查原单', modal());
  expect(snapshot()).toMatchObject({ 设置试岗: '--', 调薪标志: '否', 带编调动: '是' });
  const before = reads.filter((url) => url === list).length;
  await click('查询结果', modal());
  expect(reads.filter((url) => url === list)).toHaveLength(before + 1);
  expect(button('保存', modal()).disabled).toBe(false);
  status = 200;
  await click('保存');
  expect(writes[1]).toEqual([endpoint + '/generated', 'PATCH', '1', { directManagerId: a }]);
  clean();
});
