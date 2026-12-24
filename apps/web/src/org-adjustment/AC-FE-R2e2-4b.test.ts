// @vitest-environment happy-dom
import { App as AntApp } from 'antd';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionProvider } from '../foundation/Session.js';
import { AdjustmentPage } from './AdjustmentPage.js';
import { ORG_ADJUSTMENT_SECTION_FIELDS } from '@italent/domain';
import { collection, path } from './model.js';

const { hidden, readonly, ensure } = vi.hoisted(() => ({
  ensure: async () => undefined,
  hidden: new Set<string>(),
  readonly: new Set<string>(),
}));
vi.mock('../foundation/Permissions.js', async (original) => ({
  ...(await original<object>()),
  usePermissions: (object: string) => ({
    ensure,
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
let status: number;
let conflict: boolean;
let count: number | undefined;
let revised: Record<string, unknown>;
let resultType: string;
beforeEach(() => {
  hidden.clear();
  readonly.clear();
  status = 200;
  count = 4;
  conflict = false;
  revised = {};
  resultType = '';
  reads = [];
  writes = [];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.body.appendChild(document.createElement('div')));
  let revision = 1;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method !== 'GET') {
      writes.push([url, init.method, new Headers(init.headers).get('if-match'), JSON.parse(String(init.body))]);
      if (!status) throw new TypeError('offline');
      if (status !== 200) {
        if (conflict) revision++;
        const code = {
          400: 'VALIDATION_FAILED',
          403: 'FORBIDDEN',
          404: 'NOT_FOUND',
          409: conflict ? 'REVISION_CONFLICT' : 'CONFLICT',
          413: 'PAYLOAD_TOO_LARGE',
        }[status];
        const message = status === 409 && !conflict ? '职位明细已被引用' : '合成拒绝' + status;
        return Response.json({ error: { code, message } }, { status });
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
    if (url === detail)
      return Response.json({
        id: 'positions',
        revision,
        createdBy: 'writer',
        approvalStatus: 0,
        approvalInstanceId: null,
        contentView: { mode: 'live' },
        effectiveDate: hidden.has('effectiveDate') ? undefined : date,
        sections: { org: { count: 1 }, position: count === undefined ? undefined : { count, hiddenRowCount: 57 } },
      });
    if (url === list) {
      const rows = [
        { id: 'add', adjustType: 1, name: '甲', orgId: { itemRef: 'ref' }, postId: 'post' },
        { ...original, ...(revision > 1 && revised) },
        { id: 'stop', adjustType: 3, targetPositionId: 'b', baseVersionId: 'oldVersion' },
        { id: 'copy', adjustType: 4, sourcePositionId: 'a', baseVersionId: 'v', orgId: { itemRef: 'missing-ref' } },
      ];
      const items = rows.map((row) =>
        Object.fromEntries(Object.entries(row).filter(([key]) => !hidden.has('positionItems.' + key))),
      );
      return Response.json({ items, hiddenRowCount: 57, section: 'position', adjustmentId: 'positions' });
    }
    if (url === detail + '/items/org')
      return Response.json({ items: [{ id: 'ref', adjustType: 1, name: '本单组织' }] });
    if (url === detail + '/preview') return Response.json({ roots });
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
async function edit() {
  await open();
  await click('编辑明细', row('change'));
}
it('A1 四种新增的精确体与组织引用，停用只选目标', async () => {
  await open('org');
  expect(reads).not.toContain(list);
  await click(view);
  await click('新建职位');
  await change('职位名称', '合成职位');
  await change('所属组织', 'ref');
  await pick('职务', 'post');
  await click('保存');
  await click('变更职位');
  await pick('目标职位', 'a');
  await change('职位名称', '变更后');
  await pick('上级职位', 'b');
  await click('保存');
  await click('停用职位');
  expect([...document.querySelectorAll('.ant-modal label')].map((x) => x.textContent)).toEqual(['目标职位']);
  await pick('目标职位', 'b');
  await click('保存');
  await click('复制职位');
  await pick('源职位', 'a');
  await change('所属组织', 'old');
  await click('保存');
  expect(writes).toEqual([
    [endpoint, 'POST', '1', { adjustType: 1, name: '合成职位', postId: 'post', orgItemId: 'ref' }],
    [endpoint, 'POST', '2', { adjustType: 2, targetPositionId: 'a', name: '变更后', parentPositionId: 'b' }],
    [endpoint, 'POST', '3', { adjustType: 3, targetPositionId: 'b' }],
    [endpoint, 'POST', '4', { adjustType: 4, sourcePositionId: 'a', orgId: 'old' }],
  ]);
  expect(reads.filter((url) => url.startsWith('/api/tenant/job/')).every((url) => url.includes('asOf=' + date))).toBe(
    true,
  );
});
it('A2 编辑只发改动，明确清空上级，停用行不可编辑，新建行无基线', async () => {
  await edit();
  expect(button('编辑明细', row('stop'))).toBeUndefined();
  expect(button('单行刷新基线', row('add'))).toBeUndefined();
  for (const id of ['change', 'copy', 'stop']) expect(button('单行刷新基线', row(id))).toBeDefined();
  await change('职位名称', '改名');
  await click('保存');
  await click('编辑明细', row('change'));
  await click('改为无上级');
  await click('保存');
  expect(writes).toEqual([
    [endpoint + '/change', 'PATCH', '1', { name: '改名' }],
    [endpoint + '/change', 'PATCH', '2', { parentPositionId: null }],
  ]);
});
it('A2 本单组织引用未改，保存不发请求', async () => {
  await open();
  await click('编辑明细', row('add'));
  expect(organization().value).toBe('ref');
  await click('保存');
  expect(writes).toEqual([]);
});
it.each(['职位名称', '职务', '所属组织'])('A2 禁止清空已有的%s', async (label) => {
  await edit();
  if (label === '职务') await pick(label, null);
  else await change(label, '');
  await change(label === '职位名称' ? '所属组织' : '职位名称', label === '职位名称' ? 'ref' : '新名称');
  await click('保存');
  expect(writes).toEqual([]);
});
it.each([null, undefined])('A3 冲突重读合并，裁剪上级或空值 %s 均不补发', async (parentPositionId) => {
  await edit();
  revised = { name: '别人修改', orgId: { itemRef: 'ref' }, postId: 'other', parentPositionId };
  status = 409;
  conflict = true;
  await change('职位名称', '我的输入');
  await click('保存');
  expect(reads.filter((url) => url === list).length).toBeGreaterThan(1);
  expect(reads).not.toContain(detail + '/items/org');
  await click('已核对差异，继续编辑');
  expect(nameInput().value).toBe('我的输入');
  expect(organization().value).toBe('ref');
  expect(field('职务')?.textContent).toContain('新职务');
  status = 200;
  if (parentPositionId === null) await click('改为无上级');
  await click('保存');
  const body = parentPositionId === null ? { name: '我的输入', parentPositionId: null } : { name: '我的输入' };
  expect(writes[1]).toEqual([endpoint + '/change', 'PATCH', '2', body]);
});
it('A3 重读缺少用户已改过的名称仍保留用户输入', async () => {
  await edit();
  revised = { name: undefined };
  status = 409;
  conflict = true;
  await change('职位名称', '保留输入');
  await click('保存');
  await click('已核对差异，继续编辑');
  expect(nameInput().value).toBe('保留输入');
  status = 200;
  await click('保存');
  expect(writes[1]).toEqual([endpoint + '/change', 'PATCH', '2', { name: '保留输入' }]);
});
it.each(['position', 'org'])('A3 %s 未知命令跨分区互锁，错类型不解锁，按原类型回查', async (section) => {
  await open(section);
  status = 0;
  const position = section === 'position';
  const id = position ? 'copy' : 'ref';
  await click('单行刷新基线', row(id));
  await click(position ? org : view);
  const action = position ? '新建组织' : '新建职位';
  expect(button(action).disabled).toBe(true);
  const type = (s: string) => 'POST ' + collection + '/:id/items/' + s + '/:id/rebase';
  resultType = type(position ? 'org' : 'position');
  await click('查询结果');
  expect(button(action).disabled).toBe(true);
  resultType = type(section);
  await click('查询结果');
  expect(button(action).disabled).toBe(false);
  expect(writes).toEqual([[detail + '/items/' + section + '/' + id + '/rebase', 'POST', '1', {}]]);
});
it.each(['目标职位', '源职位'])('A4 更换%s、重开、换动作均清空其他输入', async (label) => {
  await open();
  const action = label === '目标职位' ? '变更职位' : '复制职位';
  const fill = async () => {
    await change('职位名称', '不能带入');
    await change('所属组织', 'ref');
    await pick('职务', 'post');
    await pick('上级职位', 'a');
  };
  const empty = () => {
    expect(nameInput().value).toBe('');
    expect(organization().value).toBe('');
    expect(field('职务')?.querySelector('.ant-select-selection-item')).toBeNull();
    expect(field('上级职位')?.querySelector('.ant-select-selection-item')).toBeNull();
  };
  await click(action);
  await pick(label, 'a');
  await fill();
  await pick(label, 'b');
  empty();
  for (const next of [action, '新建职位']) {
    await fill();
    await click('取消');
    await click(next);
    empty();
  }
});
it('A5 隐藏、只读及职位对象字段权取交集，不能把裁剪值作为空值发回', async () => {
  hidden.add('positionItems.postId');
  readonly.add('parents');
  readonly.add('positionItems.orgId');
  await edit();
  expect(row('change').textContent).not.toContain('合成职务');
  expect(field('职务')).toBeUndefined();
  expect(field('上级职位')?.querySelector('input')).toBeNull();
  expect(field('所属组织')?.querySelector('select')).toBeNull();
  await change('职位名称', '改名称');
  await click('保存');
  expect(writes).toEqual([[endpoint + '/change', 'PATCH', '1', { name: '改名称' }]]);
});
it.each(['postId', 'positionItems.name', 'positionItems.adjustType'])(
  'A5 必填无编辑权 %s 提示并阻止提交',
  async (key) => {
    readonly.add(key);
    await open();
    await click('新建职位');
    expect(button('保存').disabled).toBe(true);
    expect(document.body.textContent).toContain('无权');
    expect(writes).toEqual([]);
  },
);
it('A5 生效日不可见不发候选和名称请求', async () => {
  hidden.add('effectiveDate');
  await open();
  await click('复制职位');
  expect(document.body.textContent).toContain('原单生效日无权查看');
  expect(reads.filter((url) => /\/job\/|\/org\/organizations\//.test(url))).toEqual([]);
});
it('A5 无分区可见字段，直达也不请求职位', async () => {
  ORG_ADJUSTMENT_SECTION_FIELDS.positionItems.forEach((k) => hidden.add(k));
  await open();
  expect(button(view)).toBeUndefined();
  expect(reads).not.toContain(list);
});
it.each([undefined, 0, 4])('A6 详情按 count=%s 加载且不显示操作，引用隐藏不露 ID', async (n) => {
  count = n;
  await open('detail');
  expect(reads.filter((url) => url === list)).toHaveLength(n ? 1 : 0);
  if (!n) return;
  const region = document.querySelector('[aria-label="职位调整明细"]')!;
  expect([...region.querySelectorAll('th')].map((el) => el.textContent)).toEqual([
    '调整类型',
    '目标职位',
    '源职位',
    '所属组织',
    '职位名称',
    '职务',
    '上级职位',
    '执行结果',
    '原因',
  ]);
  expect(row('add').textContent).toContain('本单组织');
  expect(row('copy').textContent).toContain('（不在可见范围）');
  expect(row('change').textContent).toContain('合成甲');
  expect(row('change').textContent).toContain('失败合成失败');
  expect(region.textContent).not.toMatch(/missing-ref|57/);
});
it.each([400, 403, 404, 409, 413])('A6 删除拒绝 %s 保留列表，原样显示消息', async (code) => {
  await open();
  status = code;
  await click('删除', row('change'));
  expect(writes).toEqual([]);
  await click('确认删除');
  expect(writes).toEqual([[endpoint + '/change', 'DELETE', '1', {}]]);
  expect(document.body.textContent).toContain(code === 409 ? '职位明细已被引用' : '合成拒绝' + code);
  expect(row('change').textContent).toContain('旧名');
});
