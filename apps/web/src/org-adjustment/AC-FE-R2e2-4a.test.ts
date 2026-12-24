// @vitest-environment happy-dom
import { App as AntApp } from 'antd';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionProvider } from '../foundation/Session.js';
import { AdjustmentPage } from './AdjustmentPage.js';
import { collection, path } from './model.js';

const { hidden, readonly } = vi.hoisted(() => ({ hidden: new Set<string>(), readonly: new Set<string>() }));
vi.mock('../foundation/Permissions.js', async (original) => ({
  ...(await original<object>()),
  usePermissions: (object: string) => ({
    snapshot: { objects: { [object]: { dataOperations: { create: true, update: true } } } },
    can: () => true,
    field: (key: string) => ({ visible: !hidden.has(key), editable: !hidden.has(key) && !readonly.has(key) }),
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
const detail = collection + '/roles';
const endpoint = detail + '/org-items';
const date = '2031-05-06';
const transfer = '是否将原负责人下属转交新负责人';
const adjust = '是否调整新负责人上级';
const manager = '新负责人上级';
const people = { old: '原负责人甲', next: '候选乙', hr: '人事丙', boss: '经理丁' };
const node = (key: string) => ({
  key,
  orgId: key,
  name: '部门' + key,
  children: [],
  masked: [],
  personInChargeName: null,
  establishment: null,
  mark: null,
});
const roots = [
  node('a'),
  node('b'),
  { ...node('c'), itemId: 'change', mark: 'changed' },
  { ...node('d'), itemId: 'd', orgId: null, mark: 'added' },
];
const linked = { personInChargeId: 'next', transferOldHeadSubordinates: true, adjustNewHeadManager: true };
const roles = { ...linked, hrbpId: 'hr', newHeadManagerId: 'boss' };
const items = [
  { id: 'd', adjustType: 1, name: '新部门', parentOrgId: 'a', ...roles },
  { id: 'change', adjustType: 2, targetOrgId: 'c', name: '合成名称', addEmployment: false, ...roles },
  { id: 'masked', adjustType: 2 },
];
const post = { entry: 'detail.change', adjustType: 2, targetOrgId: 'a' };
let root: ReturnType<typeof createRoot>;
let reads: string[];
let writes: unknown[][];
let status: number;
let current: () => Promise<Response>;
beforeEach(() => {
  hidden.clear();
  readonly.clear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.body.appendChild(document.createElement('div')));
  status = 200;
  reads = [];
  writes = [];
  current = async () => Response.json({ personInChargeId: 'old' });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method !== 'GET') {
      writes.push([url, init.method, JSON.parse(String(init.body))]);
      if (status !== 200) {
        const code = {
          400: 'VALIDATION_FAILED',
          403: 'FORBIDDEN',
          404: 'NOT_FOUND',
          409: 'CONFLICT',
          413: 'PAYLOAD_TOO_LARGE',
        }[status];
        return Response.json({ error: { code, message: '联动拒绝' + status } }, { status });
      }
      return Response.json({
        adjustmentId: 'roles',
        revision: writes.length + 1,
        items: [{ id: url.split('/').at(-1) }],
      });
    }
    reads.push(url);
    if (url === detail)
      return Response.json({
        id: 'roles',
        createdBy: 'writer',
        revision: writes.length + 1,
        effectiveDate: date,
        approvalStatus: 0,
        approvalInstanceId: null,
        contentView: { mode: 'live' },
        sections: { org: { count: items.length, hiddenRowCount: 0 } },
      });
    if (url === detail + '/items/org') return Response.json({ items });
    if (url === detail + '/preview') return Response.json({ roots });
    if (url.startsWith('/api/tenant/org/organizations/')) return current();
    if (url.startsWith('/api/tenant/org/person-candidates?'))
      return Response.json({ items: Object.entries(people).map(([id, name]) => ({ id, name })) });
    if (url.startsWith('/api/tenant/personnel/employees/'))
      return Response.json({ name: people[url.split('/').at(-1) as keyof typeof people] });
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
async function open(view = 'list') {
  const suffix = view === 'detail' ? '' : '&action=editor';
  const children = h(MemoryRouter, { initialEntries: [path + '?id=roles' + suffix] }, h(AdjustmentPage));
  await act(async () => root.render(h(AntApp, null, h(SessionProvider, { session, children }))));
  if (view === 'list') await click('明细调整（组织）');
}
const field = (label: string) =>
  [...document.querySelectorAll('.ant-modal .ant-form-item')].find(
    (el) => el.querySelector('label')?.textContent === label,
  );
const radio = (label: string, yes = true) => field(label)!.querySelectorAll('input')[yes ? 0 : 1]!;
async function choose(label: string, yes = true) {
  expect(radio(label, yes).disabled).toBe(false);
  await act(async () => radio(label, yes).click());
}
async function change(label: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value);
  await act(async () => {
    input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
}
async function start(action = '变更组织') {
  await open();
  await click(action);
  await change(action === '新建组织' ? '上级组织' : '目标组织', 'a');
  if (action === '新建组织') await change('组织名称', '新增');
}
const dropdowns = new WeakMap<Element, Element>();
async function person(label: string, id: keyof typeof people | null) {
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
async function both() {
  await person('负责人', 'next');
  await choose(transfer);
  await choose(adjust);
}
const title = (key: string) =>
  [...document.querySelectorAll<HTMLElement>('.ant-tree-title')].find((el) => el.textContent?.includes('部门' + key))!;

it('AC-OA-02 按生效日读现任与候选，换负责人须选两项，默认上级交给服务端，成功重读', async () => {
  await start();
  expect(reads).toContain('/api/tenant/org/organizations/a?asOf=' + date);
  expect(reads).toContain('/api/tenant/org/person-candidates?asOf=' + date + '&page=1&pageSize=50');
  await person('负责人', 'next');
  await click('保存');
  expect(writes).toEqual([]);
  await choose(transfer);
  await click('保存');
  expect(writes).toEqual([]);
  await choose(adjust);
  expect(field(manager)?.textContent).toContain('不填则取上级组织负责人');
  await click('保存');
  expect(writes).toEqual([[endpoint, 'POST', { ...post, ...linked }]]);
  expect(reads.filter((url) => url.endsWith('/items/org'))).toHaveLength(2);
});
it('编辑器选择现任本人后联动禁用并清空', async () => {
  await open('editor');
  await act(async () => title('a').click());
  await click('变更组织');
  await both();
  await person(manager, 'boss');
  await person('负责人', 'old');
  for (const label of [transfer, adjust]) {
    expect(radio(label).disabled).toBe(true);
    expect(radio(label).checked).toBe(false);
  }
  await click('保存');
  expect(writes).toEqual([[endpoint, 'POST', { ...post, entry: 'editor.change', personInChargeId: 'old' }]]);
});
it.each([true, false])('指定上级后保留调整 = %s，改否清空', async (keep) => {
  await start();
  await both();
  await person(manager, 'boss');
  if (!keep) {
    await choose(adjust, false);
    await choose(adjust);
    expect(field(manager)?.textContent).not.toContain(people.boss);
    await choose(adjust, false);
  }
  await click('保存');
  expect(writes).toEqual([
    [endpoint, 'POST', { ...post, ...linked, adjustNewHeadManager: keep, ...(keep && { newHeadManagerId: 'boss' }) }],
  ]);
});
it.each(['新建下级组织', '新建同级组织', '新建组织'])('%s 填负责人后两项必填', async (action) => {
  await open('editor');
  await act(async () => title('a').click());
  await click(action);
  if (action === '新建组织') await change('上级组织', 'a');
  await change('组织名称', '新增');
  await person('负责人', 'next');
  await choose(adjust, false);
  await click('保存');
  expect(writes).toEqual([]);
  await choose(transfer, false);
  await click('保存');
  expect(writes[0]?.[2]).toMatchObject({
    adjustType: 1,
    personInChargeId: 'next',
    adjustNewHeadManager: false,
    transferOldHeadSubordinates: false,
  });
});
it.each([true, false])('列表新建不填负责人，单独填 HRBP = %s', async (hr) => {
  await start('新建组织');
  expect(radio(transfer).disabled).toBe(true);
  if (hr) await person('HRBP', 'hr');
  await click('保存');
  expect(writes).toEqual([
    [
      endpoint,
      'POST',
      { entry: 'detail.create', adjustType: 1, parent: { orgId: 'a' }, name: '新增', ...(hr && { hrbpId: 'hr' }) },
    ],
  ]);
});
it.each(['change', 'd'])('编辑 %s 回填五项，改名只发名称，再清空负责人四项发 null', async (id) => {
  await open();
  await click('编辑明细', row(id));
  for (const [label, name] of [
    ['负责人', people.next],
    ['HRBP', people.hr],
    [manager, people.boss],
  ] as const)
    expect(field(label)?.textContent).toContain(name);
  for (const label of [transfer, adjust]) expect(radio(label).checked).toBe(true);
  await change('组织名称', '改后');
  await click('保存');
  expect(writes).toEqual([[endpoint + '/' + id, 'PATCH', { name: '改后' }]]);
  await click('编辑明细', row(id));
  await person('负责人', null);
  await click('保存');
  expect(writes[1]).toEqual([
    endpoint + '/' + id,
    'PATCH',
    { personInChargeId: null, transferOldHeadSubordinates: null, adjustNewHeadManager: null, newHeadManagerId: null },
  ]);
});
it.each(['orgItems.', ''])('角色字段同时受两层权限控制，撤销 %s编辑权', async (prefix) => {
  for (const key of ['personInChargeId', 'hrbpId']) readonly.add(prefix + key);
  await start();
  for (const name of ['负责人', 'HRBP']) expect(field(name)?.querySelector('.readonly-field')).toBeTruthy();
  await change('简称', '简');
  await click('保存');
  expect(writes).toEqual([[endpoint, 'POST', { ...post, shortName: '简' }]]);
});
it.each(['orgItems.', ''])('撤销 %s查看权时不显示、不查人、不提交', async (prefix) => {
  for (const key of ['personInChargeId', 'hrbpId']) hidden.add(prefix + key);
  await open();
  await click('编辑明细', row('change'));
  for (const label of ['负责人', 'HRBP', transfer, adjust, manager]) expect(field(label)).toBeUndefined();
  expect(reads.some((url) => url.includes('/employees/') || url.includes('/person-candidates'))).toBe(false);
  await change('简称', '简');
  await click('保存');
  expect(writes).toEqual([[endpoint + '/change', 'PATCH', { shortName: '简' }]]);
});
it.each(['transferOldHeadSubordinates', 'adjustNewHeadManager'])('必填的 %s 无编辑权时明确拦截', async (key) => {
  readonly.add('orgItems.' + key);
  await start();
  await person('负责人', 'next');
  await choose(key === 'adjustNewHeadManager' ? transfer : adjust, false);
  await click('保存');
  expect(writes).toEqual([]);
  expect(document.querySelector('.ant-modal')?.textContent).toContain('无权编辑负责人联动');
});
it('现任加载期间不能提交', async () => {
  let release!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => (release = resolve));
  current = () => pending;
  await start();
  expect(button('保存').disabled).toBe(true);
  await act(async () => release(Response.json({ personInChargeId: 'old' })));
  expect(button('保存').disabled).toBe(false);
});
it.each([400, 403, 404, 409, 413])('现任读取失败或被裁剪时不猜，保留服务端 %s 提示', async (code) => {
  current = async () => (code === 400 ? Response.json({}) : Response.json({}, { status: 403 }));
  status = code;
  await start();
  await person('负责人', 'old');
  await click('保存');
  expect(writes).toEqual([]);
  await choose(transfer);
  await choose(adjust);
  await click('保存');
  expect(writes).toEqual([[endpoint, 'POST', { ...post, ...linked, personInChargeId: 'old' }]]);
  expect(document.body.textContent).toContain('联动拒绝' + code);
  await click('取消');
});
it.each([false, true])('停用或拖拽（拖拽 = %s）不展示也不发送角色与联动', async (drag) => {
  if (drag) {
    await open('editor');
    await act(async () => {
      title('a')
        .querySelector('[draggable="true"]')!
        .dispatchEvent(new Event('dragstart', { bubbles: true }));
      title('b').firstElementChild!.dispatchEvent(new Event('drop', { bubbles: true, cancelable: true }));
    });
    await choose('是否新增任职');
  } else await start('停用组织');
  for (const label of ['负责人', 'HRBP', transfer, adjust, manager]) expect(field(label)).toBeUndefined();
  await click('保存');
  const body = drag
    ? { ...post, entry: 'editor.drag', parent: { orgId: 'b' }, addEmployment: true }
    : { ...post, entry: 'detail.stop', adjustType: 3 };
  expect(writes).toEqual([[endpoint, 'POST', body]]);
});
it.each(['list', 'detail'])('%s 新增和变更列显示姓名，裁剪保留占位', async (view) => {
  await open(view);
  for (const id of ['d', 'change', 'masked']) {
    const region = view === 'detail' ? '组织调整明细' : '明细调整（组织）';
    const tr = document.querySelector<HTMLTableRowElement>(`[aria-label="${region}"] tr[data-row-key="${id}"]`)!;
    const headers = [...tr.closest('table')!.querySelectorAll('thead th')].map((el) => el.textContent);
    for (const [label, value] of [
      ['负责人', people.next],
      ['HRBP', people.hr],
    ] as const)
      expect(tr.cells[headers.indexOf(label)]?.textContent).toBe(id === 'masked' ? '--' : value);
  }
});
it('编辑时已指定经理，无权清除经理时不能将调整改成否或清空负责人', async () => {
  readonly.add('orgItems.newHeadManagerId');
  await open();
  await click('编辑明细', row('change'));
  await choose(adjust, false);
  await click('保存');
  expect(writes).toEqual([]);
  expect(document.querySelector('.ant-modal')?.textContent).toContain('无权编辑负责人联动');
  await person('负责人', null);
  await click('保存');
  expect(writes).toEqual([]);
});
it('列表换目标后按新目标现任重新判定并清掉旧选择', async () => {
  await start();
  await both();
  await person(manager, 'boss');
  current = async () => Response.json({ personInChargeId: 'next' });
  await change('目标组织', 'b');
  expect(reads).toContain('/api/tenant/org/organizations/b?asOf=' + date);
  expect(radio(transfer).disabled).toBe(true);
  expect(radio(adjust).checked).toBe(false);
  await click('保存');
  expect(writes).toEqual([[endpoint, 'POST', { ...post, targetOrgId: 'b', personInChargeId: 'next' }]]);
});
it('现任已变为明细拟任人，只改简称不代替用户撤销原联动', async () => {
  current = async () => Response.json({ personInChargeId: 'next' });
  await open();
  await click('编辑明细', row('change'));
  expect(radio(transfer).disabled).toBe(true);
  expect(radio(adjust).checked).toBe(false);
  await change('简称', '简');
  await click('保存');
  expect(writes).toEqual([[endpoint + '/change', 'PATCH', { shortName: '简' }]]);
});
it('编辑已有指定经理的明细，调整改否提交清空经理', async () => {
  await open();
  await click('编辑明细', row('change'));
  await choose(adjust, false);
  await click('保存');
  expect(writes).toEqual([[endpoint + '/change', 'PATCH', { adjustNewHeadManager: false, newHeadManagerId: null }]]);
});
