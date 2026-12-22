// @vitest-environment happy-dom
import { App as AntApp } from 'antd';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionProvider } from '../foundation/Session.js';
import { AdjustmentPage } from './AdjustmentPage.js';
import { collection, path } from './model.js';

const deny = vi.hoisted(() => new Set<string>());
vi.mock('../foundation/Permissions.js', async (original) => ({
  ...(await original<object>()),
  usePermissions: (object: string) => ({
    snapshot: { objects: { [object]: { dataOperations: { create: true, update: true } } } },
    can: (code: string) => !deny.has(code),
    field: (code: string) => ({ visible: !deny.has(code), editable: !deny.has(code) }),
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
const node = (key: string, name: string, children: unknown[] = []) => ({
  key,
  name,
  orgId: key,
  children,
  masked: [],
  personInChargeName: null,
  establishment: null,
  mark: null,
});
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.replace(/\s/g, '') === label);
async function click(label: string) {
  expect(button(label), label).toBeDefined();
  await act(async () => button(label)!.click());
}
const title = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('.ant-tree-title')].find((el) => el.textContent?.includes(name))!;
async function select(name: string) {
  await act(async () => title(name).click());
}
const dragHandle = (name: string) => title(name).querySelector<HTMLElement>('[draggable="true"]');
async function drag(name: string) {
  const handle = dragHandle('原部门');
  expect(handle).toBeTruthy();
  const target = title(name).firstElementChild!;
  await act(async () => {
    for (const [el, type] of [
      [handle!, 'dragstart'],
      [target, 'dragover'],
      [target, 'drop'],
      [handle!, 'dragend'],
    ] as const)
      el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
  });
}
async function choose() {
  const radio = document.querySelector<HTMLInputElement>('[aria-label="是否新增任职"] input')!;
  await act(async () => radio.click());
}
let root: ReturnType<typeof createRoot>;
let count = 0;
let id: string;
let detail: string;
let reads: number;
let heads: number;
let revision: number;
let requests: unknown[][];
let status: number;
let deleted: boolean;
let changed: boolean;
let check: unknown;
let commandType: string | undefined;
let summaryRevision: number;
let wrongRow: boolean;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  deny.clear();
  id = 'oa' + ++count;
  detail = collection + '/' + id;
  reads = heads = 0;
  requests = [];
  revision = 1;
  // 固定原命令的回执版本，后续查询不能推进原单或摘要版本。
  summaryRevision = 2;
  status = 200;
  deleted = changed = wrongRow = false;
  check = { valid: true, errors: [], warnings: [] };
  commandType = 'POST ' + collection + '/:id/rebase';
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method !== 'GET') {
      requests.push([url, init.method, new Headers(init.headers).get('if-match'), JSON.parse(String(init.body))]);
      if (!status) throw new TypeError('offline');
      if (status === 409 && !url.endsWith('/check')) revision++;
      if (status >= 400) {
        const code = { 409: 'REVISION_CONFLICT', 403: 'FORBIDDEN', 400: 'VALIDATION_FAILED' }[status];
        return Response.json({ error: { code, message: '原样原因' + status } }, { status });
      }
      if (url.endsWith('/check')) return Response.json(check);
      if (init.method === 'DELETE') deleted = true;
      if (url.endsWith('/org-items')) changed = true;
      const items = url === detail + '/rebase' ? [] : [{ id: wrongRow ? 'wrong' : changed ? 'change' : 'lead' }];
      if (deleted) items.unshift({ id: 'cascade' });
      return Response.json({ adjustmentId: id, revision: ++revision, items });
    }
    if (url.includes('/commands/'))
      return Response.json({
        commandId: url.split('/').at(-2),
        commandType,
        status: 'succeeded',
        businessId: null,
        revision: summaryRevision,
        httpStatus: 200,
      });
    if (url === detail) {
      heads++;
      return Response.json({
        id,
        revision,
        effectiveDate: revision === 1 ? '2026-12-21' : '2026-12-22',
        createdBy: 'writer',
        approvalStatus: 0,
        approvalInstanceId: null,
        contentView: { mode: 'live' },
        sections: {},
      });
    }
    if (url === detail + '/preview') {
      reads++;
      const stop = (itemId: string) => (deleted ? {} : { itemId, mark: 'deactivated' });
      const child = { ...node('c', '连带部门'), ...stop('cascade') };
      const roots = [
        { ...node('x', '原部门', [node('sub', '下级部门')]), ...(changed && { mark: 'changed', itemId: 'change' }) },
        node('y', '上级乙'),
        { ...node('draft', '新部门'), orgId: null, itemId: 'draft', mark: 'added' },
        { ...node('s', '待停部门', [child]), ...stop('lead') },
      ];
      return Response.json({ adjustmentId: id, roots });
    }
    return Response.json({ items: [], total: 0 });
  });
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});
async function open() {
  const children = h(MemoryRouter, { initialEntries: [path + '?id=' + id + '&action=editor'] }, h(AdjustmentPage));
  await act(async () => root.render(h(AntApp, null, h(SessionProvider, { session, children }))));
}

it.each([
  ['上级乙', { orgId: 'y' }],
  ['新部门', { itemId: 'draft' }],
] as const)('AC-OA-47 拖到%s：只选任职，既有变更行仍发拖拽入口', async (name, parent) => {
  changed = name === '新部门';
  deny.add('ChangeOrgBtn');
  await open();
  await drag(name);
  expect(document.querySelector('[aria-label="组织名称"]')).toBeNull();
  await click('保存');
  expect(requests).toEqual([]);
  await choose();
  await click('保存');
  expect(requests).toEqual([
    [
      detail + '/org-items',
      'POST',
      '1',
      {
        entry: 'editor.drag',
        adjustType: 2,
        targetOrgId: 'x',
        parent,
        addEmployment: true,
      },
    ],
  ]);
  expect(title('原部门').textContent).toContain('变更');
  expect(reads).toBe(2);
});
it.each(['原部门', '下级部门'])('拖到%s被拒，不打开弹窗', async (name) => {
  await open();
  await drag(name);
  expect(document.body.textContent).toContain('不能拖到自身或下级');
  expect(button('保存')).toBeUndefined();
  expect(requests).toEqual([]);
});
it('删除确认后只发一条 DELETE，回执含连带行，重读后整支恢复', async () => {
  await open();
  await select('待停部门');
  await click('删除');
  expect(requests).toEqual([]);
  await click('确认删除');
  expect(requests).toEqual([[detail + '/org-items/lead', 'DELETE', '1', {}]]);
  expect([reads, heads]).toEqual([2, 2]);
  expect(title('连带部门').textContent).not.toContain('停用');
  expect(title('待停部门').textContent).not.toContain('停用');
});
it.each([
  ['单行刷新基线', '/items/org/lead/rebase'],
  ['整单刷新基线', '/rebase'],
])('%s 允许整单无组织回执行，刷新单据与预览', async (label, suffix) => {
  await open();
  await select('待停部门');
  await click(label!);
  expect(requests).toEqual([[detail + suffix, 'POST', '1', {}]]);
  expect([reads, heads]).toEqual([2, 2]);
});
it.each(['errors', 'items'])('整单校验 %s 显示分区、行号、原因、文案、截断；再查通过', async (key) => {
  await open();
  check = {
    valid: false,
    [key]: [{ section: 'org', itemId: 'lead', reason: 'ORG_SUBTREE_NOT_EMPTY', message: '整支仍有人' }],
    truncated: true,
  };
  await click('整单校验');
  expect(requests).toEqual([[detail + '/check', 'POST', null, {}]]);
  for (const value of ['org', 'lead', 'ORG_SUBTREE_NOT_EMPTY', '整支仍有人', '仅显示前 200 条'])
    expect(document.body.textContent).toContain(value);
  check = { valid: true, [key]: [] };
  await click('整单校验');
  expect(document.body.textContent).toContain('校验通过');
  expect(document.body.textContent).not.toContain('整支仍有人');
  expect([reads, heads]).toEqual([1, 1]);
});
it.each(['DragToGenerateOrgApprovalDetails', 'orgItems.parentOrgId', 'orgItems.addEmployment', 'parents'])(
  '缺 %s 不可拖',
  async (code) => {
    deny.add(code);
    await open();
    expect(dragHandle('原部门')).toBeNull();
  },
);
it.each([
  ['DelteOrgApprovalDetail', '删除'],
  ['EditOrgApprovalDetail', '单行刷新基线'],
] as const)('缺 %s 单独隐藏对应按钮', async (code, label) => {
  deny.add(code);
  await open();
  await select('新部门');
  expect(button(label)).toBeUndefined();
  expect(button(label === '删除' ? '单行刷新基线' : '删除')).toBeDefined();
});
it('缺 EditAdjustOrgDetailBtn 不显示整单动作', async () => {
  deny.add('EditAdjustOrgDetailBtn');
  await open();
  expect(button('整单校验')).toBeUndefined();
  expect(button('整单刷新基线')).toBeUndefined();
});
it.each([400, 403])('连带行单删被拒 %i 原样提示并解锁', async (code) => {
  status = code;
  await open();
  await select('连带部门');
  await click('删除');
  await click('确认删除');
  expect(document.body.textContent).toContain('原样原因' + code);
  expect(button('删除')?.disabled).toBe(false);
});
it('拖拽 400 保留选择；409 重读并核对后按新版本重提', async () => {
  await open();
  await drag('上级乙');
  await choose();
  status = 400;
  await click('保存');
  expect(document.body.textContent).toContain('原样原因400');
  status = 409;
  await click('保存');
  expect(document.body.textContent).toContain('原样原因409');
  expect([reads, heads]).toEqual([2, 2]);
  await click('已核对差异，继续编辑');
  status = 200;
  await click('保存');
  expect(requests[2]).toMatchObject({ 2: '2', 3: { addEmployment: true } });
});
const recoveryRoutes = [
  ['删除', 'DELETE ', '/:id/org-items/:id'],
  ['单行刷新基线', 'POST ', '/:id/items/org/:id/rebase'],
  ['整单刷新基线', 'POST ', '/:id/rebase'],
] as const;
it.each(recoveryRoutes)('%s 错行或断网锁住所有写入口，错路由不能落定，按原命令回查', async (label, method, suffix) => {
  await open();
  await select('待停部门');
  wrongRow = true;
  if (label === '整单刷新基线') status = 0;
  await click(label);
  if (label === '删除') await click('确认删除');
  expect(button('新建组织')?.disabled).toBe(true);
  expect(dragHandle('原部门')).toBeNull();
  expect(button('整单刷新基线')?.disabled).toBe(true);
  revision = 3; // 写入后已有其他命令，详情比原命令摘要更新
  commandType = 'POST ' + collection + '/:id/org-items';
  await click('查询结果');
  expect(button('整单刷新基线')?.disabled).toBe(true);
  commandType = method + collection + suffix;
  await click('查询结果');
  expect(button('整单刷新基线')?.disabled).toBe(false);
  expect(requests).toHaveLength(1);
});

it('单行刷新冲突重读后须核对再点，使用新版本，不自动重放', async () => {
  await open();
  await select('待停部门');
  status = 409;
  await click('单行刷新基线');
  expect([reads, heads]).toEqual([2, 2]);
  expect(document.body.textContent).toContain('原样原因409');
  expect(document.body.textContent).toContain('2026-12-22');
  expect(button('单行刷新基线')?.disabled).toBe(true);
  await click('已核对差异，继续编辑');
  expect(requests).toHaveLength(1);
  status = 200;
  await click('单行刷新基线');
  expect(requests[1]).toEqual([detail + '/items/org/lead/rebase', 'POST', '2', {}]);
});

it('整单校验拒绝显示原因并清除上次通过提示，不占用写命令', async () => {
  await open();
  await click('整单校验');
  status = 403;
  await click('整单校验');
  expect(document.body.textContent).toContain('原样原因403');
  expect(document.body.textContent).not.toContain('校验通过');
  expect(button('整单刷新基线')?.disabled).toBe(false);
});

it('整单刷新发生冲突时原校验已过期，不能继续显示通过', async () => {
  await open();
  await click('整单校验');
  expect(document.body.textContent).toContain('校验通过');
  status = 409;
  await click('整单刷新基线');
  expect(document.body.textContent).toContain('原样原因409');
  expect(document.body.textContent).not.toContain('校验通过');
});

for (const [label, method, suffix] of recoveryRoutes) {
  it.each(['缺类型', '错版', '原单落后'])(
    `${label}回查：%s 时不解锁，只有原命令摘要正确且原单不早于摘要才解锁`,
    async (fault) => {
      await open();
      await select('待停部门');
      status = 0;
      await click(label);
      if (label === '删除') await click('确认删除');
      expect(requests[0]?.[2]).toBe('1');
      const type = method + collection + suffix;
      commandType = fault === '缺类型' ? undefined : type;
      summaryRevision = fault === '错版' ? 3 : 2;
      revision = fault === '原单落后' ? 1 : 3;
      await click('查询结果');
      expect(button('整单刷新基线')?.disabled).toBe(true);
      expect(button('新建组织')?.disabled).toBe(true);
      expect(heads).toBe(fault === '原单落后' ? 2 : 1);
      commandType = type;
      summaryRevision = 2;
      revision = 3;
      await click('查询结果');
      expect(button('整单刷新基线')?.disabled).toBe(false);
      expect(requests).toHaveLength(1);
    },
  );
}

it('整单刷新 409：详情成功但预览首次 503，重读两者成功并确认前不能再提交', async () => {
  await open();
  const request = fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = await request(url, init);
    if (url === detail + '/preview' && reads === 2)
      return Response.json({ error: { code: 'UNAVAILABLE', message: '预览暂不可用' } }, { status: 503 });
    return response;
  });
  status = 409;
  await click('整单刷新基线');
  expect([heads, reads]).toEqual([2, 2]);
  expect(document.body.textContent).toContain('原样原因409');
  const confirm = '已核对差异，继续编辑';
  const blocked = button(confirm)?.disabled;
  await click(confirm);
  status = 200;
  const locked = button('整单刷新基线')?.disabled;
  await click('整单刷新基线');
  expect(requests).toHaveLength(1);
  expect([blocked, locked]).toEqual([true, true]);
  await click('重读最新版本');
  expect([heads, reads]).toEqual([3, 3]);
  expect(title('原部门')).toBeDefined();
  expect(button('整单刷新基线')?.disabled).toBe(true);
  expect(button(confirm)?.disabled).toBe(false);
  await click(confirm);
  expect(requests).toHaveLength(1);
  await click('整单刷新基线');
  expect(requests[1]).toEqual([detail + '/rebase', 'POST', '2', {}]);
});

it('整单校验自身 409 清除通过提示，重读预览并原样提示，不占用写命令槽', async () => {
  await open();
  await click('整单校验');
  expect(document.body.textContent).toContain('校验通过');
  status = 409;
  await click('整单校验');
  expect(document.body.textContent).not.toContain('校验通过');
  expect(document.body.textContent).toContain('原样原因409');
  expect([reads, heads]).toEqual([2, 1]);
  expect(button('已核对差异，继续编辑')).toBeUndefined();
  expect(button('整单刷新基线')?.disabled).toBe(false);
  status = 200;
  await click('整单刷新基线');
  expect(requests).toEqual([
    [detail + '/check', 'POST', null, {}],
    [detail + '/check', 'POST', null, {}],
    [detail + '/rebase', 'POST', '1', {}],
  ]);
  expect([reads, heads]).toEqual([3, 2]);
  expect(button('整单刷新基线')?.disabled).toBe(false);
});
