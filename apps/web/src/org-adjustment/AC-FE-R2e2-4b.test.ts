// @vitest-environment happy-dom
import { App as AntApp } from 'antd';
import { act, createElement as h, Profiler } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useNavigate } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionProvider } from '../foundation/Session.js';
import { store } from './commands.js';
import { AdjustmentPage } from './AdjustmentPage.js';
import { ORG_ADJUSTMENT_SECTION_FIELDS } from '@italent/domain';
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
let status: number;
let count: number | undefined;
let resultType: string;
let conflict: boolean;
const changedDate = '2032-07-15';
const thirdDate = '2032-08-26';
let advance: () => void;
let advanceAfterWrite: boolean;
beforeEach(() => {
  session.identityKey = crypto.randomUUID();
  hidden.clear();
  revoked.clear();
  conflict = false;
  readonly.clear();
  status = 200;
  count = 4;
  resultType = '';
  reads = [];
  writes = [];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.body.appendChild(document.createElement('div')));
  let revision = 1;
  let effectiveDate = date;
  advanceAfterWrite = false;
  advance = () => {
    revision += 1;
    effectiveDate = revision === 2 ? changedDate : thirdDate;
  };
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method !== 'GET') {
      writes.push([url, init.method, new Headers(init.headers).get('if-match'), JSON.parse(String(init.body))]);
      if (conflict) {
        advance();
        return Response.json({ error: { code: 'REVISION_CONFLICT', message: '合成版本冲突' } }, { status: 409 });
      }
      if (!status) throw new TypeError('offline');
      if (status !== 200) {
        const code = {
          400: 'VALIDATION_FAILED',
          403: 'FORBIDDEN',
          404: 'NOT_FOUND',
          409: 'CONFLICT',
          413: 'PAYLOAD_TOO_LARGE',
        }[status];
        const message = status === 409 ? '职位明细已被引用' : '合成拒绝' + status;
        return Response.json({ error: { code, message } }, { status });
      }
      const id = url.split('/').at(-1);
      const saved = ++revision;
      if (advanceAfterWrite) advance();
      if (url === detail || url.endsWith('/submit') || url.endsWith('/void'))
        return Response.json({ id: 'positions', revision: saved });
      return Response.json({ adjustmentId: 'positions', revision: saved, items: [{ id }] });
    }
    reads.push(url);
    if (url.includes('/commands/'))
      return Response.json({
        commandId: url.split('/').at(-2),
        commandType: resultType,
        status: 'succeeded',
        businessId: null,
        revision: (revision = Number(writes.at(-1)?.[2]) + 1),
        httpStatus: 200,
      });
    if (url === collection + '/other')
      return Response.json({
        id: 'other',
        subject: '另一申请',
        revision: 1,
        contentView: { mode: 'live' },
        sections: {},
      });
    if (url === collection + '/other/preview') return Response.json({ roots: [] });
    if (url === detail)
      return Response.json({
        id: 'positions',
        revision,
        createdBy: 'writer',
        subject: '合成申请' + revision,
        content: '申请内容第' + revision + '版',
        approvalSubjectOrgId: 'old',
        approvalSubjectOrgName: '原组织',
        adjustmentRange: [{ orgId: 'old', name: '原组织' }],
        approvalStatus: 0,
        approvalInstanceId: null,
        contentView: { mode: 'live' },
        effectiveDate: hidden.has('effectiveDate') ? undefined : effectiveDate,
        sections: { org: { count: 1 }, position: count === undefined ? undefined : { count, hiddenRowCount: 57 } },
      });
    if (url === list) {
      const rows = [
        { id: 'add', adjustType: 1, name: '甲', orgId: { itemRef: 'ref' }, postId: 'post' },
        revision === 1 ? original : { ...original, name: '他人职位' + revision },
        { id: 'stop', adjustType: 3, targetPositionId: 'b', baseVersionId: 'oldVersion' },
        { id: 'copy', adjustType: 4, sourcePositionId: 'a', baseVersionId: 'v', orgId: { itemRef: 'missing-ref' } },
      ];
      const items = rows.map((row) =>
        Object.fromEntries(Object.entries(row).filter(([key]) => !hidden.has('positionItems.' + key))),
      );
      return Response.json({ items, hiddenRowCount: 57, section: 'position', adjustmentId: 'positions' });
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
it('职位行按类型和基线依次提供编辑、删除、单行刷新', async () => {
  await open();
  const actions = {
    add: ['编辑明细', '删除'],
    change: ['编辑明细', '删除', '单行刷新基线'],
    stop: ['删除', '单行刷新基线'],
    copy: ['编辑明细', '删除', '单行刷新基线'],
  };
  for (const [id, expected] of Object.entries(actions)) {
    expect([...row(id).querySelectorAll('button')].map((b) => b.textContent?.replace(/\s/g, ''))).toEqual(expected);
  }
});
it('A3 新建职位结果未知，回到组织页仍锁定，确认命令类型后才解锁', async () => {
  await open();
  await click('新建职位');
  await change('所属组织', 'old');
  await change('职位名称', '合成职位');
  await pick('职务', 'post');
  status = 0;
  await click('保存');
  await click('取消');
  await click(org);
  expect(button('新建组织').disabled).toBe(true);
  resultType = 'POST ' + collection + '/:id/org-items';
  await click('查询结果');
  expect(button('新建组织').disabled).toBe(true);
  resultType = 'POST ' + collection + '/:id/position-items';
  await click('查询结果');
  expect(button('新建组织').disabled).toBe(false);
  expect(writes).toHaveLength(1);
});
it.each(['position', 'org'])('A3 %s 未知命令跨分区互锁，错类型不解锁，按原类型回查', async (section) => {
  await open(section);
  status = 0;
  const position = section === 'position';
  const id = position ? 'copy' : 'ref';
  await click('删除', row(id));
  await click('确认删除');
  await click(position ? org : view);
  const action = position ? '新建组织' : '新建职位';
  expect(button(action).disabled).toBe(true);
  const type = (s: string) => 'DELETE ' + collection + '/:id/' + s + '-items/:id';
  resultType = type(position ? 'org' : 'position');
  await click('查询结果');
  expect(button(action).disabled).toBe(true);
  resultType = type(section);
  await click('查询结果');
  expect(button(action).disabled).toBe(false);
  expect(writes).toEqual([[detail + '/' + section + '-items/' + id, 'DELETE', '1', {}]]);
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
  await open();
  await click('变更职位');
  await pick('目标职位', 'a');
  expect(row('change').cells[5]?.textContent).toBe('--');
  expect(row('change').textContent).not.toContain('合成职务');
  expect(field('职务')).toBeUndefined();
  expect(field('上级职位')?.querySelector('input')).toBeNull();
  expect(field('所属组织')?.querySelector('select')).toBeNull();
  await change('职位名称', '改名称');
  await click('保存');
  expect(writes).toEqual([[endpoint, 'POST', '1', { adjustType: 2, targetPositionId: 'a', name: '改名称' }]]);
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
  // 隔离外层申请列表的独立组织树筛选器，保留职位分区全部字段。
  hidden.add('approvalSubjectOrgId');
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
  expect([...region.querySelectorAll('thead th')].map((el) => el.textContent)).toEqual([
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

it('A5 职位对象名称不可见时，删除确认框也不披露职位名', async () => {
  hidden.add('name');
  await open();
  expect(row('change').cells[4]?.textContent).toBe('--');
  await click('删除', row('change'));
  expect(document.querySelector('.ant-modal-body')?.textContent).toBe('--');
  await click('确认删除');
  expect(writes).toEqual([[endpoint + '/change', 'DELETE', '1', {}]]);
  expect(reads.filter((url) => url === list)).toHaveLength(2);
});
it('A4 被拒后改选目标，再提交不带上一目标的字段', async () => {
  await open();
  await click('变更职位');
  await pick('目标职位', 'a');
  await change('职位名称', '旧草稿');
  await change('所属组织', 'ref');
  await pick('上级职位', 'b');
  await pick('职务', 'post');
  status = 400;
  await click('保存');
  expect(document.body.textContent).toContain('合成拒绝400');
  await pick('目标职位', 'b');
  await change('职位名称', '更换后');
  status = 200;
  await click('保存');
  expect(writes[1]).toEqual([endpoint, 'POST', '1', { adjustType: 2, targetPositionId: 'b', name: '更换后' }]);
});

const actions = ['新建职位', '变更职位', '停用职位', '复制职位'];
const rowIds = ['add', 'change', 'stop', 'copy'];
const revokedCases = [
  { permission: 'startDate', blocked: ['add', 'copy'] },
  { permission: 'effectiveDate', blocked: ['change', 'stop'] },
  { permission: 'enabled', blocked: ['stop'] },
  { permission: 'create', blocked: ['add', 'copy'] },
  { permission: 'update', blocked: ['change', 'stop'] },
];

async function removeItem(id: string) {
  await click('删除', row(id));
  await click('确认删除');
}

it.each(revokedCases)('P2-1 单撤职位 $permission，四个动作和四类删除分别验权', async ({ permission, blocked }) => {
  revoked.add(permission);
  await open();
  for (const [i, id] of rowIds.entries()) {
    const enabled = !blocked.includes(id);
    expect(button(actions[i]!)?.disabled === false, actions[i]).toBe(enabled);
    expect(button('删除', row(id))?.disabled === false, id).toBe(enabled);
  }
  expect(writes).toEqual([]);
  const allowed = rowIds.find((id) => !blocked.includes(id))!;
  await removeItem(allowed);
  expect(writes).toEqual([[endpoint + '/' + allowed, 'DELETE', '1', {}]]);
});
it.each([
  ['positionItems.adjustType', 'stop'],
  ['positionItems.targetPositionId', 'stop'],
  ['positionItems.sourcePositionId', 'copy'],
  ['positionItems.orgId', 'add'],
  ['name', 'change'],
  ['postId', 'add'],
  ['parents', 'change'],
  ['orgId', 'copy'],
  ['positionItems.name', 'add'],
  ['positionItems.postId', 'change'],
  ['positionItems.parentPositionId', 'change'],
])('P2-1 删除按非空旧字段 %s 验权（%s）', async (key, id) => {
  readonly.add(key);
  await open();
  expect(button('删除', row(id))?.disabled).not.toBe(false);
  if (id !== 'stop') expect(button('删除', row('stop')).disabled).toBe(false);
  expect(writes).toEqual([]);
});
it.each(['positionItems.adjustType', 'positionItems.name', 'positionItems.parentPositionId'])(
  'P2-1 删除行的 %s 已裁剪，保留服务端裁决与原文',
  async (key) => {
    hidden.add(key);
    await open();
    status = 403;
    await removeItem('change');
    expect(writes).toEqual([[endpoint + '/change', 'DELETE', '1', {}]]);
    expect(document.body.textContent).toContain('合成拒绝403');
  },
);
it.each(['startDate', 'create'])('P2-1 新建填好后单撤 %s，不能保存', async (key) => {
  await open();
  await fillPosition();
  revoked.add(key);
  await open();
  expect(button('保存')?.disabled).not.toBe(false);
  expect(writes).toEqual([]);
});
it('P2-1 删除确认中失去停用权不能发出命令', async () => {
  await open();
  await click('删除', row('stop'));
  revoked.add('enabled');
  await open();
  expect(button('确认删除')?.disabled).not.toBe(false);
  expect(writes).toEqual([]);
});

const checked = '已核对差异，继续编辑';
const confirmation = () => button(checked).closest('.ant-space-vertical')!;
async function fillPosition() {
  await click('新建职位');
  expect(nameInput().value).toBe('');
  expect(organization().value).toBe('');
  await change('职位名称', '合成新名');
  await change('所属组织', 'old');
  await pick('职务', 'post');
}
async function conflictOnDelete() {
  await open();
  conflict = true;
  await removeItem('change');
  await click(org);
  await click(view);
  conflict = false;
  expect(button('新建职位').disabled).toBe(true);
  expect(button('删除', row('change')).disabled).toBe(true);
  expect(writes).toHaveLength(1);
}
it.each(['change', 'copy'])('P2-2 删除冲突跨视图保留日期差异，确认后删除 %s 用新版本', async (id) => {
  await conflictOnDelete();
  const diff = confirmation().textContent;
  expect(diff).toContain('生效日期');
  expect(diff).toContain(date);
  expect(diff).toContain(changedDate);
  expect(diff).not.toContain('字段值无变化');
  await click(checked);
  await removeItem(id);
  expect(writes).toEqual([
    [endpoint + '/change', 'DELETE', '1', {}],
    [endpoint + '/' + id, 'DELETE', '2', {}],
  ]);
});
it('P2-2 日期不可见时只显示无法核对，核对后换行仍带新版本', async () => {
  hidden.add('effectiveDate');
  await conflictOnDelete();
  expect(confirmation().textContent).toContain('原单生效日无权查看，无法核对');
  expect(confirmation().textContent).not.toContain(date);
  expect(confirmation().textContent).not.toContain(changedDate);
  expect(confirmation().textContent).not.toContain('字段值无变化');
  await click(checked);
  await removeItem('add');
  expect(writes[1]).toEqual([endpoint + '/add', 'DELETE', '2', {}]);
});
it.each(['职位', '组织'])('P2-2 新建冲突关闭弹窗后在%s页确认，再新建只保留已确认版本和日期', async (where) => {
  await open();
  await fillPosition();
  conflict = true;
  await click('保存');
  await click('取消');
  await click(org);
  if (where === '职位') await click(view);
  expect(button(where === '职位' ? '新建职位' : '新建组织').disabled).toBe(true);
  expect(writes).toHaveLength(1);
  await click(checked);
  if (where === '组织') await click(view);
  conflict = false;
  const from = reads.length;
  await fillPosition();
  await click('保存');
  expect(writes.map((w) => w[2])).toEqual(['1', '2']);
  expect(reads.slice(from).some((url) => url.startsWith('/api/tenant/job/posts?asOf=' + changedDate))).toBe(true);
});
it('P2-2 删除冲突确认后换成新建，不沿用删除的命令上下文', async () => {
  await conflictOnDelete();
  await click(checked);
  await fillPosition();
  status = 0;
  await click('保存');
  expect(writes[1]?.slice(0, 3)).toEqual([endpoint, 'POST', '2']);
  await click('取消');
  resultType = 'POST ' + collection + '/:id/position-items';
  await click('查询结果');
  expect(button('新建职位').disabled).toBe(false);
});

function HistoryPage() {
  const navigate = useNavigate();
  return h(
    'main',
    null,
    h('button', { onClick: () => navigate(-1) }, '浏览器后退'),
    h('button', { onClick: () => navigate(path + '?id=other') }, '换申请单'),
    h(AdjustmentPage),
  );
}
async function enterFromDetail() {
  const children = h(MemoryRouter, { initialEntries: [path + '?id=positions'] }, h(HistoryPage));
  await act(async () => root.render(h(AntApp, null, h(SessionProvider, { session, children }))));
  await click('去调整');
  await click(view);
}
async function confirmDeleteConflict(id: string) {
  conflict = true;
  await removeItem(id);
  conflict = false;
  await click(checked);
}
async function createOrg() {
  await click('新建组织');
  await change('上级组织', 'old');
  await change('组织名称', '合成新组织');
  await click('保存');
}
const detailReads = () => reads.filter((url) => url === detail).length;
const orgEndpoint = detail + '/org-items';
it.each(['返回', '浏览器后退'])('R2 a 职位确认后%s，再进入换行删除使用重读版本', async (leave) => {
  await enterFromDetail();
  await confirmDeleteConflict('change');
  const before = detailReads();
  await click(leave);
  await click('去调整');
  await click(view);
  await removeItem('copy');
  expect(writes[1]).toEqual([endpoint + '/copy', 'DELETE', '2', {}]);
  expect(detailReads()).toBe(before + 2);
});
it('R2 b 职位确认第二版、组织确认第三版，切回职位候选和新增共用第三版', async () => {
  await open();
  await confirmDeleteConflict('change');
  await click(org);
  await confirmDeleteConflict('ref');
  const start = reads.length;
  await click(view);
  await fillPosition();
  await click('保存');
  expect(writes.map((w) => w[2])).toEqual(['1', '2', '3']);
  const jobs = reads.slice(start).filter((url) => url.startsWith('/api/tenant/job/'));
  expect(jobs.some((url) => url.includes('/posts?asOf=' + thirdDate))).toBe(true);
  expect(jobs.every((url) => url.includes('asOf=' + thirdDate))).toBe(true);
});
it.each(['org', 'position'])('R2 c F-775 从 %s 确认后新建组织用已确认版本并保存成功', async (section) => {
  await open(section);
  await confirmDeleteConflict(section === 'org' ? 'ref' : 'change');
  if (section === 'position') await click(org);
  await createOrg();
  expect(writes[1]).toEqual([
    orgEndpoint,
    'POST',
    '2',
    { entry: 'detail.create', adjustType: 1, parent: { orgId: 'old' }, name: '合成新组织' },
  ]);
  expect(row('ref').textContent).toContain('他人组织3');
  expect(button('新建组织').disabled).toBe(false);
});
it('R2 d 职位确认后组织列表和编辑表单有他人新名称，仅发自己的简称', async () => {
  await open('org');
  expect(row('ref').textContent).toContain('本单组织');
  await click(view);
  await confirmDeleteConflict('change');
  await click(org);
  expect(row('ref').textContent).toContain('他人组织2');
  await click('编辑明细', row('ref'));
  expect(document.querySelector<HTMLInputElement>('[aria-label="组织名称"]')?.value).toBe('他人组织2');
  await change('简称', '我的简称');
  await click('保存');
  expect(writes[1]).toEqual([orgEndpoint + '/ref', 'PATCH', '2', { shortName: '我的简称' }]);
});
it('R2 d 组织确认后职位列表和同单组织引用更新，变更只发新职务', async () => {
  await open();
  expect(row('change').textContent).toContain('旧名');
  await click(org);
  await confirmDeleteConflict('ref');
  await click(view);
  expect(row('change').textContent).toContain('他人职位2');
  expect(row('add').textContent).toContain('他人组织2');
  await click('变更职位');
  await pick('目标职位', 'a');
  await pick('职务', 'other');
  await click('保存');
  expect(writes[1]).toEqual([endpoint, 'POST', '2', { adjustType: 2, targetPositionId: 'a', postId: 'other' }]);
});
it('R2 e 自动重读不确认，两边写入锁定，直接返回不重读，详情只用原版本', async () => {
  await conflictOnDelete();
  const before = detailReads();
  await click(org);
  expect(button('新建组织').disabled).toBe(true);
  await click('返回');
  expect(detailReads()).toBe(before);
  expect(document.body.textContent).toContain('申请内容第1版');
  await click('提交审批');
  expect(writes[1]).toEqual([detail + '/submit', 'POST', '1', {}]);
});
it('R2 f 组织编辑核对后保留草稿，行 id 不能覆盖申请单 id', async () => {
  await open('org');
  await click('编辑明细', row('ref'));
  await change('简称', '我的草稿');
  conflict = true;
  await click('保存');
  conflict = false;
  await click(checked);
  expect(document.querySelector<HTMLInputElement>('[aria-label="简称"]')?.value).toBe('我的草稿');
  expect(document.querySelector<HTMLInputElement>('[aria-label="组织名称"]')?.value).toBe('他人组织2');
  await click('取消');
  await click(view);
  await removeItem('add');
  expect(writes[1]).toEqual([endpoint + '/add', 'DELETE', '2', {}]);
});
it.each(['提交审批', '作废', '修改申请'])('R2 g 退出时已到第三版，详情先显示第三版再%s', async (action) => {
  await open();
  await confirmDeleteConflict('change');
  advance();
  const before = detailReads();
  await click('返回');
  expect(detailReads()).toBe(before + 1);
  expect(document.body.textContent).toContain('申请内容第3版');
  expect(document.body.textContent).toContain(thirdDate);
  await click(action);
  if (action === '作废') await click(action, document.querySelector('.ant-modal')!);
  if (action === '修改申请') {
    await change('调整主题', '从第三版修改');
    await click('保存');
    expect(writes[1]).toEqual([detail, 'PATCH', '3', { subject: '从第三版修改' }]);
  } else {
    expect(writes[1]).toEqual([detail + (action === '作废' ? '/void' : '/submit'), 'POST', '3', {}]);
  }
});
it.each(['org', 'position'])('R2 h %s 写成功后其他人再修改，后续写使用详情重读版本', async (section) => {
  await open(section);
  advanceAfterWrite = true;
  await removeItem(section === 'org' ? 'ref' : 'change');
  advanceAfterWrite = false;
  expect(detailReads()).toBe(2);
  if (section === 'org') await click(view);
  await fillPosition();
  await click('保存');
  expect(writes[1]?.slice(0, 3)).toEqual([endpoint, 'POST', '3']);
  expect(reads.some((url) => url.includes('/posts?asOf=' + thirdDate))).toBe(true);
});

const itemSlot = () => store.get(JSON.stringify([session.tenantId, session.identityKey, orgEndpoint]));
it.each(['返回', '换申请单'])('R2 离开 %s 时清掉命令槽里已核对的明细和日期', async (action) => {
  await enterFromDetail();
  await confirmDeleteConflict('change');
  expect(itemSlot()?.revision).toBe(2);
  advance();
  await click(action);
  expect(itemSlot()).toBeUndefined();
  await click('浏览器后退');
  await removeItem('change');
  expect(writes[1]).toEqual([endpoint + '/change', 'DELETE', '3', {}]);
});
it('R2 离开时结果未知的槽仍保留，重进后按原命令回查', async () => {
  await enterFromDetail();
  status = 0;
  await removeItem('change');
  await click('返回');
  expect(itemSlot()?.status).toBe('unknown');
  await click('去调整');
  expect(button('新建组织').disabled).toBe(true);
  resultType = 'DELETE ' + collection + '/:id/position-items/:id';
  await click('查询结果');
  expect(writes).toHaveLength(1);
  expect(itemSlot()).toBeUndefined();
});
it('R2 预览标题随树更新，职位引用日期只在核对后切换', async () => {
  await conflictOnDelete();
  expect(reads.filter((url) => url.includes('asOf=' + changedDate))).toEqual([]);
  await click('预览');
  const heading = () => document.querySelector('[aria-label="调整预览"] h3')?.textContent;
  expect(heading()).toBe('调整预览 生效日期 ' + changedDate);
  expect(treeText()).toContain('他人组织2');
  await click(checked);
  expect(heading()).toContain(changedDate);
  await click(view);
  expect(reads.some((url) => url.includes('/positions/a?asOf=' + changedDate))).toBe(true);
});

const previewPath = detail + '/preview';
const orgList = detail + '/items/org';
const reload = '重读最新版本';
const heading = () => document.querySelector('[aria-label="调整预览"] h3')?.textContent;
const treeText = () => document.querySelector('.ant-tree')?.textContent;
const draggable = () => document.querySelector<HTMLElement>('.ant-tree-title [draggable="true"]');
function holdRead() {
  let resolve!: () => void;
  const pending = new Promise<void>((done) => (resolve = done));
  return { pending, release: () => act(async () => resolve()) };
}

// 在实际页面的请求边界控制两个读取的完成顺序，不依赖定时器。
function observeReads() {
  const request = fetch;
  const steps: string[] = [];
  const waits = new Map<string, Promise<void>>();
  const failures = new Set<string>();
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method !== 'GET' || ![detail, previewPath, orgList, list].includes(url)) return request(url, init);
    steps.push(url);
    await waits.get(url);
    if (failures.has(url)) throw new TypeError('offline');
    const result = await request(url, init);
    if (url === detail) steps.push('版本返回');
    return result;
  });
  return { steps, waits, failures };
}

function expectReadOrder(steps: string[], items?: string) {
  expect(steps.slice(0, 2)).toEqual([detail, '版本返回']);
  expect(steps.slice(2)).toContain(previewPath);
  if (items) expect(steps.slice(2)).toContain(items);
  expect(steps.filter((url) => url === detail)).toHaveLength(1);
  expect(steps.filter((url) => url === previewPath)).toHaveLength(1);
  expect(steps.filter((url) => url === orgList || url === list)).toHaveLength(items ? 1 : 0);
}

async function startDrag() {
  const handle = draggable()!;
  const target = document.querySelectorAll('.ant-tree-title')[1]!.firstElementChild!;
  await act(async () => {
    handle.dispatchEvent(new Event('dragstart', { bubbles: true }));
    target.dispatchEvent(new Event('dragover', { bubbles: true, cancelable: true }));
    target.dispatchEvent(new Event('drop', { bubbles: true, cancelable: true }));
    handle.dispatchEvent(new Event('dragend', { bubbles: true }));
  });
  const employment = document.querySelector<HTMLInputElement>('[aria-label="是否新增任职"] input')!;
  await act(async () => employment.click());
}

it.each(['组织编辑', '组织删除', '职位删除', '预览拖拽'])('R3 竞态 %s 不能拿旧明细配第三版写入', async (action) => {
  const drag = action === '预览拖拽';
  const edit = action === '组织编辑';
  const position = action === '职位删除';
  const id = position ? 'change' : 'ref';
  await open(drag ? 'preview' : position ? 'position' : 'org');
  if (edit) {
    await click('编辑明细', row(id));
    await change('简称', '我的简称');
  }
  if (drag) await startDrag();
  const gate = holdRead();
  const { steps, waits } = observeReads();
  waits.set(detail, gate.pending);
  conflict = true;
  if (edit || drag) await click('保存');
  else await removeItem(id);
  conflict = false;
  expect(writes[0]?.[2]).toBe('1');
  // 甲的 409 对应第二版，乙在甲收到申请单前保存第三版。
  advance();
  await gate.release();
  await click(checked);
  const display = drag ? treeText() : row(id).textContent;
  const order = steps.slice();
  if (edit) expect(document.querySelector<HTMLInputElement>('[aria-label="组织名称"]')?.value).toBe('他人组织3');
  if (edit || drag) await click('保存');
  else await removeItem(id);
  expect(writes.map((w) => w[2])).toEqual(['1', '3']);
  expect.soft(display).toContain(position ? '他人职位3' : '他人组织3');
  expectReadOrder(order, drag ? undefined : position ? list : orgList);
});

function expectLocked() {
  expect(button(checked)?.disabled).not.toBe(false);
  for (const label of [
    '新建组织',
    '变更组织',
    '停用组织',
    '编辑明细',
    '新建职位',
    '变更职位',
    '停用职位',
    '复制职位',
    '删除',
  ]) {
    expect(button(label)?.disabled, label).not.toBe(false);
  }
  expect(draggable()).toBeNull();
  expect(writes).toHaveLength(1);
}

it.each(['org', 'position'])('R3 %s 版本在途、明细在途及中间每次提交到界面时均不可确认', async (section) => {
  const position = section === 'position';
  const id = position ? 'change' : 'ref';
  const items = position ? list : orgList;
  const exposed: string[] = [];
  const onRender = () => {
    if (button(checked)?.disabled === false) exposed.push(row(id)?.textContent ?? '无列表');
  };
  const initialEntries = [path + '?id=positions&action=editor&view=' + section];
  const page = h(Profiler, { id: 'editor', onRender }, h(AdjustmentPage));
  const children = h(MemoryRouter, { initialEntries }, page);
  await act(async () => root.render(h(AntApp, null, h(SessionProvider, { session, children }))));
  const version = holdRead();
  const rows = holdRead();
  const { steps, waits } = observeReads();
  waits.set(detail, version.pending);
  waits.set(items, rows.pending);
  conflict = true;
  await removeItem(id);
  expectLocked();
  expect(itemSlot()?.reading).toBe(true);
  expect.soft(steps).toEqual([detail]);
  await version.release();
  expect(itemSlot()?.latest?.revision).toBe(2);
  expect(steps).toContain(items);
  expectLocked();
  expect(exposed).toEqual([]);
  await rows.release();
  expect(button(checked).disabled).toBe(false);
  expect(exposed.length).toBeGreaterThan(0);
  expect(exposed.every((s) => s.includes(position ? '他人职位2' : '他人组织2'))).toBe(true);
  expectReadOrder(steps, items);
});

it.each([detail, previewPath])('R3 保护 拖拽在 %s 未读完前禁用，完成后仍须确认', async (waiting) => {
  await open('preview');
  expect(draggable()).toBeTruthy();
  const gate = holdRead();
  const { waits } = observeReads();
  waits.set(waiting, gate.pending);
  conflict = true;
  await click('整单刷新基线');
  expectLocked();
  await gate.release();
  expect(draggable()).toBeNull();
  await click(checked);
  expect(draggable()).toBeTruthy();
  expect(writes).toHaveLength(1);
});

it.each([
  ['申请单', detail],
  ['组织列表', orgList],
  ['职位列表', list],
  ['预览树', previewPath],
])('R3 %s 失败不可确认，手动重读按版本在先恢复', async (_, failed) => {
  const position = failed === list;
  const id = position ? 'change' : 'ref';
  await open(position ? 'position' : 'org');
  const { steps, failures } = observeReads();
  failures.add(failed);
  conflict = true;
  await removeItem(id);
  conflict = false;
  expectLocked();
  if (failed === detail) expect(steps).toEqual([detail]);
  expect(button(reload).disabled).toBe(false);
  failures.clear();
  steps.length = 0;
  advance();
  await click(reload);
  expectReadOrder(steps, position ? list : orgList);
  expect(writes).toHaveLength(1);
  await click(checked);
  expect(row(id).textContent).toContain(position ? '他人职位3' : '他人组织3');
  await removeItem(id);
  expect(writes[1]?.[2]).toBe('3');
});

it('R3 冲突后预览失败，点重新加载也必须先读版本再读列表和树', async () => {
  await open('org');
  const { steps, failures } = observeReads();
  failures.add(previewPath);
  conflict = true;
  await removeItem('ref');
  expectLocked();
  failures.clear();
  steps.length = 0;
  advance();
  await click('重新加载');
  expectReadOrder(steps, orgList);
  expect(row('ref').textContent).toContain('他人组织3');
  await click(checked);
  expect(writes).toHaveLength(1);
  expect(itemSlot()?.revision).toBe(3);
});

it.each([false, true])('R3 独立重新加载预览，标题使用本次树的日期，裁剪=%s', async (masked) => {
  const request = fetch;
  let fail = true;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url !== previewPath) return request(url, init);
    if (fail) throw new TypeError('offline');
    const result = await request(url, init);
    if (!masked) return result;
    const tree = await result.json();
    delete tree.effectiveDate;
    return Response.json(tree);
  });
  await open('org');
  advance();
  fail = false;
  await click('重新加载');
  await click('预览');
  expect(treeText()).toContain('他人组织2');
  expect(detailReads()).toBe(1);
  expect(writes).toEqual([]);
  expect(heading()?.trim()).toBe(masked ? '调整预览' : '调整预览 生效日期 ' + changedDate);
});

it.each([detail, previewPath])('R3 保护 拖拽在 %s 失败后保持上锁，重读并核对才允许操作', async (failed) => {
  await open('preview');
  const { failures } = observeReads();
  failures.add(failed);
  conflict = true;
  await click('整单刷新基线');
  expectLocked();
  expect(button(reload).disabled).toBe(false);
  failures.clear();
  await click(reload);
  expect(draggable()).toBeNull();
  await click(checked);
  expect(draggable()).toBeTruthy();
  expect(writes).toHaveLength(1);
});

it('R3 保护 版本已读、树还未返回，组织列表入口不能提前写入', async () => {
  await open('org');
  const gate = holdRead();
  const { waits } = observeReads();
  waits.set(previewPath, gate.pending);
  conflict = true;
  await removeItem('ref');
  expect(itemSlot()?.latest?.revision).toBe(2);
  expectLocked();
  await gate.release();
  expect(button(checked).disabled).toBe(false);
  expect(button('删除', row('ref')).disabled).toBe(true);
  await click(checked);
  expect(button('删除', row('ref')).disabled).toBe(false);
  expect(writes).toHaveLength(1);
});

const operations = ['组织编辑', '组织删除', '职位删除', '预览拖拽'];
async function r4View(action: string) {
  if (action === '预览拖拽') await click('预览');
  else await click(action === '职位删除' ? view : org);
}
async function r4Write(action: string) {
  if (action === '组织编辑') {
    await click('编辑明细', row('ref'));
    await change('简称', '甲的简称');
    await click('保存');
  } else if (action === '预览拖拽') {
    await startDrag();
    await click('保存');
  } else await removeItem(action === '职位删除' ? 'change' : 'ref');
}

// 挂起旧实例的一个 GET。后续同路径请求独立完成，旧请求即使收到取消信号也能迟到。
async function leaveDuringRead(action: string, entry: string, switchOrder = false) {
  await enterFromDetail();
  await r4View(action);
  const gate = holdRead();
  const { steps, waits, failures } = observeReads();
  if (entry === '自动') waits.set(detail, gate.pending);
  if (entry === '重新加载') failures.add(previewPath);
  conflict = true;
  await r4Write(action);
  conflict = false;
  failures.clear();
  if (entry !== '自动') {
    if (entry === '重新加载') await click(org);
    waits.set(detail, gate.pending);
    await click(entry);
  }
  expect(itemSlot()?.reading).toBe(true);
  waits.delete(detail);
  if (switchOrder) {
    await click('换申请单');
    expect(document.body.textContent).toContain('另一申请');
    await click('浏览器后退');
  } else {
    await click('返回');
    await click('去调整');
  }
  await r4View(action);
  expect(writes.map((write) => write[2])).toEqual(['1']);
  expect(document.body.textContent).toContain(action === '职位删除' ? '他人职位2' : '他人组织2');
  return { gate, steps, failures };
}

async function recoverCurrent(action: string, steps: string[]) {
  expectLocked();
  steps.length = 0;
  await click(reload);
  const items = action === '职位删除' ? list : orgList;
  expectReadOrder(steps, action === '预览拖拽' ? undefined : items);
  expect(itemSlot()?.latest?.revision).toBe(3);
  expect(document.body.textContent).toContain(action === '职位删除' ? '他人职位3' : '他人组织3');
  if (action === '组织编辑') expect(itemSlot()?.values.shortName).toBe('甲的简称');
  if (action === '预览拖拽') expect(itemSlot()?.values.addEmployment).toBe(true);
  expect(writes).toHaveLength(1);
  await click(checked);
  await r4Write(action);
  expect(writes.map((write) => write[2])).toEqual(['1', '3']);
  expect(writes[1]?.[3]).toEqual(writes[0]?.[3]);
}

for (const entry of ['自动', reload, '重新加载']) {
  it.each(operations)(`R4 ${entry}：%s 重进后拒绝旧页晚到的版本，当前页重读才能续写`, async (action) => {
    const { gate, steps } = await leaveDuringRead(action, entry);
    advance();
    await gate.release();
    // 旧实现上实际尝试核对并写入，保留请求证据。
    if (button(checked)?.disabled === false) {
      await click(checked);
      await r4Write(action);
    }
    expect(writes.map((write) => write[2])).toEqual(['1']);
    await recoverCurrent(action, steps);
  });
}

it('R4 换单再回来，旧响应不能解锁原单', async () => {
  const action = '职位删除';
  const { gate, steps } = await leaveDuringRead(action, '自动', true);
  advance();
  await gate.release();
  if (button(checked)?.disabled === false) {
    await click(checked);
    await r4Write(action);
  }
  expect(writes).toHaveLength(1);
  await recoverCurrent(action, steps);
});

it('R4 旧页重读失败后仍可在当前页恢复', async () => {
  const action = '组织删除';
  const { gate, steps, failures } = await leaveDuringRead(action, '自动');
  failures.add(detail);
  await gate.release();
  failures.clear();
  advance();
  await recoverCurrent(action, steps);
});

it.each([false, true])('R4 当前页先核对到第三版，旧页后到（失败=%s）不覆盖差异和写入版本', async (fail) => {
  const { gate, steps, failures } = await leaveDuringRead('职位删除', reload);
  advance();
  steps.length = 0;
  await click(reload);
  expectReadOrder(steps, list);
  expect(confirmation().textContent).toContain(thirdDate);
  expect(itemSlot()?.latest?.revision).toBe(3);
  advance();
  if (fail) failures.add(detail);
  await gate.release();
  failures.clear();
  expect(confirmation().textContent).toContain(thirdDate);
  expect(itemSlot()?.latest?.revision).toBe(3);
  expect(row('change').textContent).toContain('他人职位3');
  expect(writes).toHaveLength(1);
  await click(checked);
  await removeItem('change');
  expect(writes.map((w) => w[2])).toEqual(['1', '3']);
});

it('R4 上一实例读完但没有确认，重进后仍须本实例重读', async () => {
  await conflictOnDelete();
  await click('返回');
  await click('去调整');
  await click(view);
  const { steps } = observeReads();
  advance();
  await recoverCurrent('职位删除', steps);
});

async function returnWithRestrictedRows(scope: boolean, confirmed = false) {
  await enterFromDetail();
  if (confirmed) await confirmDeleteConflict('change');
  const request = fetch;
  const organizations = holdRead();
  const positions = holdRead();
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    // 返回时预览也已裁剪，避免预览树的同名行干扰详情列表断言。
    if (url === previewPath) return Response.json({ roots: [] });
    if (url === orgList) {
      await organizations.pending;
      return Response.json({ items: scope ? [] : [{ id: 'ref', adjustType: 1 }] });
    }
    if (url === list) {
      await positions.pending;
      const items = [{ id: 'add', adjustType: 1, name: '仍可查看', orgId: { itemRef: 'ref' } }];
      return Response.json({ items, hiddenRowCount: 3, section: 'position', adjustmentId: 'positions' });
    }
    return request(url, init);
  });
  expect(reads).toContain(orgList);
  expect(reads).toContain(list);
  await click('返回');
  return { organizations, positions };
}

it.each(['撤销组织名称权限', '收窄范围'])('R4 %s 返回详情，两个新列表到达前不闪现旧行和旧名称', async (reason) => {
  const { organizations, positions } = await returnWithRestrictedRows(reason === '收窄范围');
  expect.soft(row('ref')?.textContent).toBeUndefined();
  expect.soft(row('change')).toBeNull();
  expect.soft(row('add')?.textContent ?? '').not.toContain('本单组织');
  await organizations.release();
  await positions.release();
  expect(row('change')).toBeNull();
  expect(row('add').textContent).toContain('仍可查看');
  expect(row('add').textContent).not.toContain('本单组织');
});

it('R4 职位先返回，所属组织不能解析为上次详情的名称', async () => {
  const { organizations, positions } = await returnWithRestrictedRows(true);
  await positions.release();
  expect(row('add').textContent).toContain('仍可查看');
  expect(row('add').cells[3]?.textContent).toBe('（不在可见范围）');
  expect(row('change')).toBeNull();
  await organizations.release();
  expect(row('add').textContent).not.toContain('本单组织');
});

it('R4 编辑器已确认后退出，重建详情期间不复用原来的列表', async () => {
  const { organizations, positions } = await returnWithRestrictedRows(true, true);
  expect(document.body.textContent).toContain('申请内容第2版');
  expect(row('ref')).toBeNull();
  expect(row('change')).toBeNull();
  await positions.release();
  expect(row('add').textContent).not.toContain('本单组织');
  await organizations.release();
  expect(writes).toHaveLength(1);
});

it.each(['组织列表', '预览树'])('R5 %s 取消过的修改不会被写出', async (entry) => {
  const listView = entry === '组织列表';
  await open(listView ? 'org' : 'preview');
  if (!listView) {
    const node = [...document.querySelectorAll<HTMLElement>('.ant-tree-title')].find((el) =>
      el.textContent?.includes('本单组织'),
    );
    await act(async () => node!.click());
  }
  const edit = () => click('编辑明细', listView ? row('ref') : document);
  await edit();
  await change('简称', '已取消的简称');
  conflict = true;
  await click('保存');
  conflict = false;
  expect(writes[0]).toEqual([orgEndpoint + '/ref', 'PATCH', '1', { shortName: '已取消的简称' }]);
  expect(button(checked).disabled).toBe(false);
  await click('取消');
  await click(checked);
  await edit();
  await change('组织名称', '仅修改名称');
  await click('保存');
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual([orgEndpoint + '/ref', 'PATCH', '2', { name: '仅修改名称' }]);
  expect(writes[1]?.[3]).not.toHaveProperty('shortName');
});
