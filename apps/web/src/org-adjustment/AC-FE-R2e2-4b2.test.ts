// @vitest-environment happy-dom
import { App as AntApp } from 'antd';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionProvider } from '../foundation/Session.js';
import { store } from './commands.js';
import { AdjustmentPage } from './AdjustmentPage.js';
import { collection, path } from './model.js';

const { hidden, readonly, ensure, revoked } = vi.hoisted(() => ({
  ensure: async () => undefined,
  hidden: new Set<string>(),
  revoked: new Set<string>(),
  readonly: new Set<string>(),
}));
vi.mock('../foundation/Permissions.js', async (original) => ({
  ...(await original<object>()),
  usePermissions: (object: string) => {
    const denied = (key: string) => object === 'TenantBase.Position' && revoked.has(key);
    const visible = (key: string) => !hidden.has(key) || (object === 'TenantBase.Position' && key === 'effectiveDate');
    return {
      ensure,
      snapshot: { objects: { [object]: { dataOperations: { create: !denied('create'), update: !denied('update') } } } },
      can: () => true,
      field: (key: string) => ({
        visible: visible(key),
        editable: visible(key) && !readonly.has(key) && !denied(key),
      }),
    };
  },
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
const detail = collection + '/positions';
const endpoint = detail + '/position-items';
const list = detail + '/items/position';
const view = '明细调整（职位）';
const org = '明细调整（组织）';
const date = '2032-06-05';
const people = { a: '合成甲', b: '合成乙', post: '合成职务', other: '新职务' };
const roots = [
  { key: 'old', orgId: 'old', name: '原组织', masked: [], children: [] },
  { key: 'ref', itemId: 'ref', name: '本单组织', mark: 'added', masked: [], children: [] },
];
const original = {
  id: 'change',
  adjustType: 2,
  targetPositionId: 'a',
  name: '旧名',
  orgId: 'old',
  postId: 'post',
  parentPositionId: 'b',
  baseVersionId: 'base',
  executionResult: 2,
  executionMessage: '合成失败',
};
let root: ReturnType<typeof createRoot>;
let reads: string[];
let writes: unknown[][];
const orgEndpoint = detail + '/org-items';
const orgList = detail + '/items/org';
const checked = '已核对差异，继续编辑';
const itemSlot = () => store.get(JSON.stringify([session.tenantId, session.identityKey, orgEndpoint]));
let revision: number;
let status: number | 'generated';
let resultType: string;
let revised: Record<string, unknown>;
let added: Record<string, unknown>;
beforeEach(() => {
  session.identityKey = crypto.randomUUID();
  hidden.clear();
  readonly.clear();
  revoked.clear();
  reads = [];
  writes = [];
  status = 200;
  revision = 1;
  resultType = '';
  revised = {};
  added = {};
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.body.appendChild(document.createElement('div')));
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method !== 'GET') {
      writes.push([url, init.method, new Headers(init.headers).get('if-match'), JSON.parse(String(init.body))]);
      if (!status) throw new TypeError('offline');
      if (status === 409) {
        revision++;
        return Response.json({ error: { code: 'REVISION_CONFLICT', message: '合成版本冲突' } }, { status });
      }
      if (status !== 200) {
        const code =
          status === 'generated'
            ? 'CONFLICT'
            : { 400: 'VALIDATION_FAILED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 413: 'PAYLOAD_TOO_LARGE' }[status];
        const message = status === 'generated' ? '系统生成的职位明细随来源行，不能单独修改或删除' : '合成拒绝' + status;
        return Response.json({ error: { code, message } }, { status: status === 'generated' ? 409 : status });
      }
      const id = url.split('/').at(url.endsWith('/rebase') ? -2 : -1);
      return Response.json({ adjustmentId: 'positions', revision: ++revision, items: [{ id }] });
    }
    reads.push(url);
    if (url.includes('/commands/'))
      return Response.json({
        commandId: url.split('/').at(-2),
        commandType: resultType,
        status: 'succeeded',
        businessId: null,
        revision: (revision = 2),
        httpStatus: 200,
      });
    const effectiveDate = date;
    if (url === detail)
      return Response.json({
        id: 'positions',
        revision,
        createdBy: 'writer',
        approvalStatus: 0,
        approvalInstanceId: null,
        contentView: { mode: 'live' },
        effectiveDate,
        sections: { org: { count: 1 }, position: { count: 4 } },
      });
    if (url === list) {
      const items = [
        {
          id: 'add',
          adjustType: 1,
          name: '甲',
          orgId: { itemRef: 'ref' },
          postId: 'post',
          parentPositionId: null,
          ...added,
        },
        revision === 1 ? original : { ...original, ...revised },
        { id: 'stop', adjustType: 3, targetPositionId: 'b', baseVersionId: 'v' },
        { id: 'copy', adjustType: 4, sourcePositionId: 'a', name: '乙', orgId: 'old', postId: 'other' },
      ];
      return Response.json({ items, hiddenRowCount: 0, section: 'position', adjustmentId: 'positions' });
    }
    const name = revision === 1 ? '本单组织' : '他人组织' + revision;
    if (url === detail + '/items/org') return Response.json({ items: [{ id: 'ref', adjustType: 1, name }] });
    if (url === detail + '/preview')
      return Response.json({ roots: roots.map((node) => (node.itemId ? { ...node, name } : node)), effectiveDate });
    if (url.startsWith('/api/tenant/job/')) {
      if (url.includes('?asOf=') && !url.includes('pageSize='))
        return Response.json({ name: people[url.split('?')[0]!.split('/').at(-1) as keyof typeof people] });
      return Response.json({ items: Object.entries(people).map(([id, name]) => ({ id, name })) });
    }
    if (url.startsWith('/api/tenant/org/organizations/')) return Response.json({ name: '原组织' });
    return Response.json({ items: [], total: 0 });
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});
const row = (id: string) => document.querySelector<HTMLTableRowElement>(`tr[data-row-key="${id}"]`)!;
const button = (label: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll('button')].find((b) => b.textContent?.replace(/\s/g, '') === label)!;
async function click(label: string, scope?: ParentNode) {
  const target = button(label, scope);
  expect(target?.disabled, label).toBe(false);
  await act(async () => target.click());
}
async function open(section = 'position') {
  const suffix = section === 'detail' ? '' : '&action=editor&view=' + section;
  const children = h(MemoryRouter, { initialEntries: [path + '?id=positions' + suffix] }, h(AdjustmentPage));
  await act(async () => root.render(h(AntApp, null, h(SessionProvider, { session, children }))));
}
const field = (label: string) =>
  [...document.querySelectorAll('.ant-modal .ant-form-item')].find(
    (el) => el.querySelector('label')?.textContent === label,
  );
async function change(label: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
}
const dropdowns = new WeakMap<Element, Element>();
async function pick(label: string, id: keyof typeof people | null) {
  const select = field(label)?.querySelector('.ant-select');
  expect(select, label).toBeTruthy();
  const overlays = () => [...document.querySelectorAll('.ant-select-dropdown')];
  const before = new Set(overlays());
  await act(async () => {
    select!
      .querySelector(id ? '.ant-select-selector' : '.ant-select-clear')!
      .dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  if (!id) return;
  const added = overlays().find((el) => !before.has(el));
  if (added) dropdowns.set(select!, added);
  const options = dropdowns.get(select!)!.querySelectorAll<HTMLElement>('.ant-select-item-option');
  const option = [...options].find((el) => el.textContent === people[id])!;
  await act(async () => option.click());
}
const nameInput = () => field('职位名称')!.querySelector('input')!;
const organization = () => field('所属组织')!.querySelector('select')!;
const edit = (id = 'change') => click('编辑明细', row(id));
const modal = () => document.querySelector('.ant-modal');

// 在 fetch 边界挂起已生成的响应，保证迟到的是原版本。
function delayNext(path: string) {
  const send = fetch;
  let release!: () => void;
  const wait = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = send(url, init);
    if (url === path && !held) {
      held = true;
      await wait;
    }
    return response;
  });
  return () =>
    act(async () => {
      expect(held).toBe(true);
      release();
    });
}

it('A5 预览树迟到读取返回后，已取消的修改不会被写出', async () => {
  await open('preview');
  const node = [...document.querySelectorAll<HTMLElement>('.ant-tree-title')].find((el) =>
    el.textContent?.includes('本单组织'),
  );
  await act(async () => node!.click());
  const release = delayNext(orgList);
  await click('编辑明细');
  expect(modal()).toBeNull();
  await click('编辑明细');
  await change('简称', '已取消的简称');
  status = 409;
  await click('保存');
  status = 200;
  expect(button(checked).disabled).toBe(false);
  expect(writes).toEqual([[orgEndpoint + '/ref', 'PATCH', '1', { shortName: '已取消的简称' }]]);
  await click('取消');
  expect(button('编辑明细').disabled).toBe(true);
  await release();
  const reopened = !!modal();
  await click(checked);
  // 旧码自动重开时也完成第二次提交，直接核对服务端会收到的字段。
  if (!reopened) await click('编辑明细');
  await change('组织名称', '只想修改名称');
  await click('保存');
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual([orgEndpoint + '/ref', 'PATCH', '2', { name: '只想修改名称' }]);
  expect(reopened).toBe(false);
});

it('A1 只发差异，未动上级不提交，明确改为无上级才发 null，本单组织只传明细 ID', async () => {
  await open();
  await edit('add');
  expect(organization().value).toBe('ref');
  await click('保存');
  expect(writes).toEqual([]);
  await edit();
  await change('职位名称', '改名');
  await click('保存');
  await edit();
  await click('改为无上级');
  await click('保存');
  await edit('copy');
  await change('所属组织', 'ref');
  await click('保存');
  await edit('add');
  await pick('职务', 'other');
  await pick('上级职位', 'a');
  await click('保存');
  expect(writes).toEqual([
    [endpoint + '/change', 'PATCH', '1', { name: '改名' }],
    [endpoint + '/change', 'PATCH', '2', { parentPositionId: null }],
    [endpoint + '/copy', 'PATCH', '3', { orgItemId: 'ref' }],
    [endpoint + '/add', 'PATCH', '4', { postId: 'other', parentPositionId: 'a' }],
  ]);
});
it.each(['职位名称', '所属组织', '职务'])('A2 清空已有%s时即使另有修改也不能保存', async (label) => {
  await open();
  await edit();
  if (label === '职务') await pick(label, null);
  else await change(label, '');
  await click('改为无上级');
  await click('保存');
  expect(writes).toEqual([]);
  expect(modal()).toBeTruthy();
});
it('A3 停用行只有删除与刷新，裁剪基线不显示刷新，刷新后核对回执并使用新版本', async () => {
  await open();
  expect(button('编辑明细', row('stop'))).toBeUndefined();
  expect(button('单行刷新基线', row('add'))).toBeUndefined();
  expect(button('单行刷新基线', row('copy'))).toBeUndefined();
  await click('单行刷新基线', row('stop'));
  await click('单行刷新基线', row('change'));
  expect(writes).toEqual([
    [list + '/stop/rebase', 'POST', '1', {}],
    [list + '/change/rebase', 'POST', '2', {}],
  ]);
});

async function conflict() {
  await open();
  await edit();
  await change('职位名称', '我的输入');
  reads = [];
  status = 409;
  await click('保存');
  status = 200;
  expect(reads.filter((url) => [detail, list, orgList].includes(url))).toEqual([detail, list]);
  expect(itemSlot()?.revision).toBe(1);
  expect(itemSlot()?.latest?.revision).toBe(2);
  expect(button('保存').disabled).toBe(true);
}
it('A4 重读合并新组织、职务和空上级，保留本人编辑，核对后可明确清空上级', async () => {
  revised = { name: '别人改名', orgId: { itemRef: 'ref' }, postId: 'other', parentPositionId: null };
  await conflict();
  await click(checked);
  expect(itemSlot()?.revision).toBe(2);
  expect(nameInput().value).toBe('我的输入');
  expect(organization().value).toBe('ref');
  expect(field('职务')?.textContent).toContain('新职务');
  await click('改为无上级');
  await click('保存');
  expect(writes).toEqual([
    [endpoint + '/change', 'PATCH', '1', { name: '我的输入' }],
    [endpoint + '/change', 'PATCH', '2', { name: '我的输入', parentPositionId: null }],
  ]);
});
it('A4 最新行裁剪已改名称和未改上级，保留输入且不补发 null', async () => {
  revised = { name: undefined, parentPositionId: undefined };
  await conflict();
  await click(checked);
  expect(nameInput().value).toBe('我的输入');
  expect(itemSlot()?.baseline).not.toHaveProperty('parentPositionId');
  await click('保存');
  expect(writes[1]).toEqual([endpoint + '/change', 'PATCH', '2', { name: '我的输入' }]);
});
it('A4 取消冲突后两个分区互锁，核对后切换行或动作不带入旧草稿', async () => {
  revised = { name: '最新名称' };
  await conflict();
  await click('取消');
  expect(button('编辑明细', row('add')).disabled).toBe(true);
  await click(org);
  expect(button('编辑明细', row('ref')).disabled).toBe(true);
  expect(row('ref').textContent).toContain('他人组织2');
  await click(checked);
  await click(view);
  await edit('add');
  expect(nameInput().value).toBe('甲');
  await change('职位名称', '不要保留');
  await click('取消');
  await click('新建职位');
  expect(nameInput().value).toBe('');
  await click('取消');
  await edit();
  expect(nameInput().value).toBe('最新名称');
  await change('所属组织', 'ref');
  await click('保存');
  expect(writes[1]).toEqual([endpoint + '/change', 'PATCH', '2', { orgItemId: 'ref' }]);
});

it.each(['换行', '关闭', '锁定'])('A6 旧职位列表读取在%s后返回，不重开或覆盖当前表单', async (action) => {
  const release = delayNext(list);
  await open();
  await click(org);
  if (action === '锁定') {
    await edit('ref');
    await change('简称', '组织修改');
    status = 409;
    await click('保存');
    await click('取消');
  }
  await click(view);
  if (action !== '锁定') {
    await edit('add');
    await change('职位名称', '正在填写');
    if (action === '关闭') await click('取消');
  }
  await release();
  if (action === '换行') expect(nameInput().value).toBe('正在填写');
  else expect(modal()).toBeNull();
  if (action === '锁定') expect(button('编辑明细', row('add')).disabled).toBe(true);
});
it('A7 不可见和只读字段按两侧权限交集处理，编辑与删除权限分开', async () => {
  hidden.add('positionItems.postId');
  readonly.add('positionItems.orgId');
  revoked.add('parents');
  await open();
  await edit();
  expect(field('职务')).toBeUndefined();
  expect(field('所属组织')?.querySelector('select')).toBeNull();
  expect(field('上级职位')?.querySelector('input')).toBeNull();
  expect(button('改为无上级')).toBeUndefined();
  await change('职位名称', '仅改名称');
  await click('保存');
  expect(writes).toEqual([[endpoint + '/change', 'PATCH', '1', { name: '仅改名称' }]]);
});
it('A7 必填无值又不可编辑时提示并拦下', async () => {
  added = { postId: undefined };
  revoked.add('postId');
  await open();
  await edit('add');
  expect(button('保存').disabled).toBe(true);
  expect(modal()?.textContent).toContain('无权填写必填字段');
  expect(writes).toEqual([]);
});
it.each([400, 403, 404, 409, 413])('A7 原样显示 %i 拒绝，保留输入', async (code) => {
  await open();
  await edit();
  await change('职位名称', '拒绝后保留');
  status = code === 409 ? 'generated' : code;
  await click('保存');
  expect(modal()?.textContent).toContain(
    code === 409 ? '系统生成的职位明细随来源行，不能单独修改或删除' : '合成拒绝' + code,
  );
  expect(nameInput().value).toBe('拒绝后保留');
  expect(writes).toHaveLength(1);
});

it.each(['编辑明细', '单行刷新基线'])('A4 %s 结果未知时换分区仍锁定，只接受职位路径回查', async (action) => {
  await open();
  status = 0;
  await click(action, row('change'));
  const patch = action === '编辑明细';
  if (patch) {
    await change('职位名称', '未确认');
    await click('保存');
    await click('取消');
  }
  await click(org);
  const type = (section: string) =>
    patch
      ? 'PATCH ' + collection + '/:id/' + section + '-items/:id'
      : 'POST ' + collection + '/:id/items/' + section + '/:id/rebase';
  resultType = type('org');
  await click('查询结果');
  expect(button('新建组织').disabled).toBe(true);
  resultType = type('position');
  await click('查询结果');
  expect(button('新建组织').disabled).toBe(false);
  expect(writes).toHaveLength(1);
});

async function pendingOrgEdit() {
  await open('preview');
  const node = [...document.querySelectorAll<HTMLElement>('.ant-tree-title')].find((el) =>
    el.textContent?.includes('本单组织'),
  );
  await act(async () => node!.click());
  const release = delayNext(orgList);
  await click('编辑明细');
  expect(modal()).toBeNull();
  return release;
}

it('R1 P2-1 迟到读取不叠在新建弹窗上，已取消的简称不进入新建命令', async () => {
  const release = await pendingOrgEdit();
  await click('新建下级组织');
  await release();
  const dialogs = [...document.querySelectorAll('.ant-modal')];
  const overlay = dialogs.find((el) => el.querySelector('.ant-modal-title')?.textContent?.includes('编辑明细'));
  // 旧实现出现双窗时走完审查中的误写路径，保留实际 POST 证据。
  if (overlay) {
    const input = overlay.querySelector<HTMLInputElement>('[aria-label="简称"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '已取消的简称');
    await act(async () => {
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    status = 409;
    await click('保存', overlay);
    status = 200;
    await click('取消', overlay);
    await click(checked);
  }
  await change('组织名称', '本次新建');
  await click('保存');
  expect(writes.at(-1)).toEqual([
    orgEndpoint,
    'POST',
    '1',
    { entry: 'editor.sub', adjustType: 1, parent: { itemId: 'ref' }, name: '本次新建' },
  ]);
  expect(dialogs).toHaveLength(1);
  expect(writes).toHaveLength(1);
});

it('R1 P2-1 核对后重开同一行，最早的响应不能替换提交基线', async () => {
  const release = await pendingOrgEdit();
  await click('编辑明细');
  await change('简称', '取消的值');
  status = 409;
  await click('保存');
  status = 200;
  await click('取消');
  await click(checked);
  await click('编辑明细');
  expect(field('组织名称')!.querySelector('input')!.value).toBe('他人组织2');
  await release();
  await change('简称', '只改简称');
  await click('保存');
  expect(writes[1]).toEqual([orgEndpoint + '/ref', 'PATCH', '2', { shortName: '只改简称' }]);
});

it.each(['新建下级组织', '删除'])('R1 P2-1 %s 弹窗开过又关闭，旧响应不再开窗', async (action) => {
  const release = await pendingOrgEdit();
  await click(action);
  await act(async () => modal()!.querySelector<HTMLButtonElement>('.ant-modal-close')!.click());
  await release();
  // 删除确认框有离场动画，直接检查是否出现了编辑表单。
  expect(document.querySelector('.ant-modal form')).toBeNull();
  expect(document.querySelector('.ant-modal:not(.ant-zoom-leave)')).toBeNull();
  expect(writes).toEqual([]);
});

it('R1 P2-1 较早的失败在下一次读取发起后静默丢弃', async () => {
  const send = fetch;
  let first = true;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === orgList && first) {
      first = false;
      return Response.json({ items: [] });
    }
    return send(url, init);
  });
  const release = await pendingOrgEdit();
  const second = delayNext(orgList);
  await click('编辑明细');
  await release();
  const stale = document.body.textContent?.includes('该明细已不存在或无权查看');
  await second();
  expect(stale).toBe(false);
  expect(field('组织名称')!.querySelector('input')!.value).toBe('本单组织');
});

const oldPost = '11111111-1111-4111-8111-111111111111';
const oldParent = '22222222-2222-4222-8222-222222222222';
const oldOrg = '33333333-3333-4333-8333-333333333333';
const newPost = '44444444-4444-4444-8444-444444444444';
const ownPost = '55555555-5555-4555-8555-555555555555';
const hiddenLabel = '（不在可见范围）';

function referenceFixture() {
  const send = fetch;
  const names: Record<string, string> = { [oldPost]: '原职务', [newPost]: '最新职务', [ownPost]: '本人职务' };
  const replace = (value: unknown) =>
    JSON.parse(JSON.stringify(value, (_, v) => ({ old: oldOrg, post: oldPost, b: oldParent })[String(v)] ?? v));
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === list || url === detail + '/preview')
      return Response.json(replace(await (await send(url, init)).json()));
    if (url.startsWith('/api/tenant/job/')) {
      if (url.includes('pageSize=')) return Response.json({ items: [{ id: ownPost, name: names[ownPost] }] });
      const id = url.split('?')[0]!.split('/').at(-1)!;
      return Response.json({ name: names[id] });
    }
    return send(url, init);
  });
}
function noIds(node: Element) {
  for (const id of [oldOrg, oldPost, oldParent, newPost, ownPost]) expect(node.textContent).not.toContain(id);
}

it('R1 P2-2 只读组织、职务、上级职位显示名称或范围提示', async () => {
  referenceFixture();
  for (const key of ['orgId', 'postId', 'parentPositionId']) readonly.add('positionItems.' + key);
  await open();
  await edit();
  noIds(modal()!);
  expect(field('所属组织')?.textContent).toContain('原组织');
  expect(field('职务')?.textContent).toContain('原职务');
  expect(field('上级职位')?.textContent).toContain(hiddenLabel);
  await change('职位名称', '只改名称');
  await click('保存');
  expect(writes).toEqual([[endpoint + '/change', 'PATCH', '1', { name: '只改名称' }]]);
});
it('R1 P2-2 当前值不在候选也显示名称或提示，改名时不清空或补发引用', async () => {
  referenceFixture();
  await open();
  await edit();
  noIds(modal()!);
  expect(field('职务')?.textContent).toContain('原职务');
  expect(field('上级职位')?.textContent).toContain(hiddenLabel);
  await change('职位名称', '仅名称');
  await click('保存');
  expect(writes).toEqual([[endpoint + '/change', 'PATCH', '1', { name: '仅名称' }]]);
});
it('R1 P2-2 409 核对区显示原值、最新、我的引用名称，裁剪后不显示旧 ID', async () => {
  referenceFixture();
  await open();
  await edit();
  revised = { orgId: { itemRef: 'ref' }, postId: newPost, parentPositionId: undefined };
  const selector = field('职务')!.querySelector('.ant-select-selector')!;
  await act(async () => {
    selector.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  await act(async () => document.querySelector<HTMLElement>('.ant-select-item-option')!.click());
  status = 409;
  await click('保存');
  const table = modal()!.querySelector('table')!;
  noIds(table);
  const cells = (key: string) =>
    [...table.querySelectorAll('tr[data-row-key="' + key + '"] td')].map((cell) => cell.textContent);
  expect(cells('orgId')).toEqual([
    '所属组织',
    expect.stringContaining('原组织'),
    expect.stringContaining('他人组织2'),
    expect.stringContaining('原组织'),
  ]);
  expect(cells('postId')).toEqual([
    '职务',
    expect.stringContaining('原职务'),
    expect.stringContaining('最新职务'),
    expect.stringContaining('本人职务'),
  ]);
  expect(cells('parentPositionId')[1]).toContain(hiddenLabel);
  status = 200;
  await click(checked);
  await click('保存');
  expect(writes[1]).toEqual([endpoint + '/change', 'PATCH', '2', { postId: ownPost }]);
});

it('R1 P2-3 保存成功重挂前不能操作，第三版内容和写版本一起更新', async () => {
  await open();
  await edit();
  await change('职位名称', '本人保存');
  const send = fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = await send(url, init);
    if (init.method === 'PATCH' && revision === 2) {
      expect(((await response.clone().json()) as { revision: number }).revision).toBe(2);
      revised = { name: '第三版职位', postId: 'other', orgId: { itemRef: 'ref' } };
      revision = 3;
    }
    return response;
  });
  const release = delayNext(detail);
  await click('保存');
  expect(writes[0]).toEqual([endpoint + '/change', 'PATCH', '1', { name: '本人保存' }]);
  expect(document.querySelector('[aria-label="组织调整编辑器"]')).toBeNull();
  expect(button('编辑明细')).toBeUndefined();
  await release();
  expect(row('change').textContent).toContain('第三版职位');
  await edit();
  expect(nameInput().value).toBe('第三版职位');
  expect(organization().value).toBe('ref');
  expect(field('职务')?.textContent).toContain('新职务');
  await change('职位名称', '再次改名');
  await click('保存');
  expect(writes[1]).toEqual([endpoint + '/change', 'PATCH', '3', { name: '再次改名' }]);
});

it('R1 P2-2 本单所属组织不在候选时提示无权查看，改名仍保留原引用', async () => {
  added = { orgId: { itemRef: oldOrg } };
  await open();
  await edit('add');
  expect(organization().selectedOptions[0]?.textContent).toBe(hiddenLabel);
  expect(organization().value).toBe(oldOrg);
  await change('职位名称', '改名保留组织');
  await click('保存');
  expect(writes).toEqual([[endpoint + '/add', 'PATCH', '1', { name: '改名保留组织' }]]);
});
