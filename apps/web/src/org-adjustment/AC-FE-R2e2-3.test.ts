// @vitest-environment happy-dom
import { ORG_ADJUSTMENT_DETAIL_OBJECT_CODE as DETAIL, ORG_ADJUSTMENT_OBJECT_CODE as MAIN } from '@italent/domain';
import { App as AntApp } from 'antd';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionProvider } from '../foundation/Session.js';
import { orgObject } from '../org/page-model.js';
import { AdjustmentPage } from './AdjustmentPage.js';
import { collection, path } from './model.js';

const denied = vi.hoisted(() => new Set<string>());
vi.mock('../foundation/Permissions.js', async (original) => ({
  ...(await original<object>()),
  usePermissions: (object: string) => ({
    snapshot: {
      objects: {
        [object]: {
          dataOperations: { create: !denied.has(object + '.create'), update: !denied.has(object + '.update') },
        },
      },
    },
    can: (code: string, level = 'detail') => !denied.has([object, level, code].join('/')),
    field: (name: string) => ({ visible: true, editable: !denied.has(object + '/' + name) }),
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
const detail = collection + '/list';
const list = '明细调整（组织）';
const actions = ['新建组织', '变更组织', '停用组织'];
const button = (label: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll('button')].find((b) => b.textContent?.replace(/\s/g, '') === label);
const row = (id: string) => document.querySelector<HTMLTableRowElement>(`tr[data-row-key="${id}"]`)!;
async function click(label: string, scope?: ParentNode) {
  const target = button(label, scope);
  expect(target, label).toBeDefined();
  expect(target!.disabled, label).toBe(false);
  await act(async () => target!.click());
}
const control = (label: string) => document.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`)!;
const options = (label: string) => [...control(label).options].map((o) => o.value);
async function change(label: string, value: string) {
  const input = control(label);
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
}
async function employment() {
  await act(async () => control('是否新增任职').querySelectorAll('input')[1]!.click());
}
const node = (key: string, name: string, children: unknown[] = []) => ({
  key,
  name,
  orgId: key,
  itemId: null,
  mark: null,
  masked: [],
  personInChargeName: null,
  establishment: null,
  children,
});
const items = [
  { id: 'draft', adjustType: 1, adjustTypeLabel: '新建', name: '本单部门', code: 'D' },
  { id: 'changed', adjustType: 2, adjustTypeLabel: '变更', targetOrgId: 'old', name: '改后名称', addEmployment: false },
  { id: 'stop', adjustType: 3, adjustTypeLabel: '停用', targetOrgName: '停用部门', batchTransfer: false },
  { id: 'child', adjustType: 3, adjustTypeLabel: '停用', cascadedFromItemId: 'stop', targetOrgName: '连带部门' },
  { id: 'masked' },
];
let root: ReturnType<typeof createRoot>;
let staged: boolean;
let revision: number;
let status: number;
let writes: unknown[][];
let reads: string[];
let command: string | null;
let beforeWrite: (() => Promise<void>) | undefined;
let beforeHead: (() => Promise<void>) | undefined;
let cascaded: boolean;
let holdList: (() => Promise<void>) | undefined;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.body.appendChild(document.createElement('div')));
  denied.clear();
  staged = false;
  revision = 1;
  status = 200;
  writes = [];
  reads = [];
  beforeWrite = beforeHead = undefined;
  cascaded = false;
  holdList = undefined;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method !== 'GET') {
      const headers = new Headers(init.headers);
      command = headers.get('idempotency-key');
      writes.push([url, init.method, headers.get('if-match'), JSON.parse(String(init.body))]);
      await beforeWrite?.();
      if (cascaded) {
        const error = {
          code: 'CONFLICT',
          message: '连带停用的明细随发起行，不能单独修改或删除',
          details: { reason: 'ORG_ADJUSTMENT_ITEM_CASCADED' },
        };
        return Response.json({ error }, { status: 409 });
      }
      if (!status) throw new TypeError('offline');
      if (status === 409) revision++;
      if (status >= 400) {
        const code = { 409: 'REVISION_CONFLICT', 403: 'FORBIDDEN', 400: 'VALIDATION_FAILED' }[status];
        return Response.json({ error: { code, message: '明细拒绝' + status } }, { status });
      }
      const id = url.endsWith('/rebase') ? url.split('/').at(-2) : url.split('/').at(-1);
      return Response.json({ adjustmentId: 'list', revision: ++revision, items: [{ id, seq: 1 }] });
    }
    reads.push(url);
    if (url.includes('/commands/'))
      return Response.json({
        commandId: url.split('/').at(-2),
        commandType: 'POST ' + collection + '/:id/items/org/:id/rebase',
        status: 'succeeded',
        revision: ++revision,
        businessId: null,
        httpStatus: 200,
      });
    if (url === detail) await beforeHead?.();
    if (url === detail)
      return Response.json({
        id: 'list',
        revision,
        createdBy: 'writer',
        approvalStatus: 0,
        approvalInstanceId: null,
        contentView: { mode: 'live' },
        sections: { org: { count: items.length, hiddenRowCount: 0 } },
      });
    if (url === detail + '/items/org') {
      await holdList?.();
      return Response.json({
        adjustmentId: 'list',
        section: 'org',
        items: items.map((item, seq) => ({
          ...item,
          seq: seq + 1,
          ...(staged && item.id === 'changed' && { isStaged: true }),
          ...(item.id === 'draft' && { code: 'D' + revision }),
        })),
      });
    }
    if (url === detail + '/preview')
      return Response.json({
        adjustmentId: 'list',
        roots: [
          node('a', '组织甲' + revision, [node('sub', '甲下级')]),
          node('b', '组织乙', [{ ...node('draft', '本单部门'), orgId: null, itemId: 'draft', mark: 'added' }]),
          staged ? node('old', '旧名') : { ...node('old', '预览改名'), itemId: 'changed', mark: 'changed' },
          {
            ...node('s', '停用部门', [{ ...node('c', '连带部门'), itemId: 'child', mark: 'deactivated' }]),
            itemId: 'stop',
            mark: 'deactivated',
          },
        ],
      });
    return Response.json({ total: 0, items: [] });
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});
async function open() {
  const children = h(MemoryRouter, { initialEntries: [path + '?id=list&action=editor'] }, h(AdjustmentPage));
  await act(async () => root.render(h(AntApp, null, h(SessionProvider, { session, children }))));
  expect(document.querySelector('.ant-tree')).toBeTruthy();
  expect(reads).not.toContain(detail + '/items/org');
  await click(list);
}
it('同一张表显示三类明细，裁剪列不从预览补值', async () => {
  await open();
  const table = row('draft').closest('table')!;
  expect([...table.querySelectorAll('thead th')].map((cell) => cell.textContent)).toEqual([
    '调整类型',
    '组织名称',
    '编码',
    '简称',
    '组织',
    '原上级',
    '新上级',
    '是否分批转移',
    '转移至',
    '负责人',
    'HRBP',
    '暂存状态',
    '执行结果',
    '原因',
    '人员联动失败',
    '操作',
  ]);
  expect([...table.querySelectorAll('tbody tr[data-row-key]')].map((tr) => tr.firstChild?.textContent)).toEqual([
    '新建',
    '变更',
    '停用',
    '停用',
    '--',
  ]);
  expect(row('changed').cells[4]?.textContent).toBe('--');
  expect(row('stop').cells[7]?.textContent).toBe('否');
  expect(button('导出')).toBeUndefined();
});

for (const [key, ref] of [
  ['b', { orgId: 'b' }],
  ['draft', { itemId: 'draft' }],
] as const) {
  it.each([
    ['新建组织', { entry: 'detail.create', adjustType: 1, parent: ref, name: '新部门' }],
    ['变更组织', { entry: 'detail.change', adjustType: 2, targetOrgId: 'a', parent: ref, addEmployment: false }],
    ['停用组织', { entry: 'detail.stop', adjustType: 3, targetOrgId: 'a', transferTo: ref }],
  ] as const)(`%s 引用 ${key}，成功重读列表与预览`, async (action, body) => {
    await open();
    await click(action);
    if (action === '新建组织') await change('组织名称', '新部门');
    else {
      expect(options('目标组织')).toEqual(['', 'a', 'sub', 'b']);
      await change('目标组织', 'a');
    }
    const label = action === '停用组织' ? '转移至' : '上级组织';
    if (action !== '新建组织') expect(options(label)).toEqual(['', 'b', 'draft', 'old']);
    await change(label, key);
    if (action === '变更组织') {
      await click('保存');
      expect(writes).toEqual([]);
      await employment();
    }
    await click('保存');
    expect(writes).toEqual([[detail + '/org-items', 'POST', '1', body]]);
    expect(row('draft').textContent).toContain('D2');
    expect(reads.filter((url) => url.endsWith('/preview'))).toHaveLength(2);
    await click('预览');
    expect(document.querySelector('.ant-tree')?.textContent).toContain('组织甲2');
  });
}
it.each([
  ['变更组织', '上级组织'],
  ['停用组织', '转移至'],
])('%s 改选目标后拦下旧引用造成的环', async (action, label) => {
  await open();
  await click(action);
  await change('目标组织', 'b');
  await change(label, 'sub');
  if (action === '变更组织') await employment();
  await change('目标组织', 'a');
  await click('保存');
  expect(writes).toEqual([]);
  await change(label, 'b');
  await click('保存');
  expect(writes).toEqual([
    [
      detail + '/org-items',
      'POST',
      '1',
      expect.objectContaining({
        targetOrgId: 'a',
        [action === '变更组织' ? 'parent' : 'transferTo']: { orgId: 'b' },
      }),
    ],
  ]);
});
it.each([true, false])('主对象和明细对象按钮独立，明细授权 %s', async (allowList) => {
  const codes = allowList
    ? ['AddOrgBtn', 'ChangeOrgBtn', 'StopOrgBtn']
    : ['OrgAjustDetailCreate', 'OrgAdjustDetailChange', 'orgAdjustDetailStop'];
  for (const code of codes) denied.add((allowList ? MAIN + '/app_page/' : DETAIL + '/list/') + code);
  await open();
  const visible = () => actions.map((action) => !!button(action));
  expect(visible()).toEqual(actions.map(() => allowList));
  await click('预览');
  expect(visible()).toEqual(actions.map(() => !allowList));
});
it.each([
  [orgObject + '.create', [false, true, true]],
  [orgObject + '.update', [true, false, false]],
  [MAIN + '/orgItems.adjustType', [false, false, false]],
  [MAIN + '/orgItems.targetOrgId', [true, false, false]],
  [MAIN + '/orgItems.parentOrgId', [false, true, true]],
] as const)('组织操作与字段编辑权 %s', async (key, allowed) => {
  denied.add(key);
  await open();
  expect(actions.map((action) => !!button(action))).toEqual(allowed);
  if (key.startsWith(orgObject + '.')) {
    expect(!!button('编辑明细', row('draft'))).toBe(allowed[0]);
    expect(!!button('编辑明细', row('changed'))).toBe(allowed[1]);
  } else {
    // 仅禁建行所需字段，已有行的 PATCH 仍可改其他字段。
    expect(button('编辑明细', row('draft'))).toBeDefined();
    expect(button('编辑明细', row('changed'))).toBeDefined();
  }
});
it.each(['EditOrgApprovalDetail', 'DelteOrgApprovalDetail'])('行权限 %s 只控制对应操作', async (code) => {
  denied.add(DETAIL + '/list_row/' + code);
  await open();
  const canEdit = code !== 'EditOrgApprovalDetail';
  expect(['编辑明细', '单行刷新基线', '删除'].map((s) => !!button(s, row('changed')))).toEqual([
    canEdit,
    canEdit,
    !canEdit,
  ]);
});
it('点第二行编辑只 PATCH 本行改动，刷新和确认删除命中各自的行', async () => {
  await open();
  await click('编辑明细', row('changed'));
  expect(control('组织名称').value).toBe('改后名称');
  await change('简称', '合成简称');
  await click('保存');
  await click('单行刷新基线', row('draft'));
  await click('删除', row('stop'));
  expect(writes).toHaveLength(2);
  await click('确认删除');
  expect(writes).toEqual([
    [detail + '/org-items/changed', 'PATCH', '1', { shortName: '合成简称' }],
    [detail + '/items/org/draft/rebase', 'POST', '2', {}],
    [detail + '/org-items/stop', 'DELETE', '3', {}],
  ]);
  expect(row('draft').textContent).toContain('D4');
});
it.each([400, 403])('连带行拒绝 %i 原样提示', async (code) => {
  await open();
  status = code;
  await click('编辑明细', row('child'));
  await change('转移至', 'b');
  await click('保存');
  expect(writes).toEqual([[detail + '/org-items/child', 'PATCH', '1', { transferTo: { orgId: 'b' } }]]);
  expect(document.body.textContent).toContain('明细拒绝' + code);
  await click('取消');
});
it('409 等列表与预览重读完再提示，确认后按新版本提交', async () => {
  await open();
  await click('停用组织');
  await change('目标组织', 'a');
  await change('转移至', 'b');
  status = 409;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  holdList = () => pending;
  await click('保存');
  expect(reads.filter((url) => url.endsWith('/items/org'))).toHaveLength(2);
  expect(reads.filter((url) => url.endsWith('/preview'))).toHaveLength(2);
  expect(document.body.textContent).not.toContain('明细拒绝409');
  await act(async () => release());
  expect(document.body.textContent).toContain('明细拒绝409');
  await click('已核对差异，继续编辑');
  status = 200;
  await click('保存');
  expect(writes[1]).toEqual([
    detail + '/org-items',
    'POST',
    '2',
    {
      entry: 'detail.stop',
      adjustType: 3,
      targetOrgId: 'a',
      transferTo: { orgId: 'b' },
    },
  ]);
});
it('结果未知切到预览再回列表仍锁定，按原命令回查，成功解锁不重发', async () => {
  await open();
  status = 0;
  await click('单行刷新基线', row('changed'));
  expect(button('删除', row('stop'))?.disabled).toBe(true);
  await click('预览');
  expect(button('查询结果')).toBeDefined();
  expect(button('新建组织')?.disabled).toBe(true);
  await click(list);
  expect(button('停用组织')?.disabled).toBe(true);
  await click('查询结果');
  expect(reads.some((url) => url.endsWith('/commands/' + command + '/result'))).toBe(true);
  expect(writes).toHaveLength(1);
  expect(button('变更组织')?.disabled).toBe(false);
  expect(row('draft').textContent).toContain('D2');
});

it('暂存变更不叠加到树，已有明细的目标仍不可再选', async () => {
  staged = true;
  await open();
  await click('变更组织');
  expect(options('目标组织')).toEqual(['', 'a', 'sub', 'b']);
  await click('取消');
  await click('编辑明细', row('changed'));
  await change('简称', '暂存简称');
  await click('保存');
  expect(writes).toEqual([[detail + '/org-items/changed', 'PATCH', '1', { shortName: '暂存简称' }]]);
});

it('列表未读回时，不能在暂存明细缺失的候选中选目标', async () => {
  staged = true;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  holdList = () => pending;
  await open();
  const blocked = ['变更组织', '停用组织'].map((label) => button(label)?.disabled);
  await act(async () => release());
  expect(blocked).toEqual([true, true]);
  await click('停用组织');
  expect(options('目标组织')).toEqual(['', 'a', 'sub', 'b']);
});

it('预览编辑读取迟到，不得遮住从列表带回的未知命令', async () => {
  await open();
  await click('预览');
  const title = [...document.querySelectorAll<HTMLElement>('.ant-tree-title')].find((t) =>
    t.textContent?.includes('预览改名'),
  );
  await act(async () => title!.click());
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  holdList = () => pending;
  await click('编辑明细');
  holdList = undefined;
  await click(list);
  await act(async () => release());
  status = 0;
  await click('单行刷新基线', row('changed'));
  await click('预览');
  const visible = !!button('查询结果');
  await click(list);
  await click('查询结果');
  expect(writes).toHaveLength(1);
  expect(visible).toBe(true);
});

function deferResponse() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  return { wait: () => pending, finish: () => act(async () => release()) };
}
const countReads = (path: string) => reads.filter((url) => url === detail + path).length;

it.each(['列表', '预览'])('返工 1a 从%s发起刷新，切到列表后才发生版本冲突，重读当前列表', async (origin) => {
  await open();
  const gate = deferResponse();
  beforeWrite = gate.wait;
  status = 409;
  if (origin === '预览') {
    await click('预览');
    await click('整单刷新基线');
  } else {
    await click('单行刷新基线', row('draft'));
    await click('预览');
  }
  expect(writes).toHaveLength(1);
  expect(countReads('/items/org')).toBe(1);
  await click(list);
  expect(row('draft').textContent).toContain('D1');
  const before = countReads('/items/org');
  await gate.finish();
  expect(document.body.textContent).toContain('明细拒绝409');
  await click('已核对差异，继续编辑');
  expect(countReads('/items/org')).toBe(before + 1);
  expect(row('draft').textContent).toContain('D2');
  expect(countReads('/preview')).toBe(2);
  await click('预览');
  expect(document.querySelector('.ant-tree')?.textContent).toContain('组织甲2');
  expect(writes).toHaveLength(1);
});

it('返工 1a 冲突落在预览时不读列表，再切回不显示上次的旧值', async () => {
  await open();
  const gate = deferResponse();
  beforeWrite = gate.wait;
  status = 409;
  await click('单行刷新基线', row('draft'));
  await click('预览');
  await gate.finish();
  expect(countReads('/items/org')).toBe(1);
  expect(document.body.textContent).toContain('明细拒绝409');
  await click('已核对差异，继续编辑');
  const pending = deferResponse();
  holdList = pending.wait;
  await click(list);
  const stale = row('draft')?.textContent;
  await pending.finish();
  expect(stale).toBeUndefined();
  expect(row('draft').textContent).toContain('D2');
});

it('返工 1b 先重读申请单，列表与预览更新后才显示冲突提示及核对入口', async () => {
  await open();
  const gate = deferResponse();
  beforeHead = gate.wait;
  status = 409;
  await click('单行刷新基线', row('changed'));
  const during = document.body.textContent;
  const canReload = !!button('重读最新版本');
  expect(countReads('')).toBe(2);
  expect(countReads('/preview')).toBe(1);
  expect(row('draft').textContent).toContain('D1');
  await gate.finish();
  expect(countReads('/preview')).toBe(2);
  expect(row('draft').textContent).toContain('D2');
  expect(document.body.textContent).toContain('明细拒绝409');
  await click('已核对差异，继续编辑');
  expect(during).not.toContain('明细拒绝409');
  expect(during).not.toContain('版本冲突');
  expect(canReload).toBe(false);
});

it.each(['申请单', '列表'])('返工 1b %s重读失败仍可手动重读和核对，不重发写命令', async (source) => {
  await open();
  const fail = async () => {
    throw new TypeError('offline');
  };
  if (source === '申请单') beforeHead = fail;
  else holdList = fail;
  status = 409;
  await click('单行刷新基线', row('draft'));
  expect(document.body.textContent).toContain('读取失败，输入已保留，请重新读取。');
  expect(button('已核对差异，继续编辑')?.disabled).not.toBe(false);
  beforeHead = holdList = undefined;
  await click('重读最新版本');
  expect(document.body.textContent).toContain('明细拒绝409');
  expect(row('draft').textContent).toContain('D2');
  await click('已核对差异，继续编辑');
  expect(writes).toHaveLength(1);
});

it('返工 2 连带行保存收到 409 CONFLICT / ORG_ADJUSTMENT_ITEM_CASCADED，原文可见且非结果未知', async () => {
  await open();
  cascaded = true;
  await click('编辑明细', row('child'));
  await change('转移至', 'b');
  await click('保存');
  expect(writes).toEqual([[detail + '/org-items/child', 'PATCH', '1', { transferTo: { orgId: 'b' } }]]);
  expect(document.body.textContent).toContain('连带停用的明细随发起行，不能单独修改或删除');
  expect(document.body.textContent).not.toContain('结果待确认');
  expect(button('查询结果')).toBeUndefined();
  expect(button('重读最新版本')).toBeUndefined();
  expect(button('保存')?.disabled).toBe(false);
  await click('取消');
});
