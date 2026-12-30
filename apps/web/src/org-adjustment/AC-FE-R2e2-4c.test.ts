// @vitest-environment happy-dom
import { ORG_ADJUSTMENT_SECTION_FIELDS } from '@italent/domain';
import { App as AntApp, ConfigProvider } from 'antd';
import zhCN from 'antd/es/locale/zh_CN.js';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useNavigate } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionProvider } from '../foundation/Session.js';
import { AdjustmentPage } from './AdjustmentPage.js';
import { collection, path } from './model.js';
import { store } from './commands.js';

const { hidden, readonly, ensure } = vi.hoisted(() => ({
  hidden: new Set<string>(),
  readonly: new Set<string>(),
  ensure: async () => undefined,
}));
vi.mock('../foundation/Permissions.js', async (original) => ({
  ...(await original<object>()),
  usePermissions: (object: string) => ({
    ensure,
    snapshot: { objects: { [object]: objectPermission(object) } },
    can: (code: string) => object !== record || (recordLoaded() && !readonly.has(code)),
    field: (key: string) => ({ visible: !hidden.has(key), editable: !hidden.has(key) && !readonly.has(key) }),
  }),
}));
const session = {
  tenantId: 'tenant',
  identityKey: 'writer',
  userId: 'writer',
  tenantName: '合成租户',
  displayName: '申请人',
  timezone: 'Asia/Shanghai',
  source: 'server' as const,
};
const record = 'TenantBase.EmploymentRecord';
let recordMode: '正常' | '字段只读' | '仅摘要' | '未加载';
const recordLoaded = () => recordMode !== '仅摘要' && recordMode !== '未加载';
function objectPermission(object: string) {
  if (object === record && recordMode === '未加载') return undefined;
  if (object === record && recordMode === '仅摘要') return { summary: true, dataOperations: {}, editableFields: [] };
  return {
    dataOperations: { create: object !== record || !readonly.has('create'), update: true },
    editableFields: object === record && recordMode === '字段只读' ? [] : ['departmentId'],
  };
}
const view = '明细调整（人员）';
const org = '明细调整（组织）';
const job = '明细调整（职位）';
const add = '新增调动';
const detail = collection + '/adjust';
const list = detail + '/items/transfer';
const endpoint = detail + '/transfer-items';
const employees = '/api/tenant/employment/employees';
const catalogPath = '/api/tenant/employment/transfers/catalog';
const fixture = { date: '2032-04-30', later: '2032-05-01' };
const names = ['合成员工甲', '合成员工乙', '合成经理', '现有职位', '合成职务', '合成职级', '新部门职位'];
const [a, b, manager, position, post, level, local] = names.map<string>(() => crypto.randomUUID());
const person = (id: string | undefined) => ({ id, name: names[[a, b, manager].indexOf(id)] });
const inaccessible = crypto.randomUUID();
const catalog = {
  viewableFields: [],
  editableFields: [],
  types: [
    { code: 'move', name: '平调', formId: 'formA' },
    { code: 'up', name: '晋升', formId: 'formB' },
  ],
  reasons: [
    { code: 'lateral', name: '平调原因', transferTypeCode: 'move' },
    { code: 'promotion', name: '晋升原因', transferTypeCode: 'up' },
    { code: 'any', name: '通用原因', transferTypeCode: null },
  ],
};
const minimum = { employeeId: a, department: { orgId: 'old' }, transferTypeCode: 'move', formId: 'formA' };
const original = {
  id: 'manual',
  employeeId: a,
  generatedByItemId: null,
  generatedReason: null,
  baseRecordId: crypto.randomUUID(),
  baseEmployeeRevision: 1,
  departmentId: 'old',
  departmentName: '已有部门',
  originalDepartmentName: '原部门甲',
  positionItemId: inaccessible,
  postId: post,
  levelId: level,
  directManagerId: manager,
  dottedManagerId: null,
  transferTypeCode: 'move',
  formId: 'formA',
  reasonCode: 'lateral',
  executionResultLabel: '失败',
  executionMessage: '合成原因',
};
const generated = {
  ...original,
  id: 'generated',
  employeeId: b,
  generatedByItemId: inaccessible,
  departmentId: null,
  departmentItemId: 'new',
  departmentName: null,
  positionItemId: local,
  generatedReason: 'deactivation_transfer',
};
const unknown = {
  ...original,
  id: 'hidden',
  employeeId: inaccessible,
  departmentId: inaccessible,
  departmentName: null,
  positionItemId: null,
  positionId: inaccessible,
  directManagerId: inaccessible,
};
const uuid = /[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i;
let root: ReturnType<typeof createRoot>;
let reads: string[];
let writes: unknown[][];
let count: number | undefined;
let empty: boolean;
let status: number;
let revision: number;
let resultType: string | null;
let resultRevision: number;
let pending: ((url: string) => Promise<Response> | undefined) | undefined;

beforeEach(() => {
  hidden.clear();
  readonly.clear();
  recordMode = '正常';
  session.identityKey = crypto.randomUUID();
  reads = [];
  writes = [];
  count = 3;
  empty = false;
  status = 200;
  revision = 1;
  resultType = null;
  resultRevision = 2;
  pending = undefined;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.body.appendChild(document.createElement('div')));
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const other = url.startsWith(collection + '/other');
    const id = other ? 'other' : 'adjust';
    const base = collection + '/' + id;
    if (init.method !== 'GET') {
      writes.push([url, init.method, new Headers(init.headers).get('if-match'), JSON.parse(String(init.body))]);
      if (!status) throw new TypeError('offline');
      if (status === 412) {
        revision++;
        return Response.json({ error: { code: 'REVISION_CONFLICT', message: '版本冲突' } }, { status: 409 });
      }
      if (status !== 200) {
        const code = {
          400: 'VALIDATION_FAILED',
          403: 'FORBIDDEN',
          404: 'NOT_FOUND',
          409: 'CONFLICT',
          413: 'PAYLOAD_TOO_LARGE',
        }[status];
        const message = status === 413 ? '调动条数超限' : '保存被拒' + status;
        return Response.json({ error: { code, message } }, { status });
      }
      const deleted = init.method === 'DELETE';
      return Response.json(
        {
          adjustmentId: id,
          revision: other ? 8 : ++revision,
          items: [{ id: deleted ? url.split('/').at(-1) : 'saved', linkage: {} }],
        },
        { status: deleted ? 200 : 201 },
      );
    }
    reads.push(url);
    const delayed = pending?.(url);
    if (delayed) return delayed;
    const effectiveDate = hidden.has('effectiveDate') ? undefined : revision === 1 ? fixture.date : fixture.later;
    if (url.includes('/commands/')) {
      revision = 2;
      return Response.json({
        commandId: url.split('/').at(-2),
        commandType: resultType,
        businessId: null,
        revision: resultRevision,
        status: 'succeeded',
        httpStatus: 200,
      });
    }
    if (url === base)
      return Response.json({
        id,
        revision: other ? 7 : revision,
        effectiveDate,
        createdBy: 'writer',
        subject: '合成申请',
        approvalStatus: 0,
        approvalInstanceId: null,
        contentView: { mode: 'live' },
        sections: {
          org: { count: 1 },
          position: { count: 3 },
          transfer: count === undefined ? undefined : { count, hiddenRowCount: 978 },
        },
      });
    const name = '本单部门' + revision;
    if (url === base + '/preview')
      return Response.json({
        effectiveDate,
        roots: [
          { key: 'old', orgId: 'old', itemId: 'change', name: '已有部门', mark: 'changed', masked: [], children: [] },
          { key: 'new', itemId: 'new', name, mark: 'added', masked: [], children: [] },
          { key: 'stop', orgId: 'stop', name: '停用部门', mark: 'deactivated', masked: [], children: [] },
        ],
      });
    if (url === base + '/items/org') return Response.json({ items: [{ id: 'new', adjustType: 1, name }] });
    if (url === base + '/items/position')
      return Response.json({
        items: [
          { id: local, adjustType: 1, name: '新部门职位', orgId: { itemRef: 'new' }, postId: post },
          { id: 'copy', adjustType: 4, name: '本单复制' + revision, orgId: 'old', postId: post },
          { id: 'change', adjustType: 2, name: '变更职位甲', orgId: 'old' },
        ],
      });
    if (url === base + '/items/transfer') {
      const items = empty
        ? []
        : [original, generated, unknown].map((row) =>
            Object.fromEntries(Object.entries(row).filter(([key]) => !hidden.has('transferItems.' + key))),
          );
      return Response.json({ adjustmentId: id, section: 'transfer', items, hiddenRowCount: 978 });
    }
    if (url.startsWith(catalogPath)) return Response.json(catalog);
    if (url.startsWith(employees + '?'))
      return Response.json({ items: [person(a), person(b), person(manager), { id: inaccessible }] });
    if (url.startsWith('/api/tenant/personnel/employees/')) return Response.json(person(url.split('/').at(-1)));
    if (url.includes(inaccessible))
      return Response.json({ error: { code: 'NOT_FOUND', message: '不可见' } }, { status: 404 });
    if (url.startsWith('/api/tenant/job/')) {
      const items = [
        { id: post, name: '合成职务' },
        { id: 'otherPost', name: '其他职务' },
        { id: position, name: '现有职位' },
        { id: level, name: '合成职级' },
      ];
      return Response.json(
        url.includes('pageSize=') ? { items } : (items.find((item) => url.includes(item.id!)) ?? {}),
      );
    }
    return Response.json({ items: [], total: 0 });
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});
function Page() {
  const navigate = useNavigate();
  return h(
    'main',
    null,
    h('button', { onClick: () => navigate(path + '?id=other&action=editor&view=transfer') }, '换单'),
    h(AdjustmentPage),
  );
}
async function open(section = 'transfer') {
  const suffix = section === 'detail' ? '' : '&action=editor&view=' + section;
  const children = h(MemoryRouter, { initialEntries: [path + '?id=adjust' + suffix] }, h(Page));
  await act(async () =>
    root.render(h(ConfigProvider, { locale: zhCN }, h(AntApp, null, h(SessionProvider, { session, children })))),
  );
}
const row = (id: string) => document.querySelector<HTMLTableRowElement>(`tr[data-row-key="${id}"]`)!;
const button = (label: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll('button')].find((b) => b.textContent?.replace(/\s/g, '') === label)!;
async function click(label: string, scope?: ParentNode) {
  const target = button(label, scope);
  expect(target?.disabled, label).toBe(false);
  await act(async () => target.click());
}
const field = (label: string) =>
  [...document.querySelectorAll('.ant-modal .ant-form-item')].find(
    (el) => el.querySelector('label')?.textContent === label,
  );
const modal = () => document.querySelector('.ant-modal')!;
const dropdowns = new WeakMap<Element, Element>();
async function options(label: string) {
  const select = field(label)?.querySelector('.ant-select');
  expect(select, label).toBeTruthy();
  const overlays = () => [...document.querySelectorAll('.ant-select-dropdown')];
  const before = new Set(overlays());
  await act(async () => {
    select!.querySelector('.ant-select-selector')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  const added = overlays().find((el) => !before.has(el));
  if (added) dropdowns.set(select!, added);
  return [...dropdowns.get(select!)!.querySelectorAll<HTMLElement>('.ant-select-item-option')];
}
async function pick(label: string, name: string) {
  const native = field(label)?.querySelector('select');
  if (native) {
    const option = [...native.options].find((o) => o.textContent === name);
    expect(option, label + ' ' + name).toBeTruthy();
    await act(async () => {
      native.value = option!.value;
      native.dispatchEvent(new Event('change', { bubbles: true }));
    });
    return;
  }
  const items = await options(label);
  const option = items.find((el) => el.textContent === name);
  expect(option, label + ' ' + name).toBeTruthy();
  await act(async () => option!.click());
}
async function fill(department = '已有部门') {
  await click(add);
  await pick('员工', '合成员工甲');
  await pick('目标部门', department);
  await pick('调动类型', '平调');
}
async function remove(id = 'manual') {
  await click('删除', row(id));
  await click('确认删除');
}
function defer(match: (url: string) => boolean) {
  let release!: (res: Response) => void;
  const response = new Promise<Response>((resolve) => {
    release = resolve;
  });
  pending = (url) => (match(url) ? response : undefined);
  return async (data: object) =>
    act(async () => {
      release(Response.json(data));
    });
}

it('A1 必填项只有四键，保存后先读详情再读列表，下一次按新日期查候选', async () => {
  await open();
  await fill();
  expect(field('虚线经理')?.textContent).toContain('按调动表单');
  const from = reads.length;
  await click('保存');
  expect(writes).toEqual([[endpoint, 'POST', '1', minimum]]);
  const after = reads.slice(from);
  expect(after.indexOf(detail)).toBeGreaterThanOrEqual(0);
  expect(after.indexOf(list)).toBeGreaterThan(after.indexOf(detail));
  expect(row('manual').textContent).toContain('合成员工甲');
  expect(row('saved')).toBeNull();
  await fill('本单部门2');
  await pick('本单职位', '新部门职位');
  await pick('职务', '合成职务');
  await pick('职级', '合成职级');
  await pick('直属经理', '合成经理');
  await pick('虚线经理', '清空虚线经理');
  await pick('调动原因', '通用原因');
  await click('保存');
  expect(writes[1]).toEqual([
    endpoint,
    'POST',
    '2',
    {
      ...minimum,
      department: { itemId: 'new' },
      positionItemId: local,
      postId: post,
      levelId: level,
      directManagerId: manager,
      dottedManagerId: null,
      reasonCode: 'any',
    },
  ]);
  const queries = reads
    .filter((url) => url.startsWith(employees + '?'))
    .map((url) => Object.fromEntries(new URLSearchParams(url.split('?')[1])));
  expect(queries).toContainEqual({ status: 'employed', asOf: fixture.later, name: '', page: '1', pageSize: '100' });
  expect(reads.some((url) => url.includes('person-candidates'))).toBe(false);
  expect(reads).toContain(catalogPath + '?initiator=hr&effectiveDate=' + fixture.date);
});
it('A1 本单只列目标部门的新建与复制，职务不合不能提交，改选已有职位只发一个引用', async () => {
  await open();
  await fill();
  expect([...field('目标部门')!.querySelectorAll('option')].map((o) => o.textContent)).toEqual([
    '',
    '已有部门',
    '本单部门1',
  ]);
  const choices = await options('本单职位');
  expect(choices.map((el) => el.textContent)).toEqual(['本单复制1']);
  await act(async () => choices[0]!.click());
  await pick('职务', '其他职务');
  await click('保存');
  expect(writes).toEqual([]);
  await pick('职务', '合成职务');
  await pick('职位', '现有职位');
  await pick('虚线经理', '合成经理');
  await click('保存');
  expect(writes).toEqual([
    [endpoint, 'POST', '1', { ...minimum, positionId: position, postId: post, dottedManagerId: manager }],
  ]);
});
it('A2 换类型重选原因和表单，换目标清职位，换员工和重开清空旧值', async () => {
  await open();
  await fill();
  await pick('本单职位', '本单复制1');
  await pick('目标部门', '本单部门1');
  expect(field('本单职位')?.textContent).not.toContain('本单复制1');
  await pick('调动原因', '平调原因');
  await pick('调动类型', '晋升');
  expect(field('调动原因')?.textContent).not.toContain('平调原因');
  const reasons = await options('调动原因');
  expect(reasons.map((el) => el.textContent)).toEqual(['晋升原因', '通用原因']);
  await act(async () => reasons[0]!.click());
  await click('保存');
  expect(writes).toEqual([
    [
      endpoint,
      'POST',
      '1',
      { ...minimum, transferTypeCode: 'up', formId: 'formB', department: { itemId: 'new' }, reasonCode: 'promotion' },
    ],
  ]);
  await fill();
  await pick('职位', '现有职位');
  await pick('虚线经理', '清空虚线经理');
  await pick('调动原因', '平调原因');
  await pick('员工', '合成员工乙');
  expect(field('目标部门')!.querySelector('select')!.value).toBe('');
  for (const name of ['职位', '调动类型', '调动原因', '虚线经理'])
    expect(field(name)!.querySelector('.ant-select-selection-item'), name).toBeNull();
  await click('取消');
  await click(add);
  expect(field('员工')!.querySelector('.ant-select-selection-item')).toBeNull();
  await click('保存');
  expect(writes).toHaveLength(1);
});
it.each(['POST', 'DELETE', 'PATCH'])('A3 %s 结果未知跨三区同槽，类型、版本均须精确匹配，不能重发', async (method) => {
  await open();
  status = 0;
  if (method === 'DELETE') await remove();
  else {
    if (method === 'POST') await fill();
    else {
      await click(edit, row('manual'));
      await pick('直属经理', '合成员工乙');
    }
    await click('保存');
    await click('取消');
  }
  const command = store.get(JSON.stringify([session.tenantId, session.identityKey, detail + '/org-items']))?.command;
  if (method === 'PATCH') {
    expect(writes).toEqual([patch({ directManagerId: b })]);
    expect(button(add).disabled).toBe(true);
    expect(button('删除', row('manual')).disabled).toBe(true);
    expect(button(edit, row('manual')).disabled).toBe(true);
  }
  expect(
    store.get(JSON.stringify([session.tenantId, session.identityKey, detail + '/org-items']))?.context?.section,
  ).toBe('transfer');
  await click(job);
  expect(button('新建职位').disabled).toBe(true);
  await click(org);
  expect(button('新建组织').disabled).toBe(true);
  const type = method + ' ' + collection + '/:id/transfer-items' + (method === 'POST' ? '' : '/:id');
  resultType = type.replace('transfer', 'position');
  await click('查询结果');
  expect(button('新建组织').disabled).toBe(true);
  await click(view);
  resultType = type;
  resultRevision = 3;
  await click('查询结果');
  expect(button(add).disabled).toBe(true);
  resultRevision = 2;
  await click('查询结果');
  expect(button(add).disabled).toBe(false);
  expect(writes).toHaveLength(1);
  if (method === 'PATCH') {
    expect(command?.id).toBeTruthy();
    const path = '/api/tenant/commands/' + command!.id + '/result';
    expect(reads.filter((url) => url.includes('/commands/'))).toEqual([path, path, path]);
    expect(button('删除', row('manual')).disabled).toBe(false);
  }
});
it.each(['org', 'position'])('A3 %s 删除未知也锁住人员操作', async (section) => {
  await open(section);
  status = 0;
  await remove(section === 'org' ? 'new' : 'copy');
  await click(view);
  expect(button(add).disabled).toBe(true);
  expect(button('删除', row('manual')).disabled).toBe(true);
  expect(writes).toHaveLength(1);
});
it('A3 人员冲突先查详情再读行，确认后组织和职位内容更新，返回、重入和换单不串版本', async () => {
  await open();
  status = 412;
  const start = reads.length;
  await remove();
  const after = reads.slice(start);
  expect(after.indexOf(detail)).toBeGreaterThanOrEqual(0);
  expect(after.indexOf(list)).toBeGreaterThan(after.indexOf(detail));
  expect(button(add).disabled).toBe(true);
  await click('已核对差异，继续编辑');
  await click(org);
  expect(row('new').textContent).toContain('本单部门2');
  await click(job);
  expect(row('copy').textContent).toContain('本单复制2');
  await click('返回');
  await click('去调整');
  await click(view);
  status = 200;
  await remove();
  await click('换单');
  await remove();
  expect(writes).toEqual([
    [endpoint + '/manual', 'DELETE', '1', {}],
    [endpoint + '/manual', 'DELETE', '2', {}],
    [collection + '/other/transfer-items/manual', 'DELETE', '7', {}],
  ]);
});
it('A3 新增冲突关窗仍锁定，版本只在确认后更新，无旧草稿', async () => {
  await open();
  status = 412;
  await fill();
  await click('保存');
  expect(modal().textContent).not.toMatch(uuid);
  await click('取消');
  expect(button(add).disabled).toBe(true);
  await click('已核对差异，继续编辑');
  status = 200;
  await fill();
  await click('保存');
  expect(writes.map((w) => w[2])).toEqual(['1', '2']);
});
it('A3 DEC-1541 切分区后第 2 版冲突重读晚到，不覆盖第 3 版列表，目标消失仍可核对', async () => {
  await open();
  const start = reads.length;
  const release = defer((url) => url === list);
  status = 412;
  await remove();
  expect(reads.slice(start).filter((url) => url === detail || url === list)).toEqual([detail, list]);
  expect(revision).toBe(2);
  revision = 3;
  const latest = { ...unknown, departmentName: '第三版部门' };
  pending = (url) => (url === list ? Promise.resolve(Response.json({ items: [latest] })) : undefined);
  await click(org);
  expect(button('新建组织').disabled).toBe(true);
  await click(view);
  expect(row('manual')).toBeNull();
  expect(row('hidden').textContent).toContain('第三版部门');
  expect(button('删除', row('hidden')).disabled).toBe(true);
  const beforeRelease = reads.length;
  await release({ items: [original, { ...unknown, departmentName: '第二版部门' }] });
  expect(row('hidden').textContent).toContain('第三版部门');
  expect(row('manual')).toBeNull();
  expect(reads.slice(beforeRelease).some((url) => url.startsWith(catalogPath))).toBe(false);
  expect(button('删除', row('hidden')).disabled).toBe(true);
  await click(job);
  expect(button('新建职位').disabled).toBe(true);
  await click(view);
  const reread = reads.length;
  await click('重读最新版本');
  expect(reads.slice(reread).filter((url) => url === detail || url === list)).toEqual([detail, list]);
  expect(row('manual')).toBeNull();
  expect(button('删除', row('hidden')).disabled).toBe(true);
  await click('已核对差异，继续编辑');
  expect(button('删除', row('hidden')).disabled).toBe(false);
  status = 200;
  await remove('hidden');
  expect(writes).toEqual([
    [endpoint + '/manual', 'DELETE', '1', {}],
    [endpoint + '/hidden', 'DELETE', '3', {}],
  ]);
});

it('A3 手动重读时重复点人员分区不另读列表，迟到的响应不会让已消失的行重现', async () => {
  await open();
  status = 412;
  const second = { items: [original, generated, { ...unknown, departmentName: '第二版部门' }] };
  pending = (url) => (url === list ? Promise.resolve(Response.json(second)) : undefined);
  await remove();
  expect(revision).toBe(2);
  expect(row('hidden').textContent).toContain('第二版部门');
  expect(button('删除', row('manual')).disabled).toBe(true);

  const release = defer((url) => url === list);
  const start = reads.length;
  await click('重读最新版本');
  expect(reads.slice(start).filter((url) => url === detail || url === list)).toEqual([detail, list]);
  revision = 3;
  const third = { items: [generated, { ...unknown, departmentName: '第三版部门' }] };
  pending = (url) => (url === list ? Promise.resolve(Response.json(third)) : undefined);
  const beforeClick = reads.length;
  await click(view);
  const readsOnClick = reads.slice(beforeClick);
  const beforeRelease = row('hidden').textContent;
  const manualVisible = !!row('manual');
  expect(button('删除', row('hidden')).disabled).toBe(true);
  await release(second);
  expect(row('hidden').textContent).toBe(beforeRelease);
  expect(!!row('manual')).toBe(manualVisible);
  expect(readsOnClick).toEqual([]);
  expect(button('删除', row('hidden')).disabled).toBe(true);
  expect(writes).toHaveLength(1);

  await click('重读最新版本');
  expect(row('hidden').textContent).toContain('第三版部门');
  expect(row('manual')).toBeNull();
  expect(button('删除', row('hidden')).disabled).toBe(true);
  await click('已核对差异，继续编辑');
  expect(button('删除', row('hidden')).disabled).toBe(false);
  status = 200;
  await remove('hidden');
  expect(writes).toEqual([
    [endpoint + '/manual', 'DELETE', '1', {}],
    [endpoint + '/hidden', 'DELETE', '3', {}],
  ]);
});

it('A4 任职字段全部只读但有新增权和 Transfer.Hr 时，手工调动行可删除', async () => {
  recordMode = '字段只读';
  await open();
  expect(row('manual').textContent).toContain('合成员工甲');
  expect(button('删除', row('manual'))).toBeDefined();
  await remove();
  expect(writes).toEqual([[endpoint + '/manual', 'DELETE', '1', {}]]);
});

it.each(['仅摘要', '未加载'] as const)('A4 任职对象权限%s时行可读，不显示删除', async (mode) => {
  recordMode = mode;
  await open();
  expect(row('manual').textContent).toContain('合成员工甲');
  expect(button('删除', row('manual'))).toBeUndefined();
  expect(writes).toEqual([]);
});

it.each(['create', 'Transfer.Hr', '两项都有'])('A4 DEC-1541 任职权限场景 %s，手工行可读，按权显示删除', async (key) => {
  if (key !== '两项都有') readonly.add(key);
  await open();
  expect(row('manual').textContent).toContain('合成员工甲');
  if (key === '两项都有') expect(button('删除', row('manual')).disabled).toBe(false);
  else expect(button('删除', row('manual'))).toBeUndefined();
  expect(writes).toEqual([]);
});

it('A4 可见只读原因、隐藏职务与经理均不回发，不把缺失解释为清空', async () => {
  readonly.add('transferItems.reasonCode');
  hidden.add('transferItems.postId');
  hidden.add('transferItems.directManagerId');
  await open();
  expect(row('manual').cells[4]?.textContent).toBe('--');
  expect(row('manual').cells[6]?.textContent).toBe('--');
  expect(row('manual').textContent).toContain('平调原因');
  await fill();
  expect(field('调动原因')?.querySelector('input')).toBeNull();
  for (const key of ['职务', '直属经理', '虚线经理']) expect(field(key)).toBeUndefined();
  await click('保存');
  expect(writes).toEqual([[endpoint, 'POST', '1', minimum]]);
});
it.each(['employeeId', 'departmentId'])('A4 %s 只读没有新增入口、零写请求', async (key) => {
  readonly.add('transferItems.' + key);
  await open();
  expect(button(add)).toBeUndefined();
  expect(writes).toEqual([]);
});
it('A4 日期不可见不请求目录及候选', async () => {
  hidden.add('effectiveDate');
  hidden.add('approvalSubjectOrgId');
  await open();
  await click(add);
  expect(modal().textContent).toContain('原单生效日无权查看');
  expect(button('保存').disabled).toBe(true);
  expect(reads.filter((url) => url.startsWith('/api/tenant/employment/') || url.includes('/job/'))).toEqual([]);
});
it('A4 没有可见字段时直达不展示不请求', async () => {
  ORG_ADJUSTMENT_SECTION_FIELDS.transferItems.forEach((k) => hidden.add(k));
  await open();
  expect(button(view)).toBeUndefined();
  expect(reads).not.toContain(list);
  expect(reads.some((url) => url.startsWith(catalogPath))).toBe(false);
});
const headers = [
  '员工',
  '原部门',
  '目标部门',
  '职位',
  '职务',
  '职级',
  '直属经理',
  '虚线经理',
  '调动类型',
  '调动原因',
  '来源',
  '执行结果',
  '原因',
];
it.each(['transfer', 'detail'])('A5 %s 列序、名称、裁剪占位，生成行仅编辑页可改，删除确认不显示 ID', async (page) => {
  await open(page);
  const editor = page === 'transfer';
  const region = document.querySelector(`section[aria-label="${editor ? view : '人员调动明细'}"]`)!;
  expect(region).toBeTruthy();
  expect([...region.querySelectorAll('thead th')].map((el) => el.textContent)).toEqual(
    editor ? [...headers, '操作'] : headers,
  );
  expect(row('generated').textContent).toContain('系统生成');
  expect(row('generated').textContent).toContain('本单部门1新部门职位');
  expect(actionNames('generated')).toEqual(editor ? ['编辑'] : []);
  expect([...row('manual').cells].slice(0, 13).map((c) => c.textContent)).toEqual([
    '合成员工甲',
    '原部门甲',
    '已有部门',
    '（不在可见范围）',
    '合成职务',
    '合成职级',
    '合成经理',
    '--',
    '平调',
    '平调原因',
    '手工',
    '失败',
    '合成原因',
  ]);
  expect(document.body.textContent).not.toMatch(uuid);
  expect(region.textContent).not.toContain('978');

  if (!editor) expect(region.textContent).not.toContain('新增调动');
  expect(reads.some((url) => url.includes('person-candidates') || url.includes('/employment/employees?'))).toBe(false);
  expect(reads.filter((url) => url === detail + '/items/position')).toHaveLength(1);
  if (!editor) {
    expect(region.querySelectorAll('button')).toHaveLength(0);
    expect(
      document.querySelector('[aria-label="职位调整明细"]')!.compareDocumentPosition(region) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  }
  if (!editor) return;
  const actions = [...row('manual').querySelectorAll('button')];
  expect(actions.map((b) => (b.getAttribute('aria-label') ?? b.textContent)?.replace(/\s/g, ''))).toEqual([
    '编辑',
    '删除',
    '单行刷新基线',
  ]);
  await click('删除', row('manual'));
  expect(modal().textContent).toContain('合成员工甲');
  await click('取消');
  await click('删除', row('hidden'));
  expect(modal().textContent).not.toMatch(uuid);

  await click('取消');
  readonly.add('transferItems.reasonCode');
  await open();
  expect(button('删除', row('manual'))).toBeUndefined();
  hidden.add('transferItems.employeeId');
  hidden.add('transferItems.departmentId');
  hidden.add('transferItems.positionId');
  hidden.add('transferItems.directManagerId');
  await open();
  for (const index of [0, 1, 2, 3, 6, 7, 8]) expect(row('generated').cells[index]?.textContent).toBe('--');
  expect(document.body.textContent).not.toMatch(uuid);
});
it.each([undefined, 0, 3])('A6 详情和编辑器按 count=%s 读取，已发请求全部被裁剪时仍显示空表', async (n) => {
  count = n;
  empty = true;
  await open('detail');
  expect(reads.filter((u) => u === list)).toHaveLength(n ? 1 : 0);
  expect(!!document.querySelector('[aria-label="人员调动明细"]')).toBe(!!n);
  await click('去调整');
  await click(org);
  await click(job);
  expect(reads.filter((u) => u === list)).toHaveLength(n ? 1 : 0);
  await click(view);
  expect(reads.filter((u) => u === list)).toHaveLength(n ? 2 : 0);
  const region = document.querySelector(`section[aria-label="${view}"]`)!;
  expect(region.querySelector('table')).toBeTruthy();
  expect(region.querySelectorAll('tr[data-row-key]')).toHaveLength(0);
  expect(region.textContent).not.toContain('978');

  expect(button(add).disabled).toBe(false);
  expect([...region.querySelectorAll('button')].map((b) => b.textContent)).toEqual([add]);
  count = 3;
  empty = false;
  await click('换单');
  expect(button('删除', row('manual')).disabled).toBe(false);
  if (n) {
    for (const code of [400, 403, 404, 409, 413]) {
      status = code;
      await remove();
      expect(document.body.textContent).toContain(code === 413 ? '调动条数超限' : '保存被拒' + code);
      expect(document.body.textContent).not.toMatch(/undefined|978/);
      expect(row('manual').textContent).toContain('合成员工甲');
    }
    expect(writes).toEqual(
      Array.from({ length: 5 }, () => [collection + '/other/transfer-items/manual', 'DELETE', '7', {}]),
    );
  }
});
it('A6b 删除确认姓名晚到时关闭、换行、切去组织再回来都不恢复旧弹窗或写入', async () => {
  await open();
  const start = reads.length;
  const release = defer((url) => url.endsWith('/' + a));
  await click('删除', row('manual'));
  expect(reads.slice(start)).toContain('/api/tenant/personnel/employees/' + a);
  await click('取消');
  await click('删除', row('hidden'));
  expect(modal().textContent).not.toMatch(uuid);
  await click('取消');

  pending = undefined;
  await click(org);
  await click('编辑明细', row('new'));
  await release({ name: '迟到的姓名' });
  expect(document.querySelectorAll('.ant-modal')).toHaveLength(1);
  expect(modal().textContent).not.toContain('迟到的姓名');
  expect(button('确认删除')).toBeUndefined();
  expect(writes).toEqual([]);

  await click('取消');
  await click(view);
  expect(document.querySelectorAll('.ant-modal')).toHaveLength(0);
  expect(button('确认删除')).toBeUndefined();
  expect(writes).toEqual([]);
});

it.each([400, 403, 404, 409, 413])('A6 服务端拒绝 %s 原样显示，候选越出任职范围仍保留已填内容', async (code) => {
  status = code;
  await open();
  await fill();
  await pick('调动原因', '平调原因');
  await click('保存');
  expect(modal().textContent).toContain(code === 413 ? '调动条数超限' : '保存被拒' + code);
  expect(modal().textContent).not.toMatch(/undefined|978/);
  expect(field('员工')?.textContent).toContain('合成员工甲');
  expect(field('目标部门')!.querySelector('select')!.value).toBe('old');
  expect(field('调动原因')?.textContent).toContain('平调原因');
  expect(writes).toHaveLength(1);
});
it('A6b 删除确认姓名晚到时关闭、换行、打开新增都不恢复旧弹窗或写入', async () => {
  await open();
  const release = defer((url) => url.endsWith('/' + a));
  await click('删除', row('manual'));
  await click('取消');
  await click('删除', row('hidden'));
  expect(modal().textContent).not.toMatch(uuid);
  await click('取消');
  await click(add);
  await release({ name: '迟到的姓名' });
  expect(document.querySelectorAll('.ant-modal')).toHaveLength(1);
  expect(modal().textContent).not.toContain('迟到的姓名');
  expect(button('确认删除')).toBeUndefined();
  expect(writes).toEqual([]);
});
it('A6b 员工切换使迟到的经理候选作废，部门切换使迟到的职位候选作废', async () => {
  await open();
  const release = defer((url) => url.startsWith('/api/tenant/job/positions?'));
  await fill();
  pending = undefined;
  await pick('目标部门', '本单部门1');
  await release({ items: [{ id: inaccessible, name: '旧部门迟到职位' }] });
  expect((await options('职位')).map((o) => o.textContent)).not.toContain('旧部门迟到职位');
  await click('取消');
  let attempt = 0;
  const late = defer((url) => url.startsWith(employees + '?') && ++attempt > 1);
  await click(add);
  pending = undefined;
  await pick('员工', '合成员工乙');
  await late({ items: [{ id: inaccessible, name: '旧员工迟到经理' }] });
  expect((await options('直属经理')).map((o) => o.textContent)).not.toContain('旧员工迟到经理');
  expect(document.body.textContent).not.toMatch(uuid);
});

it('A3 冲突重读保留新增弹窗和输入，核对原单日期后才能按新版本提交', async () => {
  await open();
  await fill();
  await pick('调动原因', '平调原因');
  await pick('直属经理', '合成经理');
  status = 412;
  const start = reads.length;
  await click('保存');
  expect(reads.slice(start).filter((u) => u === detail || u === list)).toEqual([detail, list]);
  expect(modal().textContent).toContain(fixture.date);
  expect(modal().textContent).toContain(fixture.later);
  expect(button('保存').disabled).toBe(true);
  expect(field('员工')!.textContent).toContain('合成员工甲');
  expect(field('目标部门')!.querySelector('select')!.value).toBe('old');
  expect(field('调动类型')!.textContent).toContain('平调');
  expect(field('调动原因')!.textContent).toContain('平调原因');
  expect(field('直属经理')!.textContent).toContain('合成经理');
  expect(modal().textContent).not.toMatch(uuid);
  const body = { ...minimum, directManagerId: manager, reasonCode: 'lateral' };
  expect(writes).toEqual([[endpoint, 'POST', '1', body]]);
  await click('已核对差异，继续编辑', modal());
  status = 200;
  await click('保存');
  expect(writes[1]).toEqual([endpoint, 'POST', '2', body]);
});

it.each(['create', 'Transfer.Hr', '仅摘要', '未加载'] as const)('A4 任职权限不足 %s 不显示新增入口', async (mode) => {
  if (mode === '仅摘要' || mode === '未加载') recordMode = mode;
  else readonly.add(mode);
  await open();
  expect(button(add)).toBeUndefined();
  expect(writes).toEqual([]);
});

it('A4 任职字段只读不代替调整单权限，职位分区不可见不查询、不提交本单职位', async () => {
  recordMode = '字段只读';
  ORG_ADJUSTMENT_SECTION_FIELDS.positionItems.forEach((key) => hidden.add(key));
  await open();
  await fill();
  expect(field('本单职位')).toBeUndefined();
  expect(reads).not.toContain(detail + '/items/position');
  await click('保存');
  expect(writes).toEqual([[endpoint, 'POST', '1', minimum]]);
});

it('A6b 改用另一姓名查询，选中的员工不在候选里仍显示姓名，缺少姓名不显示 ID', async () => {
  await open();
  await fill();
  pending = (url) =>
    url.startsWith(employees + '?')
      ? Promise.resolve(Response.json({ items: [person(b), { id: inaccessible }] }))
      : undefined;
  await options('员工');
  const input = field('员工')!.querySelector('input')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '乙');
  await act(async () => {
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const query = reads.filter((url) => url.startsWith(employees + '?')).at(-1)!;
  expect(new URLSearchParams(query.split('?')[1]).get('name')).toBe('乙');
  expect(field('员工')!.querySelector('.ant-select-selection-item')!.textContent).toContain('合成员工甲');
  expect(document.body.textContent).not.toMatch(uuid);
});

it('A6 目录读取失败锁定保存，显示读取失败', async () => {
  pending = (url) =>
    url.startsWith(catalogPath)
      ? Promise.resolve(Response.json({ error: { code: 'UNAVAILABLE', message: '目录不可用' } }, { status: 503 }))
      : undefined;
  await open();
  await click(add);
  expect(modal().textContent).toContain('读取失败');
  expect(button('保存').disabled).toBe(true);
  expect(writes).toEqual([]);
});

it('A3 冲突关窗并确认后，重开按新日期读目录且不保留旧草稿', async () => {
  await open();
  await fill();
  status = 412;
  await click('保存');
  await click('取消');
  await click('已核对差异，继续编辑');
  await click(add);
  expect(field('员工')!.querySelector('.ant-select-selection-item')).toBeNull();
  expect(field('目标部门')!.querySelector('select')!.value).toBe('');
  expect(reads).toContain(catalogPath + '?initiator=hr&effectiveDate=' + fixture.later);
  expect(writes).toHaveLength(1);
});

it('A6b 旧日期的目录在删除冲突确认后才返回，不覆盖新日期的调动类型', async () => {
  const release = defer((url) => url.startsWith(catalogPath) && url.endsWith(fixture.date));
  await open();
  expect(reads).toContain(catalogPath + '?initiator=hr&effectiveDate=' + fixture.date);
  status = 412;
  await remove();
  await click('已核对差异，继续编辑');
  await click(add);
  await release({ types: [{ code: 'past', name: '旧类型', formId: 'oldForm' }], reasons: [] });
  expect((await options('调动类型')).map((el) => el.textContent)).toEqual(['平调', '晋升']);
  expect(writes).toEqual([[endpoint + '/manual', 'DELETE', '1', {}]]);
});

it('A3 HTTP 412 也按版本冲突重读，不能按拒绝直接重提', async () => {
  await open();
  await fill();
  const request = fetch;
  status = 412;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const result = await request(url, init);
    return url === endpoint ? Response.json(await result.json(), { status: 412 }) : result;
  });
  await click('保存');
  expect(button('保存').disabled).toBe(true);
  expect(modal().textContent).toContain(fixture.later);
  expect(button('已核对差异，继续编辑', modal()).disabled).toBe(false);
  expect(writes).toEqual([[endpoint, 'POST', '1', minimum]]);
});

it('A6 本单职位读取失败后保存被拒，显示 403 具体原因并保留输入，不自动重试', async () => {
  count = 0;
  const positions = detail + '/items/position';
  pending = (url) =>
    url === positions
      ? Promise.resolve(Response.json({ error: { code: 'UNAVAILABLE', message: '职位暂不可用' } }, { status: 503 }))
      : undefined;
  const reason = '没有该员工在目标部门的任职新增权限';
  const request = fetch;
  status = 403;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const result = await request(url, init);
    if (url !== endpoint || init.method !== 'POST') return result;
    return Response.json({ error: { code: 'FORBIDDEN', message: reason } }, { status: result.status });
  });
  await open();
  await fill();
  expect(modal().textContent).toContain('读取失败');
  await click('保存');
  expect(writes).toEqual([[endpoint, 'POST', '1', minimum]]);
  expect(reads.filter((url) => url === positions)).toHaveLength(1);
  expect(field('员工')?.textContent).toContain('合成员工甲');
  expect(field('目标部门')!.querySelector('select')!.value).toBe('old');
  expect(field('调动类型')?.textContent).toContain('平调');
  expect(modal().textContent).toContain(reason);
});

// 4c-2a 复用人员分区、权限与候选夹具。列表与回执分开，不能用 PATCH 回执代替重读。
const edit = '编辑明细';
const confirmEdit = '已核对差异，继续编辑';
const manualPath = endpoint + '/manual';
const manual = { ...original, positionItemId: null, positionId: position, departmentItemId: null };
type TransferRow = Record<string, unknown>;
function editResponses(first: TransferRow = manual, latest: TransferRow | null = first) {
  const request = fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = await request(url, init);
    if (url === list) {
      const item = revision === 1 ? first : latest;
      return Response.json({ items: item ? [item, generated] : [generated], section: 'transfer' });
    }
    if (url !== manualPath || init.method !== 'PATCH') return response;
    if (status === 412)
      return Response.json({ error: { code: 'PRECONDITION_FAILED', message: '版本过期' } }, { status });
    if (status === 409) {
      revision++;
      return Response.json({ error: { code: 'REVISION_CONFLICT', message: '版本冲突' } }, { status });
    }
    if (!response.ok) return response;
    return Response.json({ adjustmentId: 'adjust', revision, items: [{ id: 'manual' }] });
  });
}
async function startEdit(first?: TransferRow, latest?: TransferRow | null) {
  editResponses(first, latest);
  await open();
  await click(edit, row('manual'));
}
const selected = (label: string) => field(label)?.querySelector('.ant-select-selection-item')?.textContent;
async function clearChoice(label: string) {
  const clear = field(label)?.querySelector('.ant-select-clear');
  expect(clear, label).toBeTruthy();
  await act(async () => {
    clear!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
}
const patch = (body: object, version = 1) => [manualPath, 'PATCH', String(version), body];

it('E1 员工姓名只读，无改动零请求，只改直属经理仅发该键，成功后读回列表', async () => {
  const base = { ...manual, withEstablishment: true, linkage: { adjustSalary: true } };
  await startEdit(base, { ...base, departmentName: '保存后读回部门', directManagerId: b });
  expect(field('员工')?.textContent).toContain('合成员工甲');
  expect(field('员工')?.querySelector('input')).toBeNull();
  await click('保存');
  expect(writes).toEqual([]);
  await click(edit, row('manual'));
  await pick('直属经理', '合成员工乙');
  const from = reads.length;
  await click('保存');
  expect(writes).toEqual([patch({ directManagerId: b })]);
  expect(reads.slice(from).filter((url) => url === detail || url === list)).toEqual([detail, list]);
  expect(row('manual').textContent).toContain('保存后读回部门');
  expect(reads.some((url) => url.startsWith(employees + '?'))).toBe(true);
  expect(reads.some((url) => url.includes('person-candidates'))).toBe(false);
});

it.each(['lateral', 'any'])('E2 换部门清职位，换类型联动表单和原因 %s', async (reasonCode) => {
  await startEdit({ ...manual, reasonCode });
  expect(selected('职位')).toBe('现有职位');
  await pick('目标部门', '本单部门1');
  expect(selected('职位')).toBeUndefined();
  expect(selected('本单职位')).toBeUndefined();
  await pick('调动类型', '晋升');
  expect(selected('调动原因')).toBe(reasonCode === 'any' ? '通用原因' : undefined);
  await click('保存');
  const reason = reasonCode === 'any' ? {} : { reasonCode: null };
  expect(writes).toEqual([
    patch({ department: { itemId: 'new' }, positionId: null, transferTypeCode: 'up', formId: 'formB', ...reason }),
  ]);
});

it.each([true, false])('E2 下级字段可见=%s，只清可见的旧值，保留拒绝原文和选择', async (visible) => {
  const first: TransferRow = { ...manual };
  for (const key of ['positionId', 'reasonCode']) {
    (visible ? readonly : hidden).add('transferItems.' + key);
    if (!visible) delete first[key];
  }
  if (!visible) delete first.positionItemId;
  status = visible ? 403 : 400;
  await startEdit(first);
  await pick('目标部门', '本单部门1');
  await pick('调动类型', '晋升');
  await click('保存');
  const clear = visible ? { positionId: null, reasonCode: null } : {};
  expect(writes).toEqual([patch({ department: { itemId: 'new' }, transferTypeCode: 'up', formId: 'formB', ...clear })]);
  expect(modal().textContent).toContain('保存被拒' + status);
  expect(selected('调动类型')).toBe('晋升');
});

it('E3 职位和本单职位双向互换，只提交新引用', async () => {
  const next = { ...manual, positionId: null, positionItemId: 'copy' };
  await startEdit(manual, next);
  await pick('本单职位', '本单复制1');
  expect(selected('职位')).toBeUndefined();
  await click('保存');
  await click(edit, row('manual'));
  expect(selected('本单职位')).toBe('本单复制2');
  await pick('职位', '现有职位');
  expect(selected('本单职位')).toBeUndefined();
  await click('保存');
  expect(writes).toEqual([patch({ positionItemId: 'copy' }), patch({ positionId: position }, 2)]);
});

it('E3 虚线经理读回空不推断清空，撤销不提交，点清空按钮才发 null', async () => {
  await startEdit();
  expect(selected('虚线经理')).toBeUndefined();
  expect(button('清空虚线经理', modal()).getAttribute('aria-pressed')).toBe('false');
  await pick('虚线经理', '合成员工乙');
  await clearChoice('虚线经理');
  await click('保存');
  expect(writes).toEqual([]);
  await click(edit, row('manual'));
  await click('清空虚线经理', modal());
  await click('保存');
  expect(writes).toEqual([patch({ dottedManagerId: null })]);
});

it('E3 清空普通可空字段发 null，撤销虚线经理的选择恢复原值', async () => {
  await startEdit({ ...manual, dottedManagerId: manager });
  await pick('虚线经理', '合成员工乙');
  await clearChoice('虚线经理');
  expect(selected('虚线经理')).toBe('合成经理');
  for (const name of ['职务', '职级', '直属经理', '调动原因']) await clearChoice(name);
  await click('保存');
  expect(writes).toEqual([patch({ postId: null, levelId: null, directManagerId: null, reasonCode: null })]);
});

it.each(['仅经理', 'create', 'Transfer.Hr', '仅摘要', '全只读'])('E4 %s，手工行与生成行按权编辑', async (mode) => {
  if (mode === '仅摘要') recordMode = '仅摘要';
  if (mode === 'create' || mode === 'Transfer.Hr') readonly.add(mode);
  if (mode === '仅经理' || mode === '全只读') {
    for (const key of ORG_ADJUSTMENT_SECTION_FIELDS.transferItems)
      if (mode === '全只读' || key !== 'transferItems.directManagerId') readonly.add(key);
  }
  await open();
  if (mode === '仅经理') expect(actionNames('generated')).toEqual(['编辑']);
  else expect(button(edit, row('generated'))).toBeUndefined();
  if (mode !== '仅经理') return expect(button(edit, row('manual'))).toBeUndefined();
  expect(button(add)).toBeUndefined();
  await click(edit, row('manual'));
  await pick('直属经理', '合成员工乙');
  await click('保存');
  expect(writes).toEqual([patch({ directManagerId: b })]);
});

it.each([409, 412])('E5 %i 重读保留用户输入，未改取新值，缺字段提示无权，确认前禁止重提', async (code) => {
  const latest: TransferRow = { ...manual, reasonCode: 'any' };
  delete latest.directManagerId;
  delete latest.dottedManagerId;
  await startEdit(manual, latest);
  await pick('直属经理', '合成员工乙');
  status = code;
  await click('保存');
  expect(button('保存', modal()).disabled).toBe(true);
  expect(selected('直属经理')).toBe('合成员工乙');
  expect(selected('调动原因')).toBe('通用原因');
  expect(modal().querySelector('table')?.textContent).toContain('不在可见范围');
  expect(document.body.textContent).not.toMatch(uuid);
  expect(writes).toEqual([patch({ directManagerId: b })]);
  await click(confirmEdit, modal());
  status = 200;
  await click('保存');
  expect(writes).toEqual([patch({ directManagerId: b }), patch({ directManagerId: b }, 2)]);
});

it('E5 冲突时原行消失，显示不可用提示，不能确认或重发', async () => {
  await startEdit(manual, null);
  await pick('调动原因', '通用原因');
  status = 409;
  await click('保存');
  expect(modal().textContent).toContain('该明细已不存在或无权查看');
  expect(button(confirmEdit)).toBeUndefined();
  expect(button('保存', modal()).disabled).toBe(true);
  expect(writes).toHaveLength(1);
});

it('E6 只读区逐字段显示名称，引用不可见时显示隐藏文案，不从候选列表取名', async () => {
  for (const key of ORG_ADJUSTMENT_SECTION_FIELDS.transferItems)
    if (key !== 'transferItems.reasonCode') readonly.add(key);
  await startEdit({ ...manual, dottedManagerId: b });
  const labels = {
    员工: '合成员工甲',
    目标部门: '已有部门',
    职位: '现有职位',
    职务: '合成职务',
    职级: '合成职级',
    直属经理: '合成经理',
    虚线经理: '合成员工乙',
    调动类型: '平调',
  };
  for (const [label, name] of Object.entries(labels)) {
    expect(field(label)?.textContent, label).toContain(name);
    expect(field(label)?.querySelector('input,select')).toBeNull();
  }
  expect(reads.some((url) => url.startsWith(employees + '?'))).toBe(false);
  expect(document.body.textContent).not.toMatch(uuid);
  await click('取消');
  await click('换单');
  await click(edit, row('hidden'));
  expect(field('员工')?.textContent).toContain('不在可见范围');
  expect(field('职位')?.textContent).toContain('不在可见范围');
  expect(document.body.textContent).not.toMatch(uuid);
});

it('E6 核对区逐项显示名称，含本单引用、被裁剪引用和用户改动', async () => {
  const latest = {
    ...manual,
    departmentId: null,
    departmentItemId: 'new',
    departmentName: null,
    positionId: null,
    positionItemId: local,
    postId: null,
    levelId: inaccessible,
    directManagerId: null,
    dottedManagerId: manager,
    transferTypeCode: 'up',
    formId: 'formB',
    reasonCode: 'promotion',
  };
  await startEdit(manual, latest);
  await pick('直属经理', '合成员工乙');
  status = 409;
  await click('保存');
  const entries = [...modal().querySelectorAll('table tbody tr')];
  const columns = (label: string) => entries.find((r) => r.querySelector('td')?.textContent === label)?.textContent;
  for (const [label, expected] of Object.entries({
    目标部门: ['已有部门', '本单部门2'],
    职位: ['现有职位'],
    本单职位: ['新部门职位'],
    职务: ['合成职务'],
    职级: ['合成职级', '不在可见范围'],
    直属经理: ['合成经理', '合成员工乙'],
    虚线经理: ['合成经理'],
    调动类型: ['平调', '晋升'],
    调动原因: ['平调原因', '晋升原因'],
  })) {
    for (const name of expected) expect(columns(label), label).toContain(name);
  }
  expect(field('员工')?.textContent).toContain('合成员工甲');
  expect(document.body.textContent).not.toMatch(uuid);
  expect(modal().textContent).not.toMatch(/formA|formB|lateral|promotion|"move"|"up"|"old"|"new"/);
});

it('E7 旧部门、类型、原因及本单职位已不在候选中，仍能只改直属经理', async () => {
  await startEdit({ ...original, departmentId: inaccessible, transferTypeCode: 'expired', reasonCode: 'gone' });
  expect(modal().textContent).not.toMatch(/expired|gone/);
  expect(document.body.textContent).not.toMatch(uuid);
  await pick('直属经理', '合成员工乙');
  await click('保存');
  expect(writes).toEqual([patch({ directManagerId: b })]);
});

it('E8 弹窗期间重读列表不丢草稿，旧部门晚到的候选作废，关窗重开不串输入', async () => {
  const release = defer((url) => url.startsWith('/api/tenant/job/positions?'));
  await startEdit();
  pending = undefined;
  await pick('目标部门', '本单部门1');
  await release({ items: [{ id: inaccessible, name: '旧部门迟到职位' }] });
  expect((await options('职位')).map((o) => o.textContent)).not.toContain('旧部门迟到职位');
  await pick('直属经理', '合成员工乙');
  status = 409;
  await click('保存');
  expect(reads.filter((url) => url === list)).toHaveLength(2);
  expect(field('目标部门')?.querySelector('select')?.value).toBe('new');
  expect(selected('直属经理')).toBe('合成员工乙');
  await click(confirmEdit, modal());
  await click('取消');
  await click(edit, row('manual'));
  expect(selected('直属经理')).toBe('合成经理');
  expect(field('目标部门')?.querySelector('select')?.value).toBe('old');
  expect(selected('职位')).toBe('现有职位');
  expect(document.body.textContent).not.toMatch(uuid);
});

it('E10 DEC-1575 原职位被裁剪，只换部门不带职位，400 原文及输入留在编辑器', async () => {
  const first: TransferRow = { ...manual };
  hidden.add('transferItems.positionId');
  delete first.positionId;
  delete first.positionItemId;
  const request = fetch;
  const message = '职位必须属于任职部门';
  status = 400;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = await request(url, init);
    if (url === detail + '/preview') {
      const preview = await response.json();
      preview.roots.push({ key: 'next', orgId: 'next', name: '合成新部门', mark: null, masked: [], children: [] });
      return Response.json(preview);
    }
    if (url === manualPath && init.method === 'PATCH')
      return Response.json({ error: { code: 'VALIDATION_FAILED', message } }, { status: 400 });
    return response;
  });
  await startEdit(first);
  const editor = modal();
  expect(field('职位')).toBeUndefined();
  expect(field('本单职位')).toBeUndefined();
  await pick('目标部门', '合成新部门');
  await click('保存');
  expect(writes).toEqual([patch({ department: { orgId: 'next' } })]);
  expect(modal()).toBe(editor);
  expect(editor.textContent).toContain(message);
  expect(field('目标部门')?.querySelector('select')?.value).toBe('next');
  expect(selected('直属经理')).toBe('合成经理');
  expect(button('保存', editor).disabled).toBe(false);
});

it('E5 原因为空，用户填写后冲突重读缺键，不能把裁剪解释为仍为空', async () => {
  const first = { ...manual, reasonCode: null };
  const latest: TransferRow = { ...first };
  delete latest.reasonCode;
  await startEdit(first, latest);
  await pick('调动原因', '通用原因');
  status = 409;
  await click('保存');
  const reason = [...modal().querySelectorAll('tbody tr')].find(
    (tr) => tr.querySelector('td')?.textContent === '调动原因',
  );
  expect(reason?.textContent).toContain('不在可见范围');
  expect(reason?.textContent).toContain('通用原因');
  expect(selected('调动原因')).toBe('通用原因');
  expect(writes).toEqual([patch({ reasonCode: 'any' })]);
});

it('E7 原本单职位未改，改职务与其可见职务不符仍要拦截', async () => {
  await startEdit({ ...manual, positionId: null, positionItemId: 'copy' });
  await pick('职务', '其他职务');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await click('保存');
    // AntD 的 ItemHolder、ErrorList 依次通过零延迟任务发布校验提示。
    await act(() => vi.advanceTimersByTimeAsync(0));
    await act(() => vi.advanceTimersByTimeAsync(0));
  } finally {
    vi.useRealTimers();
  }
  expect(writes).toEqual([]);
  expect(modal().textContent).toContain('职务与本单职位的职务不一致');
});

it('E6 编辑结果未知时回查原单只显示名称，保持锁定和草稿，不重复提交', async () => {
  await startEdit();
  await pick('直属经理', '合成员工乙');
  status = 0;
  await click('保存');
  await click('回查原单', modal());
  expect(modal().querySelector('table')?.textContent).toContain('合成经理');
  expect(selected('直属经理')).toBe('合成员工乙');
  expect(button('保存', modal()).disabled).toBe(true);
  expect(document.body.textContent).not.toMatch(uuid);
  expect(writes).toEqual([patch({ directManagerId: b })]);
});

it('E2 换部门和类型时只读旧职位、旧原因也从草稿中消失，拒绝后不回弹', async () => {
  readonly.add('transferItems.positionId');
  readonly.add('transferItems.reasonCode');
  await startEdit();
  expect(field('职位')?.textContent).toContain('现有职位');
  expect(field('调动原因')?.textContent).toContain('平调原因');
  await pick('目标部门', '本单部门1');
  await pick('调动类型', '晋升');
  expect(field('职位')?.textContent).toContain('--');
  expect(field('调动原因')?.textContent).toContain('--');
  status = 403;
  await click('保存');
  expect(field('职位')?.textContent).toContain('--');
  expect(field('调动原因')?.textContent).toContain('--');
  expect(modal().textContent).toContain('保存被拒403');
});

it('P2-3 核对区按重读生效日解析最新职位、类型和原因，旧值仍按原日', async () => {
  const future = crypto.randomUUID();
  const newPosition = '/api/tenant/job/positions/' + future + '?asOf=';
  const latest = { ...manual, positionId: future, transferTypeCode: 'later', reasonCode: 'laterReason' };
  pending = (url) => {
    if (url === newPosition + fixture.later) return Promise.resolve(Response.json({ id: future, name: '次日职位' }));
    if (url === catalogPath + '?initiator=hr&effectiveDate=' + fixture.later)
      return Promise.resolve(
        Response.json({
          ...catalog,
          types: [{ code: 'later', name: '次日类型', formId: 'formC' }],
          reasons: [{ code: 'laterReason', name: '次日原因', transferTypeCode: 'later' }],
        }),
      );
  };
  await startEdit(manual, latest);
  await pick('直属经理', '合成员工乙');
  status = 409;
  await click('保存');
  const rows = [...modal().querySelectorAll('tbody tr')];
  for (const [label, before, after] of [
    ['职位', '现有职位', '次日职位'],
    ['调动类型', '平调', '次日类型'],
    ['调动原因', '平调原因', '次日原因'],
  ]) {
    const cells = rows.find((r) => r.querySelector('td')?.textContent === label)?.querySelectorAll('td');
    expect(cells?.[1]?.textContent).toContain(before);
    expect(cells?.[2]?.textContent).toContain(after);
    expect(cells?.[2]?.textContent).not.toContain('不在可见范围');
  }
  expect(reads).not.toContain(newPosition + fixture.date);
  expect(document.body.textContent).not.toMatch(uuid);
  expect(writes).toEqual([patch({ directManagerId: b })]);
});

async function saveManagerOnly() {
  expect(document.body.textContent).not.toMatch(uuid);
  await pick('直属经理', '合成员工乙');
  await click('保存');
  expect(writes).toEqual([patch({ directManagerId: b })]);
}

it.each(['停用', '预览无名称'])('P2-4 部门%s时显示明细披露的当前名称，不扩展可选部门', async (mode) => {
  const stopped = mode === '停用';
  if (!stopped) {
    const request = fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const response = await request(url, init);
      if (url !== detail + '/preview') return response;
      const preview = await response.json();
      preview.roots[0].name = null;
      return Response.json(preview);
    });
  }
  await startEdit({ ...manual, departmentId: stopped ? 'stop' : 'old', departmentName: '明细返回的部门' });
  expect(row('manual').textContent).toContain('明细返回的部门');
  const select = field('目标部门')!.querySelector('select')!;
  expect(select.selectedOptions[0]?.textContent).toBe('明细返回的部门');
  expect([...select.options].filter((option) => !option.disabled).map((option) => option.value)).toEqual([
    '',
    'old',
    'new',
  ]);
  await saveManagerOnly();
});

it('P2-4 调动类型被裁剪时保留可见的当前原因，只可选通用原因', async () => {
  hidden.add('transferItems.employeeId');
  const first: TransferRow = { ...manual };
  delete first.employeeId;
  delete first.transferTypeCode;
  delete first.formId;
  await startEdit(first);
  expect(row('manual').textContent).toContain('平调原因');
  expect(field('调动类型')).toBeUndefined();
  expect(selected('调动原因')).toBe('平调原因');
  expect((await options('调动原因')).map((el) => el.textContent)).toEqual(['通用原因']);
  await saveManagerOnly();
});

it('P2-4 部门被裁剪时保留可见的当前本单职位，不额外开放候选', async () => {
  hidden.add('transferItems.departmentId');
  const first: TransferRow = { ...manual, positionId: null, positionItemId: local };
  delete first.departmentId;
  delete first.departmentItemId;
  delete first.departmentName;
  await startEdit(first);
  expect(row('manual').textContent).toContain('新部门职位');
  expect(field('目标部门')).toBeUndefined();
  expect(selected('本单职位')).toBe('新部门职位');
  expect(await options('本单职位')).toHaveLength(0);
  await saveManagerOnly();
});

it('P2-5 断网回查原单只展示原职位，不能盖掉换部门时已清空的只读职位', async () => {
  readonly.add('transferItems.positionId');
  await startEdit();
  await pick('目标部门', '本单部门1');
  expect(field('职位')?.textContent).toContain('--');
  status = 0;
  await click('保存');
  await click('回查原单', modal());
  expect(modal().querySelector('table')?.textContent).toContain('现有职位');
  expect(field('职位')?.textContent).toContain('--');
  expect(field('目标部门')!.querySelector('select')!.value).toBe('new');
  expect(button('保存', modal()).disabled).toBe(true);
  expect(writes).toEqual([patch({ department: { itemId: 'new' }, positionId: null })]);
});

it('P2-6 回查人员列表途中关窗，迟到结果不发布，同一命令仍锁定且可再次回查', async () => {
  await open();
  await click(edit, row('manual'));
  await pick('直属经理', '合成员工乙');
  status = 0;
  await click('保存');
  const release = defer((url) => url === list);
  await click('回查原单', modal());
  expect(reads.filter((url) => url === list)).toHaveLength(2);
  await click('取消', modal());
  expect(button(add).disabled).toBe(true);
  pending = undefined;
  await release({ items: [{ ...original, departmentName: '迟到的部门' }] });
  expect(row('manual').textContent).toContain('已有部门');
  expect(row('manual').textContent).not.toContain('迟到的部门');
  expect(button('删除', row('manual')).disabled).toBe(true);
  pending = (url) =>
    url === list
      ? Promise.resolve(Response.json({ items: [{ ...original, departmentName: '新回查部门' }] }))
      : undefined;
  await click('回查原单');
  expect(row('manual').textContent).toContain('新回查部门');
  expect(reads.filter((url) => url === list)).toHaveLength(3);
  expect(button(add).disabled).toBe(true);
  expect(writes).toEqual([patch({ directManagerId: b })]);
});

it.each([true, false])('P2-7 本单职位调整类型被裁剪、职务可见=%s，不一致时按披露结果处理', async (visible) => {
  hidden.add('positionItems.adjustType');
  if (!visible) hidden.add('positionItems.postId');
  const item = { id: 'copy', name: '本单复制1', orgId: 'old', ...(visible && { postId: post }) };
  pending = (url) =>
    url === detail + '/items/position' ? Promise.resolve(Response.json({ items: [item] })) : undefined;
  await startEdit({ ...manual, positionId: null, positionItemId: 'copy' });
  expect(field('本单职位')?.textContent).toContain('本单复制1');
  expect(field('本单职位')?.querySelector('input')).toBeNull();
  await pick('职务', '其他职务');
  status = 400;
  await click('保存');
  if (visible) expect(writes).toEqual([]);
  else {
    expect(writes).toEqual([patch({ postId: 'otherPost' })]);
    expect(modal().textContent).toContain('保存被拒400');
    expect(button('保存', modal()).disabled).toBe(false);
  }
});

it('P2-8 显式清空虚线经理不再提示继承，撤销后恢复提示，清空仍只发 null', async () => {
  await startEdit();
  const placeholder = () => field('虚线经理')?.querySelector('.ant-select')?.textContent;
  expect(placeholder()).toContain('按调动表单');
  await click('清空虚线经理', modal());
  expect(placeholder()).not.toContain('按调动表单');
  await click('清空虚线经理', modal());
  expect(placeholder()).toContain('按调动表单');
  await click('清空虚线经理', modal());
  await click('保存');
  expect(writes).toEqual([patch({ dottedManagerId: null })]);
});

// DEC-1578 第二轮。列表与表单都应按实际引用显示名称，不改变联动候选或差量。
async function conflictOnManager() {
  await pick('直属经理', '合成员工乙');
  status = 409;
  await click('保存');
  expect(button('保存', modal()).disabled).toBe(true);
  expect(selected('直属经理')).toBe('合成员工乙');
  expect(writes).toEqual([patch({ directManagerId: b })]);
}

async function confirmManagerOnly() {
  expect(document.body.textContent).not.toMatch(uuid);
  status = 200;
  await click('保存');
  expect(writes).toEqual([patch({ directManagerId: b }), patch({ directManagerId: b }, 2)]);
}

it('R2 P2-4 目标部门重读后改为已停用部门，按回填值显示名称且不扩展候选', async () => {
  const first = { ...manual, positionId: null };
  await startEdit(first, { ...first, departmentId: 'stop', departmentName: '停用部门' });
  const department = () => field('目标部门')!.querySelector('select')!;
  expect(department().selectedOptions[0]?.textContent).toBe('已有部门');
  await conflictOnManager();
  expect(row('manual').cells[2]?.textContent).toBe('停用部门');
  expect(department().value).toBe('stop');
  expect(department().selectedOptions[0]?.textContent).toBe('停用部门');
  await click(confirmEdit, modal());
  expect([...department().options].filter((o) => !o.disabled).map((o) => o.value)).toEqual(['', 'old', 'new']);
  await confirmManagerOnly();
});

it('R2 P2-4 调动类型被裁剪，409 后按已披露的新原因显示，仍只可选通用原因', async () => {
  hidden.add('transferItems.employeeId');
  const first: TransferRow = { ...manual };
  delete first.employeeId;
  delete first.transferTypeCode;
  delete first.formId;
  await startEdit(first, { ...first, reasonCode: 'promotion' });
  expect(field('调动类型')).toBeUndefined();
  expect(selected('调动原因')).toBe('平调原因');
  await conflictOnManager();
  expect(row('manual').cells[9]?.textContent).toBe('晋升原因');
  expect(selected('调动原因')).toBe('晋升原因');
  await click(confirmEdit, modal());
  expect((await options('调动原因')).map((el) => el.textContent)).toEqual(['通用原因']);
  await confirmManagerOnly();
});

it('R2 P2-4 部门被裁剪，409 后按新本单职位显示，候选仍为空', async () => {
  hidden.add('transferItems.departmentId');
  const first: TransferRow = { ...manual, positionId: null, positionItemId: local };
  delete first.departmentId;
  delete first.departmentItemId;
  delete first.departmentName;
  await startEdit(first, { ...first, positionItemId: 'copy' });
  expect(field('目标部门')).toBeUndefined();
  expect(selected('本单职位')).toBe('新部门职位');
  await conflictOnManager();
  expect(row('manual').cells[3]?.textContent).toBe('本单复制2');
  expect(selected('本单职位')).toBe('本单复制2');
  await click(confirmEdit, modal());
  expect(await options('本单职位')).toHaveLength(0);
  await confirmManagerOnly();
});

it('R2 P2-4 我的部门已不在预览时，不能把另一窗口的新部门名配给我的选择', async () => {
  const first = { ...manual, positionId: null };
  await startEdit(first, { ...first, departmentId: 'stop', departmentName: '另一窗口部门' });
  await pick('目标部门', '本单部门1');
  pending = (url) =>
    url === detail + '/preview'
      ? Promise.resolve(Response.json({ effectiveDate: fixture.later, roots: [] }))
      : undefined;
  status = 409;
  await click('保存');
  expect(row('manual').cells[2]?.textContent).toBe('另一窗口部门');
  const department = field('目标部门')!.querySelector('select')!;
  expect(department.value).toBe('new');
  expect(department.selectedOptions[0]?.textContent).not.toContain('另一窗口部门');
  expect(department.selectedOptions[0]?.textContent).not.toContain('已有部门');
  expect(document.body.textContent).not.toMatch(uuid);
  expect(writes).toEqual([patch({ department: { itemId: 'new' } })]);
});

it.each(['succeeded', 'failed', 'not_executed', 'pending'] as const)(
  'R2 P2-5 原职位只读，断网回查再查询结果 %s，不能带回联动清空的旧职位',
  async (outcome) => {
    readonly.add('transferItems.positionId');
    const saved = { ...manual, departmentId: null, departmentItemId: 'new', departmentName: null, positionId: null };
    await startEdit(manual, saved);
    await pick('目标部门', '本单部门1');
    status = 0;
    await click('保存');
    await click('回查原单', modal());
    expect(modal().querySelector('table')?.textContent).toContain('现有职位');
    expect(field('职位')?.textContent).toContain('--');
    pending = (url) => {
      if (!url.includes('/commands/')) return;
      if (outcome === 'pending')
        return Promise.resolve(Response.json({ error: { code: 'NOT_FOUND', message: '暂未查到' } }, { status: 404 }));
      if (outcome === 'succeeded') revision = 2;
      return Promise.resolve(
        Response.json({
          commandId: url.split('/').at(-2),
          commandType: 'PATCH ' + collection + '/:id/transfer-items/:id',
          businessId: outcome === 'succeeded' ? 'adjust' : null,
          businessType: null,
          revision: outcome === 'succeeded' ? revision : null,
          status: outcome,
          httpStatus: { succeeded: 200, failed: 400, not_executed: 503 }[outcome],
          completedAt: fixture.date + 'T12:00:00.000Z',
        }),
      );
    };
    await click('查询结果', modal());
    expect(writes).toEqual([patch({ department: { itemId: 'new' }, positionId: null })]);
    expect(reads.filter((url) => url.includes('/commands/'))).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(uuid);
    if (outcome === 'succeeded') {
      expect(button(add).disabled).toBe(false);
      expect(row('manual').cells[2]?.textContent).toBe('本单部门2');
      expect(row('manual').cells[3]?.textContent).toBe('--');
      expect(field('职位')).toBeUndefined();
      return;
    }
    const hint = {
      failed: '已确认原命令未执行成功',
      not_executed: '已确认原命令未执行，',
      pending: '暂未查到本次命令的结果',
    };
    expect(modal().textContent).toContain(hint[outcome]);
    expect(button('保存', modal()).disabled).toBe(outcome === 'pending');
    expect(field('目标部门')!.querySelector('select')!.value).toBe('new');
    expect(field('职位')?.textContent).toContain('--');
    expect(field('职位')?.textContent).not.toContain('现有职位');
  },
);

it.each([
  ['全部可见', []],
  ['名称', ['name']],
  ['调整类型', ['adjustType']],
  ['所属部门', ['orgId']],
  ['名称和调整类型', ['name', 'adjustType']],
  ['名称和所属部门', ['name', 'orgId']],
  ['调整类型和所属部门', ['adjustType', 'orgId']],
  ['名称、调整类型和所属部门', ['name', 'adjustType', 'orgId']],
  ['职务', ['postId']],
  ['名称和职务', ['name', 'postId']],
] as const)('R2 P2-7 本单职位字段权限 %s，只有职务可见时才提前拦截冲突', async (_, cuts) => {
  const item: TransferRow = { id: 'copy', name: '本单复制1', adjustType: 4, orgId: 'old', postId: post };
  for (const key of cuts) {
    hidden.add('positionItems.' + key);
    delete item[key];
  }
  const positions = detail + '/items/position';
  pending = (url) => (url === positions ? Promise.resolve(Response.json({ items: [item] })) : undefined);
  await startEdit({ ...manual, positionId: null, positionItemId: 'copy' });
  const label = item.name ? '本单复制1' : '（不在可见范围）';
  expect(row('manual').cells[3]?.textContent).toBe(label);
  expect(field('本单职位')?.textContent).toContain(label);
  expect(document.body.textContent).not.toMatch(uuid);
  await pick('职务', '其他职务');
  status = 400;
  await click('保存');
  if (item.postId) expect(writes).toEqual([]);
  else {
    expect(writes).toEqual([patch({ postId: 'otherPost' })]);
    expect(modal().textContent).toContain('保存被拒400');
    expect(button('保存', modal()).disabled).toBe(false);
  }
  expect(reads.filter((url) => url === positions)).toHaveLength(item.name ? 2 : Number(!!item.postId));
  expect(document.body.textContent).not.toMatch(uuid);
});

// DEC-1583 第三轮。职位明细接口按组织调整字段投影，不替前端过滤职位对象的字段权。
const localRow = { ...manual, positionId: null, positionItemId: 'copy' };
const positionPath = detail + '/items/position';
for (const entry of ['改职务', '改选本单职位']) {
  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])('R3-a ' + entry + '，调整明细职务可见=%s，职位对象职务可见=%s', async (detailVisible, objectVisible) => {
    if (!objectVisible) hidden.add('postId');
    if (!detailVisible) {
      hidden.add('positionItems.postId');
      const item = { id: 'copy', name: '本单复制1', adjustType: 4, orgId: 'old' };
      pending = (url) => (url === positionPath ? Promise.resolve(Response.json({ items: [item] })) : undefined);
    }
    const existing = entry === '改职务';
    await startEdit(existing ? localRow : { ...manual, postId: 'otherPost' });
    if (existing) await pick('职务', '其他职务');
    else await pick('本单职位', '本单复制1');
    status = 400;
    if (detailVisible && objectVisible) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await click('保存');
        await act(() => vi.advanceTimersByTimeAsync(0));
        await act(() => vi.advanceTimersByTimeAsync(0));
      } finally {
        vi.useRealTimers();
      }
      expect(writes).toEqual([]);
      expect(modal().textContent).toContain('职务与本单职位的职务不一致');
    } else {
      await click('保存');
      expect(writes).toEqual([patch(existing ? { postId: 'otherPost' } : { positionItemId: 'copy' })]);
      expect(modal().textContent).toContain('保存被拒400');
      expect(modal().textContent).not.toContain('职务与本单职位的职务不一致');
      expect(button('保存', modal()).disabled).toBe(false);
    }
    expect(document.body.textContent).not.toMatch(uuid);
  });
}

const positionReads = () => reads.filter((url) => url === positionPath).length;
for (const candidates of [true, false]) {
  it.each([
    ['本单职位', localRow],
    ['普通职位', manual],
    ['未填职位', { ...manual, positionId: null }],
  ] as const)('R3-b 本单候选=' + candidates + '，%s 只改经理，按需读取职位', async (_, first) => {
    if (!candidates) hidden.add('positionItems.name');
    editResponses(first);
    await open();
    const before = positionReads();
    const needed = candidates || !!first.positionItemId;
    if (!needed) defer((url) => url === positionPath);
    await click(edit, row('manual'));
    expect.soft(positionReads() - before).toBe(Number(needed));
    expect.soft(button('保存', modal()).disabled).toBe(false);
    expect(field('直属经理')?.querySelector('input')?.disabled).toBe(false);
    if (candidates) expect((await options('本单职位')).map((item) => item.textContent)).toEqual(['本单复制1']);
    await pick('直属经理', '合成员工乙');
    await click('保存');
    expect(writes).toEqual([patch({ directManagerId: b })]);
    if (!needed) expect(positionReads()).toBe(0);
  });
}

it('R3-b 不列候选，普通职位在 409 重读后换成本单职位，读取职务并在提交前拦下不一致', async () => {
  hidden.add('positionItems.name');
  await startEdit(manual, localRow);
  expect.soft(positionReads()).toBe(0);
  await conflictOnManager();
  expect(positionReads()).toBeGreaterThan(0);
  await click(confirmEdit, modal());
  expect(field('本单职位')?.textContent).toContain('（不在可见范围）');
  await pick('职务', '其他职务');
  status = 400;
  await click('保存');
  expect(writes).toEqual([patch({ directManagerId: b })]);
  expect(document.body.textContent).not.toMatch(uuid);
});

async function confirmedSecondVersion() {
  const latest = { ...manual, departmentName: '第二版部门' };
  await startEdit(manual, latest);
  await conflictOnManager();
  expect(row('manual').cells[2]?.textContent).toBe('第二版部门');
  await click(confirmEdit, modal());
  expect(modal().textContent).not.toContain('原单当前值');
  revision = 3;
  latest.departmentName = '第三版部门';
  return reads.filter((url) => url === list).length;
}

const managerSaves = [patch({ directManagerId: b }), patch({ directManagerId: b }, 2)];
it('R3-c 确认 409 后再次提交，在途时不能把第二版标为原单当前值', async () => {
  const before = await confirmedSecondVersion();
  const request = fetch;
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  status = 403;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const result = await request(url, init);
    if (url === manualPath) await hold;
    return result;
  });
  await click('保存');
  try {
    expect(writes).toEqual(managerSaves);
    expect(button('保存', modal()).disabled).toBe(true);
    expect(reads.filter((url) => url === list)).toHaveLength(before);
    expect(modal().textContent).not.toContain('原单当前值');
  } finally {
    await act(async () => release());
  }
});

it.each([403, 0])('R3-c 确认 409 后再次保存返回 %s，未主动回查不展示原单当前值', async (code) => {
  const before = await confirmedSecondVersion();
  status = code;
  await click('保存');
  expect(writes).toEqual(managerSaves);
  expect(reads.filter((url) => url === list)).toHaveLength(before);
  if (code) expect(modal().textContent).toContain('保存被拒403');
  else expect(button('回查原单', modal()).disabled).toBe(false);
  expect(modal().textContent).not.toContain('原单当前值');
  expect(modal().querySelector('table')).toBeNull();
});

function checkThirdVersion() {
  expect(modal().textContent).toContain('原单当前值');
  expect(modal().querySelector('table')?.textContent).toContain('第三版部门');
  expect(modal().querySelector('table')?.textContent).not.toContain('第二版部门');
  expect(selected('直属经理')).toBe('合成员工乙');
  expect(document.body.textContent).not.toMatch(uuid);
}

it.each(['failed', 'not_executed', 'pending'] as const)(
  'R3-c 确认 409 后断网，主动回查第三版，查询结果 %s 后仍展示本次快照，新命令不继承',
  async (outcome) => {
    const before = await confirmedSecondVersion();
    status = 0;
    await click('保存');
    await click('回查原单', modal());
    expect(reads.filter((url) => url === list)).toHaveLength(before + 1);
    checkThirdVersion();
    pending = (url) => {
      if (!url.includes('/commands/')) return;
      if (outcome === 'pending')
        return Promise.resolve(Response.json({ error: { code: 'NOT_FOUND', message: '暂未查到' } }, { status: 404 }));
      return Promise.resolve(
        Response.json({
          commandId: url.split('/').at(-2),
          commandType: 'PATCH ' + collection + '/:id/transfer-items/:id',
          businessId: null,
          businessType: null,
          revision: null,
          status: outcome,
          httpStatus: outcome === 'failed' ? 400 : 503,
          completedAt: fixture.later + 'T12:00:00.000Z',
        }),
      );
    };
    await click('查询结果', modal());
    const hint = {
      failed: '已确认原命令未执行成功',
      not_executed: '已确认原命令未执行，',
      pending: '暂未查到本次命令的结果',
    };
    expect(modal().textContent).toContain(hint[outcome]);
    expect(button('保存', modal()).disabled).toBe(outcome === 'pending');
    checkThirdVersion();
    expect(writes).toEqual(managerSaves);
    if (outcome === 'pending') return;
    await click('保存');
    expect(writes).toEqual([...managerSaves, patch({ directManagerId: b }, 2)]);
    expect(button('回查原单', modal()).disabled).toBe(false);
    expect(reads.filter((url) => url === list)).toHaveLength(before + 1);
    expect(modal().textContent).not.toContain('原单当前值');
    expect(modal().querySelector('table')).toBeNull();
  },
);

// 4c-2b：表格按钮按可访问名称核对，手工与系统行共用一张单据。
const rebaseLabel = '单行刷新基线';
const rebaseUrl = list + '/manual/rebase';
const orgPath = detail + '/items/org';
const generatedUrl = endpoint + '/generated';
const generatedPatch = (body: object, version = 1) => [generatedUrl, 'PATCH', String(version), body];
const sourceRow = { id: generated.generatedByItemId, adjustType: 3, batchTransfer: true };
const ordinary = {
  ...manual,
  id: generated.id,
  generatedByItemId: sourceRow.id,
  generatedReason: generated.generatedReason,
};
const actionNames = (id: string) =>
  [...row(id).querySelectorAll('button')].map((el) =>
    (el.getAttribute('aria-label') ?? el.textContent)?.replace(/\s/g, ''),
  );
const orgReads = () => reads.filter((url) => url === orgPath).length;
async function editGenerated() {
  const target = row('generated').querySelector<HTMLButtonElement>('button[aria-label="编辑"]');
  expect(target?.disabled, '停用转移生成行编辑入口').toBe(false);
  await act(async () => target!.click());
}

// 409 REVISION_CONFLICT 使用原夹具的 412 分支。业务拒绝沿用 CONFLICT，不自动核对。
function transferResponses(first: TransferRow[], latest = first) {
  const request = fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = await request(url, init);
    if (url === list) return Response.json({ items: revision === 1 ? first : latest, section: 'transfer' });
    if (url !== rebaseUrl && url !== generatedUrl) return response;
    if (!response.ok) return response;
    const id = url === rebaseUrl ? 'manual' : 'generated';
    return Response.json({ adjustmentId: 'adjust', revision, items: [{ id }] });
  });
}

it.each([
  ['部门', { department: { orgId: 'old' } }],
  ['直属经理', { directManagerId: a }],
  ['虚线经理', { dottedManagerId: manager }],
  ['三项', { department: { orgId: 'old' }, directManagerId: a, dottedManagerId: manager }],
] as const)('S1 生成行只开三项，修改%s精确提交，不清本单职位', async (mode, body) => {
  transferResponses([generated]);
  await open();
  await editGenerated();
  const values = {
    员工: '合成员工乙',
    本单职位: '新部门职位',
    职务: '合成职务',
    职级: '合成职级',
    调动类型: '平调',
    调动原因: '平调原因',
  };
  for (const [label, value] of Object.entries(values)) {
    expect(field(label)?.textContent, label).toContain(value);
    expect(field(label)?.querySelector('input,select')).toBeNull();
  }
  expect(field('职位')?.querySelector('input,select')).toBeNull();
  for (const label of ['目标部门', '直属经理', '虚线经理']) {
    expect(field(label)?.querySelector<HTMLInputElement>('input,select')?.disabled, label).toBe(false);
  }
  if ('department' in body) await pick('目标部门', '已有部门');
  if ('directManagerId' in body) await pick('直属经理', '合成员工甲');
  if ('dottedManagerId' in body) await pick('虚线经理', '合成经理');
  expect(field('本单职位')?.textContent).toContain('新部门职位');
  expect(document.body.textContent).not.toMatch(uuid);
  expect(reads.some((url) => url.startsWith(employees + '?'))).toBe(true);
  expect(reads.some((url) => url.includes('person-candidates'))).toBe(false);
  await click('保存');
  expect(writes, mode).toEqual([generatedPatch(body)]);
  expect(modal()).toBeNull();
});

it('S1 生成行关窗丢弃草稿，重开未改不发请求，显式清空虚线经理只发 null', async () => {
  transferResponses([ordinary]);
  await open();
  await editGenerated();
  await pick('目标部门', '本单部门1');
  await pick('直属经理', '合成员工乙');
  expect(field('职位')?.textContent).toContain('现有职位');
  await click('取消');
  await editGenerated();
  expect(field('目标部门')!.querySelector('select')!.value).toBe('old');
  expect(selected('直属经理')).toBe('合成经理');
  await click('保存');
  expect(writes).toEqual([]);
  await editGenerated();
  await click('清空虚线经理');
  await click('保存');
  expect(writes).toEqual([generatedPatch({ dottedManagerId: null })]);
});

it.each(['开启', '关闭', '字段缺失', '来源行缺失', '读取失败'])(
  'S2 来源%s，多行只读一次，按各自来源判断',
  async (mode) => {
    const second = { ...generated, id: 'second', generatedByItemId: 'otherSource' };
    transferResponses([generated, second, manual]);
    const source = mode === '字段缺失' ? { id: sourceRow.id } : { ...sourceRow, batchTransfer: mode === '开启' };
    const items: TransferRow[] = mode === '来源行缺失' ? [] : [source];
    items.push({ ...sourceRow, id: 'otherSource', batchTransfer: false });
    pending = (url) => {
      if (url !== orgPath) return;
      return Promise.resolve(mode === '读取失败' ? new Response(null, { status: 503 }) : Response.json({ items }));
    };
    await open();
    expect(orgReads()).toBe(1);
    expect(actionNames('generated')).toEqual(mode === '关闭' ? [] : ['编辑']);
    expect(actionNames('second')).toEqual(mode === '读取失败' ? ['编辑'] : []);
    expect(actionNames('manual')).toEqual(['编辑', '删除', rebaseLabel]);
    await click(edit, row('manual'));
    await click('取消');
    expect(orgReads()).toBe(1);
    expect(document.body.textContent).not.toMatch(uuid);
  },
);

it.each(['create', 'Transfer.Hr', '三项只读', '其他生成原因', '手工行', '仅经理', '仅部门'])(
  'S2 %s，确有可编辑的停用转移行才查来源',
  async (mode) => {
    if (mode === 'create' || mode === 'Transfer.Hr') readonly.add(mode);
    if (mode === '三项只读' || mode === '仅经理') readonly.add('transferItems.departmentId');
    if (mode === '三项只读' || mode === '仅部门') readonly.add('transferItems.directManagerId');
    const other = { ...generated, generatedReason: 'new_head_manager' };
    transferResponses(mode === '手工行' ? [manual] : [mode === '其他生成原因' ? other : generated]);
    await open();
    const possible = mode === '仅经理' || mode === '仅部门';
    expect(orgReads()).toBe(Number(possible));
    if (mode !== '手工行') expect(actionNames('generated')).toEqual(possible ? ['编辑'] : []);
    if (possible) {
      await editGenerated();
      expect(!!field('目标部门')?.querySelector('select')).toBe(mode === '仅部门');
      expect(!!field('直属经理')?.querySelector('input')).toBe(mode === '仅经理');
      expect(!!field('虚线经理')?.querySelector('input')).toBe(mode === '仅经理');
    }
    expect(writes).toEqual([]);
  },
);
it('S2 来源在途保留编辑，返回关闭后撤下按钮', async () => {
  const release = defer((url) => url === orgPath);
  await open();
  expect(actionNames('generated')).toEqual(['编辑']);
  await release({ items: [{ ...sourceRow, batchTransfer: false }] });
  expect(actionNames('generated')).toEqual([]);
  expect(orgReads()).toBe(1);
});
it('S2 来源读取失败不覆盖服务端 409 原文，不丢输入或重发', async () => {
  pending = (url) => (url === orgPath ? Promise.resolve(new Response(null, { status: 503 })) : undefined);
  await open();
  await editGenerated();
  await pick('直属经理', '合成员工甲');
  status = 409;
  await click('保存');
  expect(modal().textContent).toContain('保存被拒409');
  expect(selected('直属经理')).toBe('合成员工甲');
  expect(button('保存', modal()).disabled).toBe(false);
  expect(document.body.textContent).not.toMatch(uuid);
  expect(writes).toEqual([generatedPatch({ directManagerId: a })]);
});

it.each(['有基线', '无基线', '已填只读', '裁剪', 'create', 'Transfer.Hr'])(
  'S3 手工行%s，刷新与删除同权且须有基线',
  async (mode) => {
    const item: TransferRow = { ...manual };
    if (mode === '无基线') item.baseRecordId = null;
    if (mode === '已填只读') readonly.add('transferItems.reasonCode');
    if (mode === '裁剪') {
      hidden.add('transferItems.reasonCode');
      delete item.reasonCode;
    }
    if (mode === 'create' || mode === 'Transfer.Hr') readonly.add(mode);
    transferResponses([item, generated]);
    await open();
    expect(!!button('删除', row('manual'))).toBe(['有基线', '无基线', '裁剪'].includes(mode));
    expect(!!button(rebaseLabel, row('manual'))).toBe(['有基线', '裁剪'].includes(mode));
    expect(button(rebaseLabel, row('generated'))).toBeUndefined();
  },
);
const rebaseWrite = [rebaseUrl, 'POST', '1', {}];
it('S3 单行刷新只发一次，按回执重读列表', async () => {
  transferResponses([manual], [{ ...manual, departmentName: '刷新后部门' }]);
  await open();
  await click(rebaseLabel, row('manual'));
  expect(writes).toEqual([rebaseWrite]);
  expect(row('manual').textContent).toContain('刷新后部门');
  expect(button(rebaseLabel, row('manual')).disabled).toBe(false);
});
it('S3 单行刷新版本冲突先锁定，确认后才用新版本再次刷新', async () => {
  transferResponses([manual]);
  await open();
  status = 412;
  const from = reads.length;
  await click(rebaseLabel, row('manual'));
  expect(button(rebaseLabel, row('manual')).disabled).toBe(true);
  expect(reads.slice(from).filter((url) => url === detail || url === list)).toEqual([detail, list]);
  expect(writes).toEqual([rebaseWrite]);
  await click(confirmEdit);
  status = 200;
  await click(rebaseLabel, row('manual'));
  expect(writes).toEqual([rebaseWrite, [rebaseUrl, 'POST', '2', {}]]);
});
it('S3 刷新结果未知锁三区，回查不解锁，精确核对原命令再恢复', async () => {
  await open();
  status = 0;
  await click(rebaseLabel, row('manual'));
  expect(button(rebaseLabel, row('manual')).disabled).toBe(true);
  await click('回查原单');
  expect(button(edit, row('manual')).disabled).toBe(true);
  await click(job);
  expect(button('新建职位').disabled).toBe(true);
  await click(org);
  expect(button('新建组织').disabled).toBe(true);
  resultType = 'POST ' + collection + '/:id/items/position/:id/rebase';
  await click('查询结果');
  expect(button('新建组织').disabled).toBe(true);
  await click(view);
  resultType = 'POST ' + collection + '/:id/items/transfer/:id/rebase';
  await click('查询结果');
  expect(button(rebaseLabel, row('manual')).disabled).toBe(false);
  expect(writes).toEqual([rebaseWrite]);
  expect(document.body.textContent).not.toMatch(uuid);
});

it('S1 生成行 409 关窗，页内核对后重开只取新值，不带旧草稿', async () => {
  transferResponses([generated], [{ ...generated, directManagerId: null }]);
  await open();
  await editGenerated();
  await pick('直属经理', '合成员工甲');
  status = 412;
  await click('保存');
  expect(selected('直属经理')).toBe('合成员工甲');
  expect(document.body.textContent).not.toMatch(uuid);
  await click('取消');
  expect(row('generated').querySelector('button')?.disabled).toBe(true);
  await click(confirmEdit);
  await editGenerated();
  expect(selected('直属经理')).toBeUndefined();
  await pick('虚线经理', '合成经理');
  status = 200;
  await click('保存');
  expect(writes).toEqual([generatedPatch({ directManagerId: a }), generatedPatch({ dottedManagerId: manager }, 2)]);
});

it('S1 生成行 409 重读收回经理权限，核对后只发仍可编辑的部门', async () => {
  const latest: TransferRow = { ...generated };
  delete latest.directManagerId;
  delete latest.dottedManagerId;
  transferResponses([generated], [latest]);
  await open();
  await editGenerated();
  await pick('目标部门', '已有部门');
  await pick('直属经理', '合成员工甲');
  const release = defer((url) => url === list);
  status = 412;
  await click('保存');
  hidden.add('transferItems.directManagerId');
  pending = undefined;
  await release({ items: [latest] });
  expect(field('直属经理')).toBeUndefined();
  expect(field('虚线经理')).toBeUndefined();
  expect(document.body.textContent).not.toMatch(uuid);
  await click(confirmEdit, modal());
  status = 200;
  await click('保存');
  const department = { orgId: 'old' };
  expect(writes).toEqual([generatedPatch({ department, directManagerId: a }), generatedPatch({ department }, 2)]);
});

it('S1 生成行关窗作废在途回查，晚到原单不改写列表或解锁', async () => {
  await open();
  await editGenerated();
  await pick('直属经理', '合成员工甲');
  status = 0;
  await click('保存');
  const release = defer((url) => url === list);
  await click('回查原单', modal());
  expect(reads.filter((url) => url === list)).toHaveLength(2);
  await click('取消', modal());
  pending = undefined;
  await release({ items: [{ ...generated, departmentItemId: null, departmentName: '迟到部门' }] });
  expect(row('generated').textContent).toContain('本单部门1');
  expect(document.body.textContent).not.toContain('迟到部门');
  expect(row('generated').querySelector('button')?.disabled).toBe(true);
  expect(button(rebaseLabel, row('manual')).disabled).toBe(true);
  expect(writes).toEqual([generatedPatch({ directManagerId: a })]);
});

it.each(
  (
    [
      ['普通职位', manual],
      ['未填职位', { ...manual, positionId: null }],
    ] as const
  ).flatMap(([label, first]) =>
    ['failed', 'not_executed', 'pending'].map((outcome) => [label, first, outcome] as const),
  ),
)('F-788 主动回查显示最新本单职位名称：%s (%s: %s)', async (_, first, outcome) => {
  readonly.add('transferItems.positionId');
  await startEdit(first, { ...manual, positionId: null, positionItemId: 'copy' });
  await pick('直属经理', '合成员工乙');
  status = 0;
  await click('保存');
  expect(writes).toEqual([patch({ directManagerId: b })]);
  revision = 2;
  await click('回查原单', modal());
  expect(row('manual').cells[3]?.textContent).toBe('本单复制2');
  expect(modal().textContent).toContain('原单当前值');
  const details = modal().querySelector('table');
  const positions = [...(details?.querySelectorAll('td') ?? [])].filter((cell) =>
    cell.textContent?.includes('本单职位'),
  );
  expect.soft(positions.map((item) => item.textContent)).toEqual(['本单职位本单复制2']);
  pending = (url) => {
    if (!url.includes('/commands/')) return;
    if (outcome === 'pending')
      return Promise.resolve(Response.json({ error: { code: 'NOT_FOUND', message: '暂未查到' } }, { status: 404 }));
    return Promise.resolve(
      Response.json({
        commandId: url.split('/').at(-2),
        commandType: 'PATCH ' + collection + '/:id/transfer-items/:id',
        businessId: null,
        businessType: null,
        revision: null,
        status: outcome,
        httpStatus: outcome === 'failed' ? 400 : 503,
        completedAt: fixture.later + 'T12:00:00.000Z',
      }),
    );
  };
  await click('查询结果', modal());
  expect(button('保存', modal()).disabled).toBe(outcome === 'pending');
  const settled = [...(modal().querySelector('table')?.querySelectorAll('td') ?? [])].filter((cell) =>
    cell.textContent?.includes('本单职位'),
  );
  expect.soft(settled.map((item) => item.textContent)).toEqual(['本单职位本单复制2']);
  expect(writes).toEqual([patch({ directManagerId: b })]);
});

it('S5 生成行改部门结果未知，主动回查显示重算的本单职位，草稿保留原职位', async () => {
  transferResponses([ordinary], [{ ...generated, employeeId: ordinary.employeeId }]);
  await open();
  await editGenerated();
  expect(positionReads()).toBe(0);
  await pick('目标部门', '本单部门1');
  status = 0;
  await click('保存');
  revision = 2;
  await click('回查原单', modal());
  expect(row('generated').cells[3]?.textContent).toBe('新部门职位');
  expect(modal().textContent).toContain('原单当前值');
  expect(modal().querySelector('table')?.textContent).toContain('本单职位新部门职位');
  expect(field('职位')?.textContent).toContain('现有职位');
  expect(button('保存', modal()).disabled).toBe(true);
  expect(writes).toEqual([generatedPatch({ department: { itemId: 'new' } })]);
  expect(document.body.textContent).not.toMatch(uuid);
});

for (const source of ['当前行', '409 重读行', '主动回查快照', '候选列表']) {
  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])('S5 ' + source + '，引用本单职位=%s，职位可编辑=%s', async (reference, writable) => {
    if (!writable) readonly.add('transferItems.positionId');
    // 前三组移除列候选所需的调整类型，单独验证该行能否触发查名。
    const candidates = source === '候选列表';
    if (!candidates) hidden.add('positionItems.adjustType');
    const changed = source === '409 重读行' || source === '主动回查快照';
    const current = reference ? localRow : manual;
    transferResponses([changed ? manual : current], [current]);
    await open();
    const before = positionReads();
    await click(edit, row('manual'));
    if (changed) {
      expect(positionReads()).toBe(0);
      await pick('直属经理', '合成员工乙');
      status = source === '409 重读行' ? 412 : 0;
      await click('保存');
      if (!status) {
        revision = 2;
        await click('回查原单', modal());
      }
      expect(writes).toEqual([patch({ directManagerId: b })]);
    }
    const needed = reference || (candidates && writable);
    expect(positionReads() > before).toBe(needed);
    const target = source === '主动回查快照' ? modal().querySelector('table') : field(reference ? '本单职位' : '职位');
    expect(target?.textContent).toContain(reference ? '本单复制' + revision : '现有职位');
    if (candidates && writable) expect((await options('本单职位')).map((el) => el.textContent)).toEqual(['本单复制1']);
    else expect(field('本单职位')?.querySelector('input')).toBeFalsy();
    expect(document.body.textContent).not.toMatch(uuid);
  });
}

function checkGeneratedPage() {
  expect(document.body.textContent).not.toMatch(uuid);
  expect(document.body.textContent).not.toMatch(/generated|adjust|formA|\b(?:old|new|copy|change)\b/i);
}

// 保留公共夹具推进版本并返回 409 的行为，仅在本组指定时换成真实 HTTP 412。
async function conflictGenerated(code: 409 | 412) {
  const request = fetch;
  const responses: number[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = await request(url, init);
    if (url !== generatedUrl || init.method !== 'PATCH' || response.status !== 409) return response;
    const conflict =
      code === 412
        ? Response.json({ error: { code: 'PRECONDITION_FAILED', message: '版本过期' } }, { status: 412 })
        : response;
    responses.push(conflict.status);
    return conflict;
  });
  status = 412;
  await click('保存');
  status = 200;
  expect(responses).toEqual([code]);
  expect(reads.filter((url) => url === list)).toHaveLength(2);
  expect(button('保存', modal()).disabled).toBe(true);
  checkGeneratedPage();
}

const changes = [
  { key: 'departmentId', label: '目标部门', value: '本单部门1', body: { department: { itemId: 'new' } } },
  { key: 'directManagerId', label: '直属经理', value: '合成员工乙', body: { directManagerId: b } },
  { key: 'dottedManagerId', label: '虚线经理', value: '合成经理', body: { dottedManagerId: manager } },
];
for (const code of [409, 412] as const) {
  for (const other of [true, false]) {
    it.each(changes)('R1 P2-1 HTTP ' + code + ' 重读缺 $label，另有改动=' + other, async (removed) => {
      const latest: TransferRow = { ...ordinary };
      delete latest[removed.key];
      if (removed.key === 'departmentId') {
        delete latest.departmentItemId;
        delete latest.departmentName;
      }
      transferResponses([ordinary], [latest]);
      await open();
      await editGenerated();
      const first = other ? changes : [removed];
      for (const { label, value } of first) await pick(label, value);
      const body = Object.assign({}, ...first.map((change) => change.body));
      await conflictGenerated(code);
      expect(writes).toEqual([generatedPatch(body)]);
      expect.soft(!!field(removed.label)).toBe(false);
      await click(confirmEdit, modal());
      expect.soft(!!field(removed.label)).toBe(false);
      checkGeneratedPage();
      await click('保存');
      const kept = first.filter((change) => change.key !== removed.key);
      const rest = Object.assign({}, ...kept.map((change) => change.body));
      expect(writes).toEqual([generatedPatch(body), ...(other ? [generatedPatch(rest, 2)] : [])]);
      checkGeneratedPage();
    });
  }
}

it('R1 P2-1 重读直属经理键存在且为 null，核对后仍提交改动', async () => {
  transferResponses([ordinary], [{ ...ordinary, directManagerId: null }]);
  await open();
  await editGenerated();
  await pick('直属经理', '合成员工乙');
  await conflictGenerated(409);
  await click(confirmEdit, modal());
  expect(selected('直属经理')).toBe('合成员工乙');
  await click('保存');
  const body = { directManagerId: b };
  expect(writes).toEqual([generatedPatch(body), generatedPatch(body, 2)]);
  checkGeneratedPage();
});

it('R1 P3 生成行真正 HTTP 412 后重读，核对后按新版本重提', async () => {
  transferResponses([ordinary], [{ ...ordinary, directManagerId: b }]);
  await open();
  await editGenerated();
  await pick('目标部门', '本单部门1');
  await conflictGenerated(412);
  expect(selected('直属经理')).toBe('合成员工乙');
  expect(modal().textContent).toContain('版本过期');
  const body = { department: { itemId: 'new' } };
  expect(writes).toEqual([generatedPatch(body)]);
  await click(confirmEdit, modal());
  await click('保存');
  expect(writes).toEqual([generatedPatch(body), generatedPatch(body, 2)]);
  checkGeneratedPage();
});

async function lookupGenerated(clipped: boolean, kind: string) {
  const latest = {
    ...generated,
    employeeId: ordinary.employeeId,
    positionId: kind === '普通职位' ? position : null,
    positionItemId: kind === '本单职位' ? local : null,
  };
  transferResponses([ordinary], [latest]);
  await open();
  await editGenerated();
  await pick('目标部门', '本单部门1');
  status = 0;
  await click('保存');
  expect(positionReads()).toBe(0);
  revision = 2;
  if (clipped) {
    const request = fetch;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const response = await request(url, init);
      if (url !== detail) return response;
      return Response.json({ ...(await response.json()), effectiveDate: undefined });
    });
  }
  const start = reads.length;
  await click('回查原单', modal());
  expect(writes).toEqual([generatedPatch({ department: { itemId: 'new' } })]);
  expect(button('保存', modal()).disabled).toBe(true);
  expect(modal().textContent).toContain('原单当前值');
  if (clipped) {
    expect(modal().textContent).toContain('原单生效日无权查看');
    const dated = reads
      .slice(start)
      .filter(
        (url) =>
          url.startsWith(catalogPath) ||
          url.startsWith(employees) ||
          url.includes('/job/') ||
          /asOf=|effectiveDate=/.test(url),
      );
    expect(dated).toEqual([]);
  }
  checkGeneratedPage();
  return modal().querySelector('table')?.textContent;
}

for (const clipped of [true, false]) {
  it.each(['本单职位', '普通职位', '未填'])('R1 P2-2 单头生效日裁剪=' + clipped + '，回查%s', async (kind) => {
    const current = await lookupGenerated(clipped, kind);
    if (kind === '本单职位') {
      expect(row('generated').cells[3]?.textContent).toBe('新部门职位');
      expect(current).toContain('本单职位新部门职位');
      expect(positionReads()).toBe(2);
    } else {
      expect(positionReads()).toBe(0);
      const name = kind === '未填' ? '--' : clipped ? '（不在可见范围）' : '现有职位';
      expect(current).toContain('职位' + name);
    }
  });
}

it('R1 P2-2 单头生效日裁剪且无本单职位名称权，回查仍隐藏名称', async () => {
  hidden.add('positionItems.name');
  const current = await lookupGenerated(true, '本单职位');
  expect(row('generated').cells[3]?.textContent).toBe('（不在可见范围）');
  expect(current).toContain('本单职位（不在可见范围）');
  expect(document.body.textContent).not.toContain('新部门职位');
});

async function closeForReview(id: 'manual' | 'generated') {
  await click('取消', modal());
  expect(modal()).toBeNull();
  expect(button(edit, row(id))?.disabled).toBe(true);
  expect(button(confirmEdit)?.disabled).toBe(false);
  checkGeneratedPage();
}

async function reopenGenerated() {
  await closeForReview('generated');
  await click(confirmEdit);
  await editGenerated();
  checkGeneratedPage();
}

for (const code of [409, 412] as const) {
  for (const other of [true, false]) {
    it.each(changes)('R2 P2-1 HTTP ' + code + ' 关窗核对重开缺 $label，另有改动=' + other, async (removed) => {
      const latest: TransferRow = { ...ordinary };
      delete latest[removed.key];
      if (removed.key === 'departmentId') {
        delete latest.departmentItemId;
        delete latest.departmentName;
      }
      transferResponses([ordinary], [latest]);
      await open();
      await editGenerated();
      await pick(removed.label, removed.value);
      await conflictGenerated(code);
      expect(field(removed.label)).toBeUndefined();
      await reopenGenerated();
      expect.soft(!!field(removed.label)).toBe(false);
      // 旧实现会重新开放已收权控件，实际点选以核对重提时的完整请求体。
      const kept: TransferRow = {};
      for (const change of changes) {
        const revoked = change.key === removed.key;
        if (revoked ? !field(change.label) : !other) continue;
        await pick(change.label, change.key === 'departmentId' ? '本单部门2' : change.value);
        if (!revoked) Object.assign(kept, change.body);
      }
      checkGeneratedPage();
      await click('保存');
      expect(writes).toEqual([generatedPatch(removed.body), ...(other ? [generatedPatch(kept, 2)] : [])]);
      checkGeneratedPage();
    });
  }
}

it('R2 P2-1 关窗未核对时生成行、手工行和新增仍锁定', async () => {
  const latest: TransferRow = { ...ordinary };
  delete latest.directManagerId;
  transferResponses([ordinary, manual], [latest, manual]);
  await open();
  await editGenerated();
  await pick('直属经理', '合成员工乙');
  await conflictGenerated(412);
  await closeForReview('generated');
  expect(button(edit, row('manual')).disabled).toBe(true);
  expect(button(add).disabled).toBe(true);
  expect(writes).toEqual([generatedPatch({ directManagerId: b })]);
});

it.each([409, 412] as const)('R2 P2-1 HTTP %i 再次冲突，等待重读时不复现旧字段，读回再收一项', async (code) => {
  const latest: TransferRow = { ...ordinary };
  delete latest.directManagerId;
  transferResponses([ordinary], [latest]);
  await open();
  await editGenerated();
  for (const change of changes) await pick(change.label, change.value);
  await conflictGenerated(code);
  await click(confirmEdit, modal());
  expect(field('直属经理')).toBeUndefined();
  const release = defer((url) => url === list);
  status = 412;
  await click('保存');
  expect(reads.filter((url) => url === list)).toHaveLength(3);
  expect(button('保存', modal()).disabled).toBe(true);
  expect.soft(!!field('直属经理')).toBe(false);
  expect(field('虚线经理')).toBeDefined();
  checkGeneratedPage();
  delete latest.dottedManagerId;
  pending = undefined;
  await release({ items: [latest] });
  expect(field('直属经理')).toBeUndefined();
  expect(field('虚线经理')).toBeUndefined();
  await click(confirmEdit, modal());
  expect(field('直属经理')).toBeUndefined();
  expect(field('虚线经理')).toBeUndefined();
  checkGeneratedPage();
  status = 200;
  await click('保存');
  const department = { itemId: 'new' };
  expect(writes).toEqual([
    generatedPatch({ department, directManagerId: b, dottedManagerId: manager }),
    generatedPatch({ department, dottedManagerId: manager }, 2),
    generatedPatch({ department }, 3),
  ]);
  checkGeneratedPage();
});

it('R2 P2-1 关窗核对重开后经理键为 null，仍可改并提交', async () => {
  transferResponses([ordinary], [{ ...ordinary, directManagerId: null }]);
  await open();
  await editGenerated();
  await pick('直属经理', '合成员工乙');
  await conflictGenerated(409);
  await reopenGenerated();
  expect(selected('直属经理')).toBeUndefined();
  await pick('直属经理', '合成经理');
  await pick('虚线经理', '合成员工乙');
  await click('保存');
  expect(writes).toEqual([
    generatedPatch({ directManagerId: b }),
    generatedPatch({ directManagerId: manager, dottedManagerId: b }, 2),
  ]);
  checkGeneratedPage();
});

it.each([409, 412])('R2 P2-1 手工行 HTTP %i 关窗核对重开后缺键仍可编辑并由服务端判', async (code) => {
  const latest: TransferRow = { ...manual };
  delete latest.directManagerId;
  delete latest.dottedManagerId;
  await startEdit(manual, latest);
  await pick('直属经理', '合成员工乙');
  status = code;
  await click('保存');
  await closeForReview('manual');
  await click(confirmEdit);
  await click(edit, row('manual'));
  expect(selected('直属经理')).toBeUndefined();
  expect(field('虚线经理')?.querySelector('input')?.disabled).toBe(false);
  await pick('直属经理', '合成经理');
  status = 200;
  await click('保存');
  expect(writes).toEqual([patch({ directManagerId: b }), patch({ directManagerId: manager }, 2)]);
  checkGeneratedPage();
});

// DEC-1594：只替换本组的行与响应，公共夹具仍负责记录所有读写和推进版本。
const conflictRow = { ...ordinary, dottedManagerId: manager };
const goneText = '该明细已不存在或无权查看';
const reloadLabel = '重读最新版本';
function withoutManagers(source: TransferRow) {
  const result = { ...source };
  delete result.directManagerId;
  delete result.dottedManagerId;
  return result;
}

function conflictReads(code: 409 | 412, first: TransferRow) {
  const request = fetch;
  const codes: number[] = [];
  let respond = () => Response.json({ items: [first] });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = await request(url, init);
    if (url === list) return respond();
    if (init.method !== 'PATCH' || response.status !== 409) return response;
    const conflict =
      code === 409
        ? response
        : Response.json({ error: { code: 'PRECONDITION_FAILED', message: '版本过期' } }, { status: 412 });
    codes.push(conflict.status);
    return conflict;
  });
  return {
    codes,
    items(...items: TransferRow[]) {
      respond = () => Response.json({ items });
    },
    fail() {
      respond = () => {
        if (code === 412) throw new TypeError('offline');
        return Response.json({ error: { code: 'UNAVAILABLE' } }, { status: 500 });
      };
    },
  };
}

const visibleTargets = () => changes.filter(({ label }) => field(label)).map(({ label }) => label);
const targetLabels = changes.map(({ label }) => label);
function assertGone(stage: string) {
  expect.soft(visibleTargets(), stage).toEqual([]);
  expect.soft(document.body.textContent, stage).not.toMatch(/已有部门|本单部门|合成经理|合成员工乙/);
  expect(button('保存', modal()).disabled).toBe(true);
  expect(button(confirmEdit, modal())).toBeUndefined();
  checkGeneratedPage();
}

async function verifyGoneRecovery(
  source: ReturnType<typeof conflictReads>,
  releasePreview: (data: object) => Promise<void>,
) {
  expect(row('generated')).toBeNull();
  expect(button(reloadLabel, modal())).toBeUndefined();
  assertGone('列表先返回，预览仍在途');
  pending = undefined;
  await releasePreview({ effectiveDate: fixture.later, roots: [] });
  expect(modal().textContent).toContain(goneText);
  assertGone('预览完成');
  const releaseList = defer((url) => url === list);
  source.fail();
  await click(reloadLabel, modal());
  assertGone('手动重读等待中');
  pending = undefined;
  await releaseList({});
  expect(modal().textContent).toContain('读取失败');
  assertGone('手动重读失败，未重新看到原行');
  source.items({ ...ordinary, directManagerId: null });
  await click(reloadLabel, modal());
  expect(visibleTargets()).toEqual(targetLabels);
  expect(button(confirmEdit, modal()).disabled).toBe(false);
  expect(modal().textContent).not.toContain(goneText);
}

for (const code of [409, 412] as const) {
  for (const round of [1, 2]) {
    it.each(['缺键', '显式空值', '行不存在', '读失败', '等待中'])(
      'R3 P2-1 HTTP ' + code + ' 第' + round + '次冲突，%s',
      async (outcome) => {
        const source = conflictReads(code, conflictRow);
        await open();
        await editGenerated();
        await pick('直属经理', '合成员工乙');
        const expected = [generatedPatch({ directManagerId: b })];
        status = 412;
        if (round === 2) {
          source.items(withoutManagers(conflictRow));
          await click('保存');
          await click(confirmEdit, modal());
          expect(visibleTargets()).toEqual(['目标部门']);
          await pick('目标部门', '本单部门2');
          expected.push(generatedPatch({ department: { itemId: 'new' } }, 2));
        }
        const baseline = round === 1 ? targetLabels : ['目标部门'];
        const release = defer((url) => url === (outcome === '等待中' ? list : detail + '/preview'));
        if (outcome === '行不存在') source.items();
        if (outcome === '读失败') source.fail();
        if (outcome === '缺键') source.items(withoutManagers(conflictRow));
        if (outcome === '显式空值') source.items({ ...ordinary, directManagerId: null });
        await click('保存');
        expect(source.codes).toEqual(Array(round).fill(code));
        expect(button('保存', modal()).disabled).toBe(true);
        expect(reads.filter((url) => url === list)).toHaveLength(round + 1);
        if (outcome === '行不存在') {
          expect(reads.filter((url) => url === detail + '/preview')).toHaveLength(round + 1);
          await verifyGoneRecovery(source, release);
        } else if (outcome === '等待中') {
          expect(visibleTargets()).toEqual(baseline);
          expect(button(confirmEdit, modal())).toBeUndefined();
          pending = undefined;
          source.items(withoutManagers(conflictRow));
          await release({});
          expect(visibleTargets()).toEqual(['目标部门']);
        } else if (outcome === '读失败') {
          expect(visibleTargets()).toEqual(baseline);
          expect(modal().textContent).toContain('读取失败');
          expect(modal().textContent).not.toContain(goneText);
          expect(button(confirmEdit, modal())).toBeUndefined();
        } else {
          const visible = outcome === '缺键' ? ['目标部门'] : targetLabels;
          expect(visibleTargets()).toEqual(visible);
          pending = undefined;
          await release({ effectiveDate: fixture.later, roots: [] });
          expect(visibleTargets()).toEqual(visible);
          await click(confirmEdit, modal());
          expect(visibleTargets()).toEqual(visible);
          for (const label of visible)
            expect(field(label)?.querySelector<HTMLInputElement>('input,select')?.disabled, label).toBe(false);
        }
        expect(writes).toEqual(expected);
        checkGeneratedPage();
      },
    );
  }
}

it.each([409, 412] as const)('R3 对照 手工行 HTTP %i 行不存在，保留原控件和输入，不能重提', async (code) => {
  const source = conflictReads(code, manual);
  await open();
  await click(edit, row('manual'));
  await pick('直属经理', '合成员工乙');
  source.items();
  const release = defer((url) => url === detail + '/preview');
  status = 412;
  await click('保存');
  expect(source.codes).toEqual([code]);
  expect(visibleTargets()).toEqual(targetLabels);
  expect(selected('直属经理')).toBe('合成员工乙');
  pending = undefined;
  await release({ effectiveDate: fixture.later, roots: [] });
  expect(modal().textContent).toContain(goneText);
  expect(visibleTargets()).toEqual(targetLabels);
  expect(selected('直属经理')).toBe('合成员工乙');
  expect(button('保存', modal()).disabled).toBe(true);
  expect(button(confirmEdit, modal())).toBeUndefined();
  expect(writes).toEqual([patch({ directManagerId: b })]);
  checkGeneratedPage();
});

for (const kind of ['生成行', '手工行']) {
  it.each(changes)('R3 P2-2 ' + kind + ' $label 结果未知，裁剪后恢复权限，未执行时仍按草稿重提', async (change) => {
    const auto = kind === '生成行';
    const first: TransferRow = { ...(auto ? ordinary : manual) };
    if (auto) {
      transferResponses([first]);
      await open();
      await editGenerated();
    } else {
      await startEdit(first);
    }
    await pick(change.label, change.value);
    const department = change.key === 'departmentId';
    const body = !auto && department ? { ...change.body, positionId: null } : change.body;
    const write = auto ? generatedPatch(body) : patch(body);
    status = 0;
    await click('保存');
    expect(writes).toEqual([write]);
    const permission = department ? 'transferItems.departmentId' : 'transferItems.directManagerId';
    hidden.add(permission);
    if (department) {
      delete first.departmentId;
      delete first.departmentItemId;
      delete first.departmentName;
    } else {
      delete first.directManagerId;
      delete first.dottedManagerId;
    }
    await click('回查原单', modal());
    expect(field(change.label)).toBeUndefined();
    expect(modal().textContent).toContain('原单当前值');
    expect(button('保存', modal()).disabled).toBe(true);
    hidden.delete(permission);
    if (auto) Object.assign(first, ordinary); // DEC-1599：未执行后的额外读回已恢复权限。
    pending = (url) => {
      if (!url.includes('/commands/')) return;
      return Promise.resolve(
        Response.json({
          commandId: url.split('/').at(-2),
          commandType: 'PATCH ' + collection + '/:id/transfer-items/:id',
          businessId: null,
          businessType: null,
          revision: null,
          status: 'not_executed',
          httpStatus: 503,
          completedAt: fixture.date + 'T12:00:00.000Z',
        }),
      );
    };
    await click('查询结果', modal());
    expect(modal().textContent).toContain('已确认原命令未执行，');
    expect(button('保存', modal()).disabled).toBe(false);
    expect(reads.filter((url) => url.includes('/commands/'))).toHaveLength(1);
    const draft = department
      ? field(change.label)?.querySelector('select')?.selectedOptions[0]?.textContent
      : selected(change.label);
    expect.soft(draft).toBe(change.value);
    expect(writes).toEqual([write]);
    checkGeneratedPage();
    status = 200;
    await click('保存');
    expect(writes).toEqual([write, write]);
    checkGeneratedPage();
  });
}

it.each(changes)('R3 对照 生成行首次打开缺 $label，隐藏缺键项且不影响其他字段', async (missing) => {
  const first: TransferRow = { ...ordinary };
  delete first[missing.key];
  if (missing.key === 'departmentId') {
    delete first.departmentItemId;
    delete first.departmentName;
  }
  transferResponses([first]);
  await open();
  await editGenerated();
  expect(visibleTargets()).toEqual(targetLabels.filter((label) => label !== missing.label));
  expect(writes).toEqual([]);
  checkGeneratedPage();
});

// DEC-1599：页面权限快照保持可编辑，只改变服务端实际披露的键。
const moved = { department: { itemId: 'new' } };
const changedBoth = { ...moved, directManagerId: b };
const chosenDepartment = () => field('目标部门')?.querySelector('select')?.selectedOptions[0]?.textContent;
const rowReads = () => reads.filter((url) => url === list).length;
function assertClipped(department: boolean, stage: string) {
  const labels = department ? ['直属经理', '虚线经理'] : ['目标部门'];
  expect.soft(visibleTargets(), stage).toEqual(labels);
  const names = department ? /已有部门|本单部门|原部门甲/ : /合成经理|合成员工乙/;
  expect.soft(document.body.textContent, stage).not.toMatch(names);
  checkGeneratedPage();
}

function clipDepartment() {
  const item: TransferRow = { ...conflictRow };
  for (const key of ['departmentId', 'departmentItemId', 'departmentName', 'originalDepartmentName']) delete item[key];
  return item;
}

for (const code of [409, 412] as const) {
  it.each(['两个经理', '目标部门', '整行消失后只恢复部门', '第二次冲突裁掉部门'])(
    'R4 P2-3 HTTP ' + code + ' %s，手动重读等待、失败、成功恢复草稿',
    async (mode) => {
      const source = conflictReads(code, conflictRow);
      await open();
      await editGenerated();
      await pick('目标部门', '本单部门1');
      await pick('直属经理', '合成员工乙');
      status = 412;
      const expected = [generatedPatch(changedBoth)];
      if (mode === '第二次冲突裁掉部门') {
        await click('保存');
        await click(confirmEdit, modal());
        expected.push(generatedPatch(changedBoth, 2));
      }
      const department = mode === '目标部门' || mode === '第二次冲突裁掉部门';
      const clipped = department ? clipDepartment() : withoutManagers(conflictRow);
      const gone = mode === '整行消失后只恢复部门';
      source.items(...(gone ? [] : [clipped]));
      await click('保存');
      expect(source.codes).toEqual(expected.map(() => code));
      if (gone) {
        assertGone('整行消失');
        source.items(clipped);
        await click(reloadLabel, modal());
      }
      assertClipped(department, '部分裁剪');
      const countBefore = rowReads();
      const release = defer((url) => url === list);
      source.fail();
      await click(reloadLabel, modal());
      expect(rowReads()).toBe(countBefore + 1);
      expect(button('保存', modal()).disabled).toBe(true);
      assertClipped(department, '手动重读在途');
      pending = undefined;
      await release({});
      expect(modal().textContent).toContain('读取失败');
      expect(button('保存', modal()).disabled).toBe(true);
      assertClipped(department, '手动重读失败');
      source.items({ ...ordinary, directManagerId: null });
      await click(reloadLabel, modal());
      expect(rowReads()).toBe(countBefore + 2);
      expect(visibleTargets()).toEqual(targetLabels);
      await click(confirmEdit, modal());
      expect.soft(chosenDepartment()).toBe('本单部门' + revision);
      expect.soft(selected('直属经理')).toBe('合成员工乙');
      expect(writes).toEqual(expected);
      checkGeneratedPage();
    },
  );

  it('R4 对照 手工行 HTTP ' + code + ' 手动重读在途、失败、恢复，保留经理并按新版本发送', async () => {
    const source = conflictReads(code, manual);
    await open();
    await click(edit, row('manual'));
    await pick('直属经理', '合成员工乙');
    status = 412;
    source.items(withoutManagers(manual));
    await click('保存');
    expect(source.codes).toEqual([code]);
    const release = defer((url) => url === list);
    source.fail();
    await click(reloadLabel, modal());
    expect(visibleTargets()).toEqual(targetLabels);
    expect(selected('直属经理')).toBe('合成员工乙');
    pending = undefined;
    await release({});
    expect(modal().textContent).toContain('读取失败');
    expect(visibleTargets()).toEqual(targetLabels);
    expect(selected('直属经理')).toBe('合成员工乙');
    source.items(withoutManagers(manual));
    await click(reloadLabel, modal());
    await click(confirmEdit, modal());
    expect(rowReads()).toBe(4);
    expect(visibleTargets()).toEqual(targetLabels);
    expect(selected('直属经理')).toBe('合成员工乙');
    status = 403;
    await click('保存');
    expect(writes).toEqual([patch({ directManagerId: b }), patch({ directManagerId: b }, 2)]);
    expect(modal().textContent).toContain('保存被拒403');
    checkGeneratedPage();
  });
}

function notExecuted(url: string) {
  if (!url.includes('/commands/')) return;
  return Promise.resolve(
    Response.json({
      commandId: url.split('/').at(-2),
      commandType: 'PATCH ' + collection + '/:id/transfer-items/:id',
      businessId: null,
      businessType: null,
      revision: null,
      status: 'not_executed',
      httpStatus: 503,
      completedAt: fixture.date + 'T12:00:00.000Z',
    }),
  );
}

async function unknownDraft(onlyManager = false, auto = true) {
  const first = auto ? ordinary : manual;
  if (auto) transferResponses([first]);
  else editResponses(first);
  const source = conflictReads(409, first);
  await open();
  if (auto) await editGenerated();
  else await click(edit, row('manual'));
  if (!onlyManager) await pick('目标部门', '本单部门1');
  await pick('直属经理', '合成员工乙');
  status = 0;
  await click('保存');
  const body = onlyManager ? { directManagerId: b } : changedBoth;
  const write = auto ? generatedPatch(body) : patch({ ...body, positionId: null });
  expect(writes).toEqual([write]);
  expect(selected('直属经理')).toBe('合成员工乙');
  source.items(withoutManagers(first));
  pending = notExecuted;
  return { source, write };
}

async function originalWithoutManagers() {
  await click('回查原单', modal());
  expect(modal().textContent).toContain('原单当前值');
  expect(button('保存', modal()).disabled).toBe(true);
  assertClipped(false, '回查原单成功后');
}

it.each(['只发部门', '恢复后发两项', '只改经理不关窗', '第二次结果未知'])(
  'R4 P2-4 回查裁掉经理后未执行，%s',
  async (mode) => {
    const only = mode === '只改经理不关窗';
    const restored = mode === '恢复后发两项';
    const { source, write } = await unknownDraft(only);
    await originalWithoutManagers();
    if (restored) source.items(ordinary);
    await click('查询结果', modal());
    expect.soft(rowReads()).toBe(3);
    expect(writes).toEqual([write]);
    expect(button('保存', modal()).disabled).toBe(false);
    expect(chosenDepartment()).toBe(only ? '已有部门' : '本单部门1');
    if (restored) expect(selected('直属经理')).toBe('合成员工乙');
    else assertClipped(false, '未执行重读后');
    const again = mode === '第二次结果未知';
    status = again ? 0 : 200;
    await click('保存');
    const expected = only ? [write] : [write, generatedPatch(restored ? changedBoth : moved)];
    expect.soft(writes).toEqual(expected);
    if (only) expect(modal()).toBeTruthy();
    if (again) {
      expect(button('保存', modal()).disabled).toBe(true);
      assertClipped(false, '第二次保存结果未知');
      source.items(ordinary);
      await click('回查原单', modal());
      expect(selected('直属经理')).toBe('合成员工乙');
      expect(writes).toEqual(expected);
    }
    checkGeneratedPage();
  },
);

it('R4 P2-4 未执行后重读等待中仍锁定，行返回后才恢复输入', async () => {
  const { source, write } = await unknownDraft();
  await originalWithoutManagers();
  const release = defer((url) => url === list);
  const delayed = pending;
  pending = (url) => notExecuted(url) ?? delayed?.(url);
  await click('查询结果', modal());
  expect.soft(rowReads()).toBe(3);
  expect.soft(button('保存', modal()).disabled).toBe(true);
  assertClipped(false, '未执行后重读等待中');
  source.items(ordinary);
  pending = undefined;
  await release({});
  expect(button('保存', modal()).disabled).toBe(false);
  expect(selected('直属经理')).toBe('合成员工乙');
  expect(writes).toEqual([write]);
});

it('R4 P2-4 未执行后重读失败，保留锁定和提示，手动重读成功后重提', async () => {
  const { source, write } = await unknownDraft();
  source.fail();
  await click('查询结果', modal());
  expect.soft(button('保存', modal()).disabled).toBe(true);
  expect.soft(modal().textContent).toContain('读取失败');
  expect(writes).toEqual([write]);
  source.items(ordinary);
  await click(reloadLabel, modal());
  expect(reads.filter((url) => url.includes('/commands/'))).toHaveLength(1);
  expect(rowReads()).toBe(3);
  expect(button('保存', modal()).disabled).toBe(false);
  expect(selected('直属经理')).toBe('合成员工乙');
  status = 200;
  await click('保存');
  expect(writes).toEqual([write, write]);
  checkGeneratedPage();
});

it('R4 P2-4 未执行后重读版本已变，先核对再明确提交新版本', async () => {
  const { source, write } = await unknownDraft();
  revision = 2;
  source.items({ ...ordinary, directManagerId: null });
  await click('查询结果', modal());
  expect.soft(rowReads()).toBe(2);
  expect.soft(button('保存', modal()).disabled).toBe(true);
  expect.soft(modal().textContent).toContain('版本冲突');
  expect.soft(modal().querySelector('table')?.textContent).toContain('直属经理');
  checkGeneratedPage();
  expect(writes).toEqual([write]);
  await click(confirmEdit, modal());
  expect(writes).toEqual([write]);
  expect(selected('直属经理')).toBe('合成员工乙');
  expect(chosenDepartment()).toBe('本单部门2');
  status = 200;
  await click('保存');
  expect(writes).toEqual([write, generatedPatch(changedBoth, 2)]);
  checkGeneratedPage();
});

it('R4 P2-4 未执行后原行已消失，三个控件和旧名称都隐藏，不写入', async () => {
  const { source, write } = await unknownDraft();
  source.items();
  await click('查询结果', modal());
  expect.soft(modal().textContent).toContain(goneText);
  assertGone('未执行后原行消失');
  expect(rowReads()).toBe(2);
  expect(writes).toEqual([write]);
});

it('R4 对照 手工行未知恢复，回查缺键仍保留经理，未执行不多读，重提交给服务端判', async () => {
  const { write } = await unknownDraft(false, false);
  const from = reads.length;
  await click('回查原单', modal());
  expect(visibleTargets()).toEqual(targetLabels);
  expect(selected('直属经理')).toBe('合成员工乙');
  expect(button('保存', modal()).disabled).toBe(true);
  await click('查询结果', modal());
  expect(reads.slice(from).filter((url) => url === list || url === detail || url === detail + '/preview')).toEqual([
    detail,
    list,
    detail + '/preview',
  ]);
  expect(rowReads()).toBe(2);
  expect(reads.filter((url) => url.includes('/commands/'))).toHaveLength(1);
  expect(selected('直属经理')).toBe('合成员工乙');
  expect(chosenDepartment()).toBe('本单部门1');
  status = 403;
  await click('保存');
  expect(writes).toEqual([write, write]);
  expect(modal().textContent).toContain('保存被拒403');
  checkGeneratedPage();
});

it('R4 对照 裁剪后关窗，换行再开原行只认当前行，不串用命令记录和草稿', async () => {
  const next = { ...ordinary, id: 'second' };
  const source = conflictReads(409, ordinary);
  await open();
  await editGenerated();
  await pick('直属经理', '合成员工乙');
  status = 412;
  source.items(withoutManagers(ordinary), next);
  await click('保存');
  expect(visibleTargets()).toEqual(['目标部门']);
  expect(modal().textContent).not.toContain('合成员工乙');
  await click('取消', modal());
  await click(confirmEdit);
  await click(edit, row('second'));
  expect(visibleTargets()).toEqual(targetLabels);
  expect(selected('直属经理')).toBe('合成经理');
  await click('取消', modal());
  await editGenerated();
  expect(visibleTargets()).toEqual(['目标部门']);
  expect(writes).toEqual([generatedPatch({ directManagerId: b })]);
  checkGeneratedPage();
});

it('R4 P2-4 第二次保存冲突，等待读回仍隐藏经理，恢复后按原草稿重提', async () => {
  const { source, write } = await unknownDraft();
  await originalWithoutManagers();
  await click('查询结果', modal());
  assertClipped(false, '未执行后仍被收权');
  const release = defer((url) => url === list);
  status = 412;
  await click('保存');
  expect(source.codes).toEqual([409]);
  expect.soft(writes).toEqual([write, generatedPatch(moved)]);
  assertClipped(false, '第二次保存冲突等待中');
  source.items(ordinary);
  pending = undefined;
  await release({});
  await click(confirmEdit, modal());
  expect.soft(selected('直属经理')).toBe('合成员工乙');
  status = 200;
  await click('保存');
  expect(writes).toEqual([write, generatedPatch(moved), generatedPatch(changedBoth, 2)]);
  checkGeneratedPage();
});

it('R4 P2-4 未执行重读在途关窗，列表重读成功后迟到的旧响应不能覆盖', async () => {
  const { source, write } = await unknownDraft();
  await originalWithoutManagers();
  const release = defer((url) => url === list);
  const delayed = pending;
  pending = (url) => notExecuted(url) ?? delayed?.(url);
  await click('查询结果', modal());
  expect.soft(rowReads()).toBe(3);
  await click('取消', modal());
  pending = undefined;
  source.items({ ...ordinary, departmentName: '本次部门' });
  await click(reloadLabel);
  expect(row('generated').textContent).toContain('本次部门');
  source.items({ ...ordinary, departmentName: '迟到部门' });
  await release({});
  expect(document.body.textContent).not.toContain('迟到部门');
  expect(row('generated').textContent).toContain('本次部门');
  await editGenerated();
  expect(visibleTargets()).toEqual(targetLabels);
  expect(selected('直属经理')).toBe('合成经理');
  expect(writes).toEqual([write]);
  checkGeneratedPage();
});

// DEC-1603：只看核对表中的最新值和我的输入，表单里已有的姓名不能代替核对。
function reviewedTargets() {
  const rows = [...modal().querySelectorAll('table tbody tr')];
  return rows
    .map((entry) => [...entry.querySelectorAll('td')].map((td) => td.textContent?.replace(/^"|"$/g, '') ?? ''))
    .filter(([label = '']) => targetLabels.includes(label))
    .map(([label, , latest, mine]) => [label, latest, mine])
    .sort();
}

type SecondConflict = 409 | 412 | '再次未知';
type RestoredTarget = '目标部门' | '直属经理' | '虚线经理';

async function secondConflict(code: SecondConflict, target: RestoredTarget, latest: TransferRow) {
  const first = { ...ordinary, directManagerId: null };
  transferResponses([first]);
  const source = conflictReads(code === 412 ? 412 : 409, first);
  await open();
  await editGenerated();
  await pick('目标部门', '本单部门1');
  await pick(target === '虚线经理' ? target : '直属经理', '合成员工乙');
  const supervisor = target === '虚线经理' ? { dottedManagerId: b } : { directManagerId: b };
  const both = { ...moved, ...supervisor };
  const department = target === '目标部门';
  status = 0;
  await click('保存');
  expect(writes).toEqual([generatedPatch(both)]);
  source.items(
    department ? { ...clipDepartment(), directManagerId: null, dottedManagerId: null } : withoutManagers(first),
  );
  pending = notExecuted;
  await click('回查原单', modal());
  await click('查询结果', modal());
  assertClipped(department, '首笔未执行，第二笔仅提交仍可见字段');
  source.items(latest);
  status = code === '再次未知' ? 0 : 412;
  await click('保存');
  if (code === '再次未知') {
    expect(button('保存', modal()).disabled).toBe(true);
    revision = 2;
    await click('查询结果', modal());
  }
  const sent = [generatedPatch(both), generatedPatch(department ? supervisor : moved)];
  expect(writes).toEqual(sent);
  expect(source.codes).toEqual(code === '再次未知' ? [] : [code]);
  expect(reads.filter((url) => url.includes('/commands/'))).toHaveLength(code === '再次未知' ? 2 : 1);
  expect(rowReads()).toBe(4);
  expect(button('保存', modal()).disabled).toBe(true);
  checkGeneratedPage();
  return { sent, both };
}

async function submitReviewed(sent: unknown[], next: unknown[]) {
  await click(confirmEdit, modal());
  expect(writes).toEqual(sent);
  status = 200;
  await click('保存');
  expect(writes).toEqual([...sent, next]);
  checkGeneratedPage();
}

const colleagueDepartment = { departmentId: crypto.randomUUID(), departmentName: '同事调整部门' };
for (const [code, target] of [
  [409, '直属经理'],
  ['再次未知', '直属经理'],
  [412, '直属经理'],
  [412, '目标部门'],
  [412, '虚线经理'],
] as const) {
  it('R5 P2-7 第二笔' + code + '，核对恢复的' + target + '并显式按新版本提交', async () => {
    const department = target === '目标部门';
    const dotted = target === '虚线经理';
    const latest = {
      ...ordinary,
      directManagerId: dotted || department ? null : manager,
      dottedManagerId: dotted ? manager : null,
      ...(department ? colleagueDepartment : {}),
    };
    const { sent, both } = await secondConflict(code, target, latest);
    expect.soft(reviewedTargets()).toEqual(
      [
        ['目标部门', department ? '同事调整部门' : '已有部门', '本单部门2'],
        [dotted ? '虚线经理' : '直属经理', department ? '--' : '合成经理', '合成员工乙'],
      ].sort(),
    );
    await submitReviewed(sent, generatedPatch(both, 2));
  });
}

it('R5 P2-7 对照 经理仍被裁剪，核对不透露姓名或隐藏差异，后续只提交部门', async () => {
  const latest = { ...withoutManagers(ordinary), ...colleagueDepartment };
  const { sent } = await secondConflict(409, '直属经理', latest);
  assertClipped(false, '冲突重读仍无权');
  expect(reviewedTargets()).toEqual([['目标部门', '同事调整部门', '本单部门2']]);
  expect(modal().querySelector('table')?.textContent).not.toMatch(/经理|隐藏|不在可见范围/);
  await submitReviewed(sent, generatedPatch(moved, 2));
});

it('R5 P2-7 对照 恢复的经理和草稿相同，不列差异也不重发经理', async () => {
  const latest = { ...ordinary, ...colleagueDepartment, directManagerId: b };
  const { sent } = await secondConflict(409, '直属经理', latest);
  expect(reviewedTargets()).toEqual([['目标部门', '同事调整部门', '本单部门2']]);
  await submitReviewed(sent, generatedPatch(moved, 2));
});

it('R5 P2-7 第二笔已提交的部门与最新值相同，只核对和提交恢复的经理', async () => {
  const latest = { ...ordinary, departmentId: null, departmentItemId: 'new', departmentName: null };
  const { sent } = await secondConflict(409, '直属经理', latest);
  expect.soft(reviewedTargets()).toEqual([['直属经理', '合成经理', '合成员工乙']]);
  await submitReviewed(sent, generatedPatch({ directManagerId: b }, 2));
});

it('R5 P2-7 手工行对照 首笔未知回查缺键，第二笔仍带经理，冲突只核对服务端变化', async () => {
  const { source, write } = await unknownDraft(false, false);
  await click('回查原单', modal());
  await click('查询结果', modal());
  expect(rowReads()).toBe(2);
  source.items({ ...manual, directManagerId: null });
  status = 409;
  await click('保存');
  expect(source.codes).toEqual([409]);
  expect(rowReads()).toBe(3);
  expect(reads.filter((url) => url.includes('/commands/'))).toHaveLength(1);
  expect(writes).toEqual([write, write]);
  expect(button('保存', modal()).disabled).toBe(true);
  expect(reviewedTargets()).toEqual([['直属经理', '--', '合成员工乙']]);
  checkGeneratedPage();
  await submitReviewed([write, write], patch({ ...changedBoth, positionId: null }, 2));
});
