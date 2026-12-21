// @vitest-environment happy-dom
import { App as AntApp } from 'antd';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionProvider } from '../foundation/Session.js';
import { AdjustmentPage } from './AdjustmentPage.js';
import { collection, path } from './model.js';

// FE-R2e2-2a：编辑器变更 / 停用既有组织（路由 4）与改已有明细（路由 5）。
const deny = vi.hoisted(() => new Set<string>());
const readonly = vi.hoisted(() => new Set<string>()); // 只有查看权的字段
vi.mock('../foundation/Permissions.js', async (original) => ({
  ...(await original<object>()),
  usePermissions: (object: string) => ({
    snapshot: {
      objects: { [object]: { dataOperations: { create: !deny.has('create'), update: !deny.has(object + ':update') } } },
    },
    can: (code: string) => !deny.has(code),
    field: (code: string) => ({ visible: !deny.has(code), editable: !deny.has(code) && !readonly.has(code) }),
  }),
}));
const session = {
  tenantId: 'tenant',
  identityKey: 'writer',
  userId: 'writer',
  tenantName: '合成租户',
  displayName: '合成申请人',
  timezone: 'Asia/Shanghai',
  source: 'server' as const,
};
const detail = collection + '/oa';
const base = { personInChargeName: null, masked: [], children: [], establishment: null };
type Mark = { mark: string; itemId: string };
let marks: Record<string, Mark>;
const org = (key: string, name: string, children: unknown[] = []) => ({
  ...base,
  key,
  orgId: key,
  name,
  mark: marks[key]?.mark ?? null,
  itemId: marks[key]?.itemId ?? null,
  children,
});
const draft = { ...base, key: 'draft', orgId: null, itemId: 'draft', name: '本单部门', mark: 'added' };
const roots = () => [
  org('org', '现有部门', [org('s1', '下级甲'), org('s2', '下级乙')]),
  org('other', '别的部门', [draft]),
];
// 后端 detail.ts projectItem 的形状（字段按查看权裁剪，这里全可见）。
const item = (fields: Record<string, unknown>) => ({
  id: 'it1',
  seq: 1,
  cascadedFromItemId: null,
  adjustType: 2,
  targetOrgId: 'org',
  name: '改名部门',
  code: null,
  shortName: null,
  displayOrder: null,
  level: null,
  halfLevel: null,
  updateDescendantLevels: null,
  addEmployment: false,
  batchTransfer: null,
  parentOrgId: 'other',
  parentItemId: null,
  parentOrgName: '别的部门',
  transferToOrgId: null,
  transferToItemId: null,
  ...fields,
});
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.replace(/\s/g, '') === label);
async function click(label: string) {
  expect(button(label), label).toBeDefined();
  await act(async () => button(label)!.click());
}
async function change(label: string, value: string) {
  const input = document.querySelector<HTMLInputElement | HTMLSelectElement>(`[aria-label="${label}"]`)!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
}
async function choose(group: string, label: string) {
  const option = [...document.querySelectorAll(`[aria-label="${group}"] label`)].find((l) => l.textContent === label);
  await act(async () => option!.querySelector('input')!.click());
}
let root: ReturnType<typeof createRoot>;
let status: number;
let reads: number;
let writes: unknown[][];
let revision: number;
let pending: boolean;
let items: ReturnType<typeof item>[];
// 服务端落地一条写命令后的预览：变更标 changed，停用连带整支 deactivated（org-items.ts 连带下级）。
function land(body: { adjustType?: number }) {
  if (body.adjustType === 2) marks.org = { mark: 'changed', itemId: 'it1' };
  if (body.adjustType === 3)
    for (const [key, itemId] of [
      ['org', 'it1'],
      ['s1', 'c1'],
      ['s2', 'c2'],
    ] as const)
      marks[key] = { mark: 'deactivated', itemId };
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  deny.clear();
  readonly.clear();
  marks = {};
  status = 201;
  reads = 0;
  writes = [];
  revision = 1;
  pending = false;
  items = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method !== 'GET') {
      const body = JSON.parse(String(init.body)) as { adjustType?: number };
      writes.push([url, init.method, new Headers(init.headers).get('if-match'), body]);
      if (!status) throw new TypeError('offline');
      if (status === 409) revision++;
      if (status !== 201) {
        const code = { 409: 'REVISION_CONFLICT', 403: 'FORBIDDEN', 400: 'VALIDATION_FAILED' }[status];
        return Response.json({ error: { code, message: '服务端拒绝' + status } }, { status });
      }
      land(body);
      const id = url.split('/').at(-1) === 'org-items' ? 'it1' : url.split('/').at(-1);
      return Response.json({ adjustmentId: 'oa', revision: ++revision, items: [{ id, seq: 1 }] }, { status: 201 });
    }
    if (url.includes('/commands/')) {
      if (pending) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      const [target, method, , body] = writes.at(-1)!;
      land(body as { adjustType?: number });
      const type = method === 'PATCH' ? '/:id/org-items/:id' : '/:id/org-items';
      return Response.json({
        commandId: url.split('/').at(-2),
        status: 'succeeded',
        commandType: `${String(method)} ${collection}${type}`,
        businessId: null,
        revision: ++revision,
        httpStatus: String(target).endsWith('org-items') ? 201 : 200,
      });
    }
    if (url === detail)
      return Response.json({
        id: 'oa',
        revision,
        effectiveDate: '2026-12-21',
        createdBy: 'writer',
        approvalStatus: 0,
        approvalInstanceId: null,
        contentView: { mode: 'live' },
        sections: {},
      });
    if (url === detail + '/items/org') return Response.json({ adjustmentId: 'oa', section: 'org', items });
    if (url === detail + '/preview') {
      reads++;
      return Response.json({ adjustmentId: 'oa', effectiveDate: '2026-12-21', roots: roots() });
    }
    return Response.json({ total: 0, items: [] });
  });
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});
async function open(target = '现有部门') {
  const children = h(MemoryRouter, { initialEntries: [path + '?id=oa&action=editor'] }, h(AdjustmentPage));
  await act(async () => root.render(h(AntApp, null, h(SessionProvider, { session, children }))));
  const title = [...document.querySelectorAll('.ant-tree-title')].find((t) => t.textContent?.includes(target));
  await act(async () => (title as HTMLElement).click());
}
const tree = () => document.querySelector('.ant-tree')?.textContent;
const options = (label: string) =>
  [...document.querySelectorAll<HTMLOptionElement>(`[aria-label="${label}"] option`)].map((o) => o.value);
const inputValue = (label: string) => document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)?.value;

for (const [key, ref] of [
  ['other', { orgId: 'other' }],
  ['draft', { itemId: 'draft' }],
] as const) {
  it(`变更组织：上级引用 ${key} 发 editor.change，成功后树标变更`, async () => {
    await open();
    await click('变更组织');
    expect(options('上级组织')).toEqual(['', 'other', 'draft']);
    await change('组织名称', '改名部门');
    await change('上级组织', key);
    await change('排序', '3');
    await choose('半级组织', '低半级显示');
    await choose('是否新增任职', '否');
    await click('保存');
    expect(writes).toEqual([
      [
        detail + '/org-items',
        'POST',
        '1',
        {
          entry: 'editor.change',
          adjustType: 2,
          targetOrgId: 'org',
          name: '改名部门',
          parent: ref,
          displayOrder: 3,
          halfLevel: 2,
          addEmployment: false,
        },
      ],
    ]);
    expect(reads).toBe(2);
    expect(tree()).toContain('现有部门变更');
  });

  it(`停用组织：转移至 ${key} 发 editor.stop，成功后整支标停用`, async () => {
    await open();
    await click('停用组织');
    expect(options('转移至')).toEqual(['', 'other', 'draft']);
    expect(document.querySelector('[aria-label="组织名称"]')).toBeNull();
    await change('转移至', key);
    await choose('是否分批转移', '是');
    await click('保存');
    expect(writes).toEqual([
      [
        detail + '/org-items',
        'POST',
        '1',
        { entry: 'editor.stop', adjustType: 3, targetOrgId: 'org', transferTo: ref, batchTransfer: true },
      ],
    ]);
    expect(tree()).toContain('现有部门停用');
    expect(tree()).toContain('下级甲停用');
    expect(tree()).toContain('下级乙停用');
    expect(button('停用组织')?.disabled).toBe(true);
  });
}

it('改名或改上级未选是否新增任职，前端拦截不发请求（OA-R3）', async () => {
  await open();
  await click('变更组织');
  await change('上级组织', 'other');
  await click('保存');
  await act(() => new Promise((resolve) => setTimeout(resolve, 50))); // antd 校验异步出错误提示
  expect(document.body.textContent).toContain('改名或调整上级时，须选择是否新增任职');
  expect(writes).toEqual([]);
  await choose('是否新增任职', '是');
  await click('保存');
  expect(writes[0]?.[3]).toMatchObject({ parent: { orgId: 'other' }, addEmployment: true });
});

it('已有明细走 PATCH，只发改动字段；清空上级发 null', async () => {
  marks.org = { mark: 'changed', itemId: 'it1' };
  items = [item({})];
  await open();
  expect(button('变更组织')?.disabled).toBe(true);
  await click('编辑明细');
  expect(inputValue('组织名称')).toBe('改名部门');
  await change('简称', '简');
  await change('上级组织', '');
  await click('保存');
  expect(writes).toEqual([[detail + '/org-items/it1', 'PATCH', '1', { shortName: '简', parent: null }]]);
  expect(reads).toBe(2);
  expect(document.querySelector('.ant-modal')).toBeNull();
});

it('明细读取迟到时丢弃过期响应：改选 B 后弹窗与 PATCH 目标都是 B，不写到 A', async () => {
  marks.org = { mark: 'changed', itemId: 'it1' };
  marks.s1 = { mark: 'changed', itemId: 'it2' };
  items = [item({}), item({ id: 'it2', targetOrgId: 's1', name: '改名下级' })];
  const inner = fetch;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === detail + '/items/org' && !held) {
      held = true; // 只挂起选中 A 时的第一次明细读取
      await gate;
    }
    return inner(url, init);
  });
  await open();
  await click('编辑明细');
  const b = [...document.querySelectorAll('.ant-tree-title')].find((t) => t.textContent?.includes('下级甲'));
  await act(async () => (b as HTMLElement).click());
  expect(document.querySelector('.ant-modal')).toBeNull(); // A 的明细读取仍挂起
  await act(async () => release());
  expect(document.querySelector('.ant-modal')).toBeNull();
  await click('编辑明细');
  expect(document.querySelector('.ant-modal')?.textContent).toContain('下级甲');
  expect(inputValue('组织名称')).toBe('改名下级');
  await change('简称', '简');
  await click('保存');
  expect(writes).toEqual([[detail + '/org-items/it2', 'PATCH', '1', { shortName: '简' }]]);
});

it('明细读取迟到失败时不提示：B 的弹窗不出现 A 的错误，PATCH 目标仍是 B', async () => {
  marks.org = { mark: 'changed', itemId: 'it1' };
  marks.s1 = { mark: 'changed', itemId: 'it2' };
  items = [item({}), item({ id: 'it2', targetOrgId: 's1', name: '改名下级' })];
  const inner = fetch;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === detail + '/items/org' && !held) {
      held = true; // 挂起选中 A 时的明细读取，迟到返回的列表已不含 A
      await gate;
      return Response.json({ adjustmentId: 'oa', section: 'org', items: items.filter((i) => i.id !== 'it1') });
    }
    return inner(url, init);
  });
  await open();
  await click('编辑明细');
  const b = [...document.querySelectorAll('.ant-tree-title')].find((t) => t.textContent?.includes('下级甲'));
  await act(async () => (b as HTMLElement).click());
  await click('编辑明细');
  expect(document.querySelector('.ant-modal')?.textContent).toContain('下级甲');
  await act(async () => release());
  expect(document.body.textContent).not.toContain('该明细已不存在或无权查看');
  expect(document.querySelector('.ant-modal')?.textContent).toContain('下级甲');
  expect(inputValue('组织名称')).toBe('改名下级');
  await change('简称', '简');
  await click('保存');
  expect(writes).toEqual([[detail + '/org-items/it2', 'PATCH', '1', { shortName: '简' }]]);
});

it('停用明细只开放转移字段，PATCH 只发是否分批转移', async () => {
  land({ adjustType: 3 });
  items = [item({ adjustType: 3, name: null, parentOrgId: null, addEmployment: null, transferToOrgId: 'other' })];
  await open();
  await click('编辑明细');
  expect(document.querySelector('[aria-label="组织名称"]')).toBeNull();
  expect(document.querySelector<HTMLSelectElement>('[aria-label="转移至"]')?.value).toBe('other');
  await choose('是否分批转移', '否');
  await click('保存');
  expect(writes).toEqual([[detail + '/org-items/it1', 'PATCH', '1', { batchTransfer: false }]]);
});

it.each([
  ['ChangeOrgBtn', ['停用组织']],
  ['StopOrgBtn', ['变更组织']],
  ['orgItems.targetOrgId', []],
  ['orgItems.adjustType', []],
])('缺 %s 时变更 / 停用按钮不显示', async (code, shown) => {
  deny.add(code);
  await open();
  expect(['变更组织', '停用组织'].filter((label) => button(label))).toEqual(shown);
});
it.each([
  ['EditOrgApprovalDetail', ['变更组织', '停用组织']],
  ['TenantBase.Organization:update', []],
])('缺 %s 时不显示编辑明细', async (code, shown) => {
  marks.org = { mark: 'changed', itemId: 'it1' };
  deny.add(code);
  await open();
  expect(['变更组织', '停用组织', '编辑明细'].filter((label) => button(label))).toEqual(shown);
});
it('缺字段编辑权时字段不出现在表单里，也不提交', async () => {
  deny.add('orgItems.displayOrder').add('shortName');
  await open();
  await click('变更组织');
  expect(document.querySelector('[aria-label="排序"],[aria-label="简称"]')).toBeNull();
  await change('组织名称', '改名部门');
  await choose('是否新增任职', '否');
  await click('保存');
  expect(writes[0]?.[3]).toEqual({
    entry: 'editor.change',
    adjustType: 2,
    targetOrgId: 'org',
    name: '改名部门',
    addEmployment: false,
  });
});

it.each([400, 403, 409])('%i 原样提示并保留输入，409 先重读预览再按新版本提交', async (code) => {
  status = code;
  await open();
  await click('停用组织');
  await change('转移至', 'other');
  await click('保存');
  expect(document.body.textContent).toContain('服务端拒绝' + code);
  expect(document.querySelector<HTMLSelectElement>('[aria-label="转移至"]')?.value).toBe('other');
  expect(reads).toBe(code === 409 ? 2 : 1);
  if (code === 409) await click('已核对差异，继续编辑');
  status = 201;
  await click('保存');
  expect(writes[1]).toMatchObject({ 2: code === 409 ? '2' : '1', 3: { transferTo: { orgId: 'other' } } });
  expect(tree()).toContain('下级乙停用');
});

it('PATCH 409 重读该明细，核对区显示别人改过的字段，确认后按新版本提交', async () => {
  marks.org = { mark: 'changed', itemId: 'it1' };
  items = [item({})];
  await open();
  await click('编辑明细');
  await change('简称', '简');
  items = [item({ name: '别人改的名' })];
  status = 409;
  await click('保存');
  const modal = button('保存')!.closest('[role="dialog"]')!;
  const cells = [...modal.querySelectorAll('tbody tr.ant-table-row td')].map((cell) => cell.textContent);
  expect(cells.slice(0, 3)).toEqual([
    '组织名称',
    expect.stringContaining('改名部门'),
    expect.stringContaining('别人改的名'),
  ]);
  expect(button('保存')?.disabled).toBe(true);
  await click('已核对差异，继续编辑');
  expect(inputValue('组织名称')).toBe('别人改的名');
  expect(inputValue('简称')).toBe('简');
  status = 201;
  await click('保存');
  expect(writes[1]).toEqual([detail + '/org-items/it1', 'PATCH', '2', { shortName: '简' }]);
});

it('PATCH 时明细已被删除，重读提示明细不存在', async () => {
  marks.org = { mark: 'changed', itemId: 'it1' };
  await open();
  await click('编辑明细');
  expect(document.body.textContent).toContain('该明细已不存在或无权查看');
  expect(document.querySelector('.ant-modal')).toBeNull();
});

it.each([
  ['变更组织', 'POST'],
  ['编辑明细', 'PATCH'],
])('%s 断网结果未知时全部入口锁定，回查确认后解锁并刷新', async (label, method) => {
  if (method === 'PATCH') marks.org = { mark: 'changed', itemId: 'it1' };
  items = [item({})];
  status = 0;
  await open();
  await click(label);
  await change('组织名称', '新名');
  if (method === 'POST') await choose('是否新增任职', '否');
  await click('保存');
  expect(button('保存')?.disabled).toBe(true);
  await click('取消');
  for (const entry of ['新建组织', label]) expect(button(entry)?.disabled).toBe(true);
  pending = true;
  await click('查询结果');
  expect(button(label)?.disabled).toBe(true);
  pending = false;
  await click('查询结果');
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ 1: method });
  expect(button('新建组织')?.disabled).toBe(false);
  expect(tree()).toContain('现有部门变更');
});

// FE-R2e2-2a2 P2②：服务端只在改名或改行政上级时接受是否新增任职（employment-linkage.ts）。
it('撤回改名后是否新增任职不可选，PATCH 发 addEmployment: null 清空原选择', async () => {
  marks.org = { mark: 'changed', itemId: 'it1' };
  items = [item({ shortName: '旧简', parentOrgId: null })];
  await open();
  await click('编辑明细');
  await change('组织名称', '');
  expect(document.querySelector<HTMLInputElement>('[aria-label="是否新增任职"] input')?.disabled).toBe(true);
  await click('保存');
  expect(writes).toEqual([[detail + '/org-items/it1', 'PATCH', '1', { name: null, addEmployment: null }]]);
});

it('仍改名时是否新增任职仍必填，选择后 PATCH 带上选择', async () => {
  marks.org = { mark: 'changed', itemId: 'it1' };
  items = [item({ parentOrgId: null, addEmployment: null })];
  await open();
  await click('编辑明细');
  await change('组织名称', '新名');
  await click('保存');
  await act(() => new Promise((resolve) => setTimeout(resolve, 50))); // antd 校验异步出错误提示
  expect(document.body.textContent).toContain('改名或调整上级时，须选择是否新增任职');
  expect(writes).toEqual([]);
  await choose('是否新增任职', '是');
  await click('保存');
  expect(writes).toEqual([[detail + '/org-items/it1', 'PATCH', '1', { name: '新名', addEmployment: true }]]);
});

// FE-R2e2-2a2 P2③：409 重读后原选上级已不在候选，不得静默丢弃后保存其余字段。
it.each([
  ['变更组织', 'POST'],
  ['编辑明细', 'PATCH'],
])('%s：409 重读后所选上级失效，不提交并提示，重新选择后按新版本提交', async (label, method) => {
  if (method === 'PATCH') marks.org = { mark: 'changed', itemId: 'it1' };
  items = [item({ parentOrgId: null })];
  const inner = fetch;
  let hide = false; // 另一标签页停用了本单新增的“本单部门”，重读后的预览不再含它
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url !== detail + '/preview' || !hide) return inner(url, init);
    reads++;
    const [first, other] = roots();
    return Response.json({ adjustmentId: 'oa', roots: [first, { ...other, children: [] }] });
  });
  await open();
  await click(label);
  await change('简称', '简');
  await change('上级组织', 'draft');
  if (method === 'POST') await choose('是否新增任职', '否'); // 改上级后才可选（P2②）
  status = 409;
  hide = true;
  await click('保存');
  await click('已核对差异，继续编辑');
  status = 201;
  await click('保存');
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(writes).toHaveLength(1);
  expect(document.body.textContent).toContain('原选择已失效，请重新选择或清空');
  await change('上级组织', 'other');
  await click('保存');
  expect(writes).toHaveLength(2);
  expect(writes[1]).toMatchObject({ 1: method, 2: '2', 3: { shortName: '简', parent: { orgId: 'other' } } });
});

// FE-R2e2-2a2〔顺手改〕：路由 5 回执 items[0] 是被编辑行，错行回执按结果未知处理，不落定、不重发。
it('PATCH 回执明细 ID 不是目标行时不落定成功、不重发', async () => {
  marks.org = { mark: 'changed', itemId: 'it1' };
  items = [item({})];
  const inner = fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method !== 'PATCH') return inner(url, init);
    writes.push([url, init.method, new Headers(init.headers).get('if-match'), JSON.parse(String(init.body))]);
    return Response.json({ adjustmentId: 'oa', revision: ++revision, items: [{ id: 'it9', seq: 2 }] });
  });
  await open();
  await click('编辑明细');
  await change('简称', '简');
  await click('保存');
  expect(document.querySelector('.ant-modal')).not.toBeNull();
  expect(button('保存')?.disabled).toBe(true);
  expect(writes).toEqual([[detail + '/org-items/it1', 'PATCH', '1', { shortName: '简' }]]);
  await click('查询结果'); // 按原命令回查确认后解锁，期间不重发
  expect(writes).toHaveLength(1);
  expect(button('新建组织')?.disabled).toBe(false);
});

it('明细原上级已不在候选但本次未改动时不拦，只发改动字段', async () => {
  marks.org = { mark: 'changed', itemId: 'it1' };
  items = [item({ parentOrgId: 'gone' })];
  await open();
  await click('编辑明细');
  expect(options('上级组织')).toEqual(['', 'gone', 'other', 'draft']);
  await change('简称', '简');
  await click('保存');
  expect(writes).toEqual([[detail + '/org-items/it1', 'PATCH', '1', { shortName: '简' }]]);
});

// FE-R2e2-2a2 r2 P2①：每次 409 确认后以重读值为“未改原值”，PATCH 差异与失效校验同一基准。
const stopItem = { adjustType: 3, name: null, parentOrgId: null, addEmployment: null };
it.each([
  ['上级组织', 'parent', { parentItemId: 'draft' }, { parentOrgId: 'other' }],
  ['转移至', 'transferTo', { ...stopItem, transferToItemId: 'draft' }, { ...stopItem, transferToOrgId: 'other' }],
] as const)('%s：两次 409 后重选的失效目标仍被拦截，清空后按新版本提交', async (label, ref, b, c) => {
  if (ref === 'transferTo') land({ adjustType: 3 });
  else marks.org = { mark: 'changed', itemId: 'it1' };
  items = [item({ parentOrgId: null, ...b })];
  const inner = fetch;
  let hide = false; // 第二次冲突前另一标签页停用了“本单部门”
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url !== detail + '/preview' || !hide) return inner(url, init);
    const [first, other] = roots();
    return Response.json({ adjustmentId: 'oa', roots: [first, { ...other, children: [] }] });
  });
  const edit = () => (ref === 'parent' ? change('简称', '简') : choose('是否分批转移', '否'));
  await open();
  await click('编辑明细');
  await edit();
  items = [item({ parentOrgId: null, ...c })]; // 别人把目标改成“别的部门”
  status = 409;
  await click('保存');
  await click('已核对差异，继续编辑');
  expect(document.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`)?.value).toBe('other');
  await change(label, 'draft');
  hide = true;
  await click('保存');
  await click('已核对差异，继续编辑');
  status = 201;
  await click('保存');
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(writes).toHaveLength(2);
  expect(document.body.textContent).toContain('原选择已失效，请重新选择或清空');
  await change(label, '');
  await click('保存');
  const other = ref === 'parent' ? { shortName: '简' } : { batchTransfer: false };
  expect(writes[2]).toEqual([detail + '/org-items/it1', 'PATCH', '3', { ...other, [ref]: null }]);
});

// FE-R2e2-2a2 r2 P2②：409 重读后只读名称变成改名，再保存不得误清是否新增任职。
it('名称只读：409 重读出别人的改名后，只改简称不发 addEmployment', async () => {
  marks.org = { mark: 'changed', itemId: 'it1' };
  readonly.add('name');
  items = [item({ name: null, shortName: '旧简', parentOrgId: null, addEmployment: null })];
  await open();
  await click('编辑明细');
  await change('简称', '简');
  items = [item({ name: '别人改的名', shortName: '旧简', parentOrgId: null, addEmployment: false })];
  status = 409;
  await click('保存');
  await click('已核对差异，继续编辑');
  expect(document.querySelector('.ant-modal')?.textContent).toContain('别人改的名'); // 只读名称按重读值显示
  status = 201;
  await click('保存');
  expect(writes[1]).toEqual([detail + '/org-items/it1', 'PATCH', '2', { shortName: '简' }]);
});

// FE-R2e2-2a2 r2 P2③：结果未知只读锁定，上级 / 转移目标下拉同样禁用。
it.each([
  ['上级组织', 2],
  ['转移至', 3],
] as const)('错行回执结果未知时%s下拉禁用', async (label, kind) => {
  if (kind === 3) land({ adjustType: 3 });
  else marks.org = { mark: 'changed', itemId: 'it1' };
  items = [item(kind === 3 ? { ...stopItem, transferToOrgId: 'other' } : {})];
  const inner = fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method !== 'PATCH') return inner(url, init);
    writes.push([url, init.method, new Headers(init.headers).get('if-match'), JSON.parse(String(init.body))]);
    return Response.json({ adjustmentId: 'oa', revision: ++revision, items: [{ id: 'it9', seq: 2 }] });
  });
  await open();
  await click('编辑明细');
  await change(label, 'draft');
  await click('保存');
  expect(button('保存')?.disabled).toBe(true);
  const locked = document.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`)?.disabled;
  await click('查询结果'); // 先回查解锁再断言，未知结果的锁不漏到下一个用例
  expect(writes).toHaveLength(1);
  expect(locked).toBe(true);
});
