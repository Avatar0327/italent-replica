// @vitest-environment happy-dom
import { App as AntApp, Form } from 'antd';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionProvider } from '../foundation/Session.js';
import { AdjustmentPage } from './AdjustmentPage.js';
import { store } from './commands.js';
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
const roles = { ...linked, hrbpId: 'hr', newHeadManagerId: 'boss', isStaged: false };
const items = [
  { id: 'd', adjustType: 1, name: '新部门', parentOrgId: 'a', ...roles },
  { id: 'change', adjustType: 2, targetOrgId: 'c', name: '合成名称', addEmployment: false, ...roles },
  { id: 'masked', adjustType: 2 },
  { id: 'stop', adjustType: 3, targetOrgId: 's' },
];
const post = { entry: 'detail.change', adjustType: 2, targetOrgId: 'a' };
let root: ReturnType<typeof createRoot>;
let reads: string[];
let writes: unknown[][];
let status: number;
let conflict: boolean;
let candidatesDenied: boolean;
let saved: Record<string, unknown>;
let revisions: (string | null)[];
const emptyLinks = { transferOldHeadSubordinates: null, adjustNewHeadManager: null, newHeadManagerId: null };
const stale = '负责人已是现任，原联动选择已失效';
let current: () => Promise<Response>;
beforeEach(() => {
  hidden.clear();
  conflict = candidatesDenied = false;
  saved = {};
  revisions = [];
  readonly.clear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.body.appendChild(document.createElement('div')));
  status = 200;
  reads = [];
  writes = [];
  let revision = 1;
  current = async () => Response.json({ personInChargeId: 'old' });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method !== 'GET') {
      revisions.push(new Headers(init.headers).get('if-match'));
      writes.push([url, init.method, JSON.parse(String(init.body))]);
      if (status !== 200) {
        const code = {
          400: 'VALIDATION_FAILED',
          403: 'FORBIDDEN',
          404: 'NOT_FOUND',
          409: conflict ? 'REVISION_CONFLICT' : 'CONFLICT',
          413: 'PAYLOAD_TOO_LARGE',
        }[status];
        if (code === 'REVISION_CONFLICT') revision += 1;
        return Response.json({ error: { code, message: '联动拒绝' + status } }, { status });
      }
      revision += 1;
      return Response.json({
        adjustmentId: 'roles',
        revision,
        items: [{ id: url.split('/').at(-1) }],
      });
    }
    reads.push(url);
    if (url === detail)
      return Response.json({
        id: 'roles',
        createdBy: 'writer',
        revision,
        effectiveDate: hidden.has('effectiveDate') ? undefined : date,
        approvalStatus: 0,
        approvalInstanceId: null,
        contentView: { mode: 'live' },
        sections: { org: { count: items.length, hiddenRowCount: 0 } },
      });
    if (url === detail + '/items/org') {
      const rows = items.map((item) => {
        const row = { ...item, ...(['d', 'change'].includes(item.id) && saved) };
        return Object.fromEntries(Object.entries(row).filter(([key]) => !hidden.has('orgItems.' + key)));
      });
      return Response.json({ items: rows });
    }
    if (url === detail + '/preview') return Response.json({ roots });
    if (url.startsWith('/api/tenant/org/organizations/')) return current();
    if (candidatesDenied && url.startsWith('/api/tenant/org/person-candidates?'))
      return Response.json(
        { error: { code: 'FORBIDDEN', message: '无权填写组织负责人、HRBP 或店长' } },
        { status: 403 },
      );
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
it.each(['list', 'editor'])('P2-3a %s 拟任人已是现任，只改简称先拦下，显式清除联动后一起保存', async (view) => {
  current = async () => Response.json({ personInChargeId: 'next' });
  await open(view);
  if (view === 'editor') await act(async () => title('c').click());
  await click('编辑明细', view === 'editor' ? document : row('change'));
  expect(radio(transfer).disabled).toBe(true);
  expect(radio(adjust).checked).toBe(false);
  await change('简称', '简');
  status = 400;
  await click('保存');
  expect(writes).toEqual([]);
  expect(document.querySelector('.ant-modal')?.textContent).toContain(stale);
  await click('清除失效联动');
  expect(modal().textContent).not.toContain(stale);
  status = 200;
  await click('保存');
  expect(writes).toEqual([[endpoint + '/change', 'PATCH', { shortName: '简', ...emptyLinks }]]);
});
it('编辑已有指定经理的明细，调整改否提交清空经理', async () => {
  await open();
  await click('编辑明细', row('change'));
  await choose(adjust, false);
  await click('保存');
  expect(writes).toEqual([[endpoint + '/change', 'PATCH', { adjustNewHeadManager: false, newHeadManagerId: null }]]);
});

const modal = () => document.querySelector('.ant-modal')!;
async function edit(id = 'change') {
  await open();
  await click('编辑明细', row(id));
}
function delayCurrent() {
  let complete!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => (complete = resolve));
  current = () => pending;
  return async (personInChargeId: string) => act(async () => complete(Response.json({ personInChargeId })));
}
it('P2-1 两个目标的现任都不是拟任人，换目标保留角色和简称，清三项后重选', async () => {
  await start();
  await change('简称', '保留');
  await person('HRBP', 'hr');
  await both();
  await person(manager, 'boss');
  const release = delayCurrent();
  await change('目标组织', 'b');
  expect(button('保存').disabled).toBe(true);
  await release('old');
  for (const name of [transfer, adjust]) {
    expect(radio(name).checked).toBe(false);
    expect(radio(name, false).checked).toBe(false);
  }
  await click('保存');
  expect(writes).toEqual([]);
  await choose(transfer);
  await choose(adjust);
  expect(field(manager)?.textContent).not.toContain(people.boss);
  await click('保存');
  expect(writes).toEqual([
    [endpoint, 'POST', { ...post, targetOrgId: 'b', ...linked, hrbpId: 'hr', shortName: '保留' }],
  ]);
});

it.each(['edit', 'list', 'editor'])('P2-2 %s 同日 REVISION_CONFLICT 确认后必须等新的现任读取', async (entry) => {
  if (entry === 'edit') await edit();
  else {
    if (entry === 'editor') {
      await open('editor');
      await act(async () => title('a').click());
      await click('变更组织');
    } else await start();
    await both();
  }
  await change('简称', '冲突草稿');
  const url = '/api/tenant/org/organizations/' + (entry === 'edit' ? 'c' : 'a') + '?asOf=' + date;
  const count = () => reads.filter((value) => value === url).length;
  expect(count()).toBe(1);
  const release = delayCurrent();
  conflict = true;
  status = 409;
  await click('保存');
  expect(button('保存').disabled).toBe(true);
  expect(reads.filter((value) => value === detail)).toHaveLength(2);
  const before = count();
  await click('已核对差异，继续编辑');
  expect(button('保存').disabled).toBe(true);
  expect(count()).toBe(before + 1);
  expect(writes).toHaveLength(1);
  await release('next');
  expect(radio(transfer).disabled).toBe(true);
  if (entry === 'edit') await click('清除失效联动');
  status = 200;
  await click('保存');
  expect(revisions).toEqual(['1', '2']);
  const target = entry === 'editor' ? { ...post, entry: 'editor.change' } : post;
  const body = entry === 'edit' ? emptyLinks : { ...target, personInChargeId: 'next' };
  expect(writes[1]?.[2]).toEqual({ ...body, shortName: '冲突草稿' });
});

it('P2-3a 失效联动无编辑权不能静默清除', async () => {
  readonly.add('orgItems.transferOldHeadSubordinates');
  current = async () => Response.json({ personInChargeId: 'next' });
  await edit();
  await change('简称', '简');
  await click('保存');
  expect(writes).toEqual([]);
  expect(modal().textContent).toContain(stale);
  expect(modal().textContent).toContain('无权编辑负责人联动');
  expect(button('清除失效联动')?.disabled).not.toBe(false);
});
it.each(['change', 'd'])('P2-3b 暂存 %s 两项未填允许仅改简称', async (id) => {
  saved = { ...emptyLinks, isStaged: true };
  await edit(id);
  await change('简称', '暂存');
  await click('保存');
  expect(writes).toEqual([[endpoint + '/' + id, 'PATCH', { shortName: '暂存' }]]);
});
it('P2-3b 暂存行不拦已是现任，调整选否仍清除指定上级', async () => {
  saved = { isStaged: true };
  current = async () => Response.json({ personInChargeId: 'next' });
  await edit();
  expect(modal().textContent).not.toContain(stale);
  await choose(adjust, false);
  await click('保存');
  expect(writes).toEqual([[endpoint + '/change', 'PATCH', { adjustNewHeadManager: false, newHeadManagerId: null }]]);
});
it.each([null, 'boss'])('P2-4a 上级被裁剪（原值 %s），调整由是改否一律阻止', async (value) => {
  hidden.add('orgItems.newHeadManagerId');
  saved = { newHeadManagerId: value };
  await edit();
  expect(field(manager)).toBeUndefined();
  await choose(adjust, false);
  await click('保存');
  expect(writes).toEqual([]);
  expect(modal().textContent).toContain('看不到新负责人上级，不能改为否');
});
it.each(['old', null] as const)('P2-4b 联动可见只读且全空，负责人改为 %s 无需改联动', async (value) => {
  for (const key of Object.keys(emptyLinks)) readonly.add('orgItems.' + key);
  saved = emptyLinks;
  await edit();
  await person('负责人', value);
  await click('保存');
  expect(writes).toEqual([[endpoint + '/change', 'PATCH', { personInChargeId: value }]]);
});
it.each(['old', null] as const)('P2-4b 联动裁剪，负责人改为 %s 不能推断原值为空', async (value) => {
  saved = emptyLinks;
  hidden.add('orgItems.newHeadManagerId');
  await edit();
  await person('负责人', value);
  await click('保存');
  expect(writes).toEqual([]);
  expect(modal().textContent).toContain('无权编辑负责人联动');
});
it('P2-4c 仅上级可编辑，候选 403 有提示且不指定上级仍可保存简称', async () => {
  for (const key of [
    'personInChargeId',
    'hrbpId',
    'shopOwnerId',
    'orgItems.transferOldHeadSubordinates',
    'orgItems.adjustNewHeadManager',
  ])
    readonly.add(key);
  candidatesDenied = true;
  saved = { newHeadManagerId: null };
  await edit();
  await act(async () => {
    field(manager)!
      .querySelector('.ant-select-selector')!
      .dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  expect(document.body.textContent).toContain('候选人员加载失败或无权限');
  expect(reads.filter((url) => url.includes('person-candidates'))).toHaveLength(1);
  await change('简称', '简');
  await click('保存');
  expect(writes).toEqual([[endpoint + '/change', 'PATCH', { shortName: '简' }]]);
});

it.each(['change', 'd'])('P2-5 %s 无生效日查看权，仅清 HRBP 不动负责人', async (id) => {
  hidden.add('effectiveDate');
  await edit(id);
  expect(modal().querySelector('.ant-select')).toBeNull();
  for (const label of [transfer, adjust]) expect(field(label)?.querySelector('input:not(:disabled)')).toBeNull();
  await click('清空HRBP');
  await click('保存');
  expect(writes).toEqual([[endpoint + '/' + id, 'PATCH', { hrbpId: null }]]);
  expect(reads.some((url) => url.includes('person-candidates'))).toBe(false);
});
it.each([true, false])('P2-5 无生效日查看权，清负责人按联动编辑权处理，允许=%s', async (allowed) => {
  hidden.add('effectiveDate');
  if (!allowed) readonly.add('orgItems.adjustNewHeadManager');
  await edit();
  await click('清空负责人');
  await click('保存');
  expect(reads.some((url) => url.includes('person-candidates'))).toBe(false);
  if (allowed) expect(writes).toEqual([[endpoint + '/change', 'PATCH', { personInChargeId: null, ...emptyLinks }]]);
  else {
    expect(writes).toEqual([]);
    expect(modal().textContent).toContain('无权编辑负责人联动');
  }
});
it.each(['新建组织', '变更组织'])('P2-5 列表%s无生效日不能选人或单改联动', async (action) => {
  hidden.add('effectiveDate');
  await start(action);
  expect(modal().querySelector('.ant-select')).toBeNull();
  for (const label of ['负责人', 'HRBP', transfer, adjust])
    expect(field(label)?.querySelector('.readonly-field')).toBeTruthy();
  expect(reads.some((url) => url.includes('person-candidates'))).toBe(false);
});
it('P2-6 申请详情停用分表保留两列与占位', async () => {
  await open('detail');
  const tr = row('stop');
  const headers = [...tr.closest('table')!.querySelectorAll('thead th')].map((el) => el.textContent);
  for (const label of ['负责人', 'HRBP']) {
    expect(headers).toContain(label);
    expect(tr.cells[headers.indexOf(label)]?.textContent).toBe('--');
  }
});

it('P2-3a 负责人只读也能明确清除有编辑权的失效联动', async () => {
  readonly.add('personInChargeId');
  current = async () => Response.json({ personInChargeId: 'next' });
  await edit();
  await change('简称', '简');
  await click('保存');
  expect(writes).toEqual([]);
  await click('清除失效联动');
  expect(modal().textContent).not.toContain(stale);
  await click('保存');
  expect(writes).toEqual([[endpoint + '/change', 'PATCH', { shortName: '简', ...emptyLinks }]]);
});
it('P2-5 编辑器无日期，已填的负责人可清空，可见只读且为空的经理不发', async () => {
  hidden.add('effectiveDate');
  readonly.add('orgItems.newHeadManagerId');
  saved = { newHeadManagerId: null };
  await open('editor');
  await act(async () => title('c').click());
  await click('编辑明细');
  await click('清空负责人');
  await click('保存');
  expect(writes).toEqual([
    [
      endpoint + '/change',
      'PATCH',
      {
        personInChargeId: null,
        transferOldHeadSubordinates: null,
        adjustNewHeadManager: null,
      },
    ],
  ]);
  expect(reads.some((url) => url.includes('person-candidates'))).toBe(false);
});
it('P2-5 编辑器无日期新建下级和变更均只读，不查询候选', async () => {
  hidden.add('effectiveDate');
  await open('editor');
  await act(async () => title('a').click());
  for (const action of ['新建下级组织', '变更组织']) {
    await click(action);
    expect(modal().querySelector('.ant-select')).toBeNull();
    for (const label of ['负责人', 'HRBP', transfer, adjust])
      expect(field(label)?.querySelector('.readonly-field')).toBeTruthy();
    await click('取消');
  }
  expect(reads.some((url) => url.includes('person-candidates'))).toBe(false);
});

const rename = { shortName: '改简称' };
const replaceHead = { personInChargeId: 'hr' };
const restoreHead = { personInChargeId: 'old' };
const removeHead = { personInChargeId: null };
const removeAll = { ...removeHead, ...emptyLinks };
const operations = ['只改简称', '换人', '选回现任', '清空'] as const;
// 每行后四格依次是四种操作的精确 PATCH，null 表示必须零写入。可编辑组刻意留两项未填。
const matrix = [
  ['正式', '可编辑', null, null, restoreHead, removeAll],
  ['正式', '只读为空', rename, null, restoreHead, removeHead],
  ['正式', '只读有值', rename, null, null, null],
  ['正式', '不可见', rename, null, null, null],
  ['暂存', '可编辑', rename, replaceHead, restoreHead, removeAll],
  ['暂存', '只读为空', rename, replaceHead, restoreHead, removeHead],
  ['暂存', '只读有值', rename, replaceHead, restoreHead, removeHead],
  ['暂存', '不可见', rename, replaceHead, restoreHead, removeHead],
  ['状态裁剪', '可编辑', rename, replaceHead, restoreHead, removeAll],
  ['状态裁剪', '只读为空', rename, replaceHead, restoreHead, removeHead],
  ['状态裁剪', '只读有值', rename, replaceHead, restoreHead, removeHead],
  ['状态裁剪', '不可见', rename, replaceHead, restoreHead, removeHead],
] as const;
const combinations = matrix.flatMap(([stage, access, ...expected]) =>
  operations.map((action, index) => ({ stage, access, action, patch: expected[index] })),
);
it.each(combinations)('R2 P2-1 $stage / $access / $action', async ({ stage, access, action, patch }) => {
  saved = { isStaged: stage !== '正式' };
  if (stage === '状态裁剪') hidden.add('orgItems.isStaged');
  if (access === '可编辑' || access === '只读为空') Object.assign(saved, emptyLinks);
  if (access !== '可编辑') {
    const denied = access === '不可见' ? hidden : readonly;
    for (const key of Object.keys(emptyLinks)) denied.add('orgItems.' + key);
  }
  const form = await openEditForm('list');
  if (action === '只改简称') await change('简称', rename.shortName);
  else await person('负责人', ({ 换人: 'hr', 选回现任: 'old', 清空: null } as const)[action]);
  await click('保存');
  if (patch === null) {
    expect(writes).toEqual([]);
    if (access === '可编辑') {
      for (const key of ['transferOldHeadSubordinates', 'adjustNewHeadManager'])
        expect(form.getFieldError(key)).toEqual(['负责人变化时，请选择是或否']);
    } else expect(form.getFieldError('personInChargeId')).toEqual(['无权编辑负责人联动，请联系管理员']);
  } else expect(writes).toEqual([[endpoint + '/change', 'PATCH', patch]]);
});

it('R2 P2-1 状态裁剪仍可清除失效联动，未清时展示服务端 400', async () => {
  hidden.add('orgItems.isStaged');
  current = async () => Response.json({ personInChargeId: 'next' });
  await edit();
  await change('简称', rename.shortName);
  expect(modal().textContent).toContain(stale);
  status = 400;
  await click('保存');
  expect(writes).toEqual([[endpoint + '/change', 'PATCH', rename]]);
  expect(modal().textContent).toContain('联动拒绝400');
  await click('清除失效联动');
  expect(modal().textContent).not.toContain(stale);
  status = 200;
  await click('保存');
  expect(writes[1]).toEqual([endpoint + '/change', 'PATCH', { ...rename, ...emptyLinks }]);
  expect(revisions).toEqual(['1', '1']);
  expect(draft()).toBeUndefined();
});

it.each([true, false, undefined])('R2 P2-1 状态 %s 仍禁止绕过上级权限从是改否', async (isStaged) => {
  saved = { isStaged };
  hidden.add('orgItems.newHeadManagerId');
  await edit();
  await choose(adjust, false);
  await click('保存');
  expect(writes).toEqual([]);
  expect(modal().textContent).toContain('看不到新负责人上级，不能改为否');
});

const draft = () => store.get(JSON.stringify([session.tenantId, session.identityKey, endpoint]));
async function openEditForm(view: string) {
  await open(view);
  if (view === 'editor') await act(async () => title('c').click());
  const forms = vi.spyOn(Form, 'useForm');
  try {
    await click('编辑明细', view === 'editor' ? document : row('change'));
    const result = forms.mock.results.at(-1);
    if (result?.type !== 'return') throw new Error('未取得编辑明细表单');
    return result.value[0];
  } finally {
    forms.mockRestore();
  }
}

const conflictName = { shortName: '冲突草稿' };
const latestRoles = { ...roles, hrbpId: 'old', personInChargeId: 'boss', newHeadManagerId: 'hr' };
async function loseDate() {
  await change('简称', conflictName.shortName);
  conflict = true;
  status = 409;
  saved = latestRoles;
  hidden.add('effectiveDate');
  await click('保存');
  expect(draft()?.status).toBe('conflict');
  expect(draft()?.latest?.values.effectiveDate).toBeUndefined();
}

it.each(['list', 'editor'])('R2 P2-2 %s 日期裁剪丢弃换人和联动，恢复日期也不复活', async (view) => {
  const form = await openEditForm(view);
  await person('HRBP', 'boss');
  await person('负责人', 'hr');
  await choose(transfer, false);
  await choose(adjust, false);
  await loseDate();
  const first = {
    ...conflictName,
    hrbpId: 'boss',
    personInChargeId: 'hr',
    transferOldHeadSubordinates: false,
    adjustNewHeadManager: false,
    newHeadManagerId: null,
  };
  expect(writes).toEqual([[endpoint + '/change', 'PATCH', first]]);
  const { isStaged, ...latest } = latestRoles;
  expect(draft()?.latest?.values.isStaged).toBe(isStaged);
  const beforeConfirm = draft();
  const refill = form.getFieldsValue(true);
  await click('已核对差异，继续编辑');
  expect(beforeConfirm?.values).toMatchObject({ ...latest, ...conflictName });
  expect(beforeConfirm?.editedFields).toEqual(['shortName']);
  expect(refill).toMatchObject({ ...latest, ...conflictName });
  expect(field('HRBP')?.textContent).toContain(people.old);
  expect(field('负责人')?.textContent).toContain(people.boss);
  expect(modal().querySelector('.ant-select')).toBeNull();
  expect(form.getFieldsValue(true)).toMatchObject({ ...latest, ...conflictName });
  hidden.delete('effectiveDate');
  await click('保存');
  expect(writes[1]).toEqual([endpoint + '/change', 'PATCH', conflictName]);
  await click('已核对差异，继续编辑');
  expect(field('HRBP')?.textContent).toContain(people.old);
  expect(field('负责人')?.textContent).toContain(people.boss);
  expect(draft()?.values).toMatchObject({ ...latest, ...conflictName });
  expect(radio(transfer).checked).toBe(true);
  expect(radio(adjust).checked).toBe(true);
  status = 200;
  await click('保存');
  expect(revisions).toEqual(['1', '2', '3']);
  expect(writes[2]).toEqual([endpoint + '/change', 'PATCH', conflictName]);
});

it.each(['list', 'editor'])('R2 P2-2 %s 日期裁剪仍保留清空两人和简称', async (view) => {
  const form = await openEditForm(view);
  await person('HRBP', null);
  await person('负责人', null);
  await loseDate();
  await click('已核对差异，继续编辑');
  const cleared = { ...conflictName, hrbpId: null, personInChargeId: null };
  expect(draft()?.values).toMatchObject(cleared);
  expect(form.getFieldsValue(true)).toMatchObject(cleared);
  expect(field('HRBP')?.textContent).not.toContain(people.old);
  expect(field('负责人')?.textContent).not.toContain(people.boss);
  status = 200;
  await click('保存');
  expect(writes).toEqual(Array(2).fill([endpoint + '/change', 'PATCH', { ...cleared, ...emptyLinks }]));
});

it('R2 P2-2 只换 HRBP，重读裁剪日期后立即恢复可见也不复活旧草稿', async () => {
  const form = await openEditForm('list');
  await person('HRBP', 'boss');
  await change('简称', conflictName.shortName);
  conflict = true;
  status = 409;
  hidden.add('effectiveDate');
  await click('保存');
  hidden.delete('effectiveDate');
  await click('重读最新版本');
  await click('已核对差异，继续编辑');
  expect(writes).toEqual([[endpoint + '/change', 'PATCH', { ...conflictName, hrbpId: 'boss' }]]);
  expect(form.getFieldValue('hrbpId')).toBe('hr');
  expect(draft()?.editedFields).toEqual(['shortName']);
  expect(field('HRBP')?.textContent).toContain(people.hr);
  status = 200;
  await click('保存');
  expect(writes[1]).toEqual([endpoint + '/change', 'PATCH', conflictName]);
});

it('R2 P2-2 重读裁剪角色字段时，已换人员和联动不随简称提交', async () => {
  const form = await openEditForm('editor');
  await person('HRBP', 'boss');
  await person('负责人', 'hr');
  await choose(transfer, false);
  await change('简称', conflictName.shortName);
  conflict = true;
  status = 409;
  for (const key of ['hrbpId', 'personInChargeId']) hidden.add('orgItems.' + key);
  await click('保存');
  await click('已核对差异，继续编辑');
  expect(writes[0]?.[2]).toEqual({
    ...conflictName,
    hrbpId: 'boss',
    personInChargeId: 'hr',
    transferOldHeadSubordinates: false,
  });
  expect(draft()?.editedFields).toEqual(['shortName']);
  for (const key of ['personInChargeId', 'hrbpId']) expect(form.getFieldValue(key)).toBeUndefined();
  for (const label of ['负责人', 'HRBP', transfer, adjust, manager]) expect(field(label)).toBeUndefined();
  status = 200;
  await click('保存');
  expect(writes[1]).toEqual([endpoint + '/change', 'PATCH', conflictName]);
});
