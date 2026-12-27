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
const detail = collection + '/adjust';
const list = detail + '/items/transfer';
const endpoint = detail + '/transfer-items';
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
const modal = () => document.querySelector('.ant-modal')!;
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

it('A3 DELETE 结果未知跨三区同槽，类型、版本均须精确匹配，不能重发', async () => {
  await open();
  status = 0;
  await remove();
  expect(
    store.get(JSON.stringify([session.tenantId, session.identityKey, detail + '/org-items']))?.context?.section,
  ).toBe('transfer');
  await click(job);
  expect(button('新建职位').disabled).toBe(true);
  await click(org);
  expect(button('新建组织').disabled).toBe(true);
  const type = 'DELETE ' + collection + '/:id/transfer-items/:id';
  resultType = type.replace('transfer', 'position');
  await click('查询结果');
  expect(button('新建组织').disabled).toBe(true);
  await click(view);
  resultType = type;
  resultRevision = 3;
  await click('查询结果');
  expect(button('删除', row('manual')).disabled).toBe(true);
  resultRevision = 2;
  await click('查询结果');
  expect(button('删除', row('manual')).disabled).toBe(false);
  expect(writes).toHaveLength(1);
});
it.each(['org', 'position'])('A3 %s 删除未知也锁住人员操作', async (section) => {
  await open(section);
  status = 0;
  await remove(section === 'org' ? 'new' : 'copy');
  await click(view);
  expect(button('删除', row('hidden')).disabled).toBe(true);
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
  expect(button('删除', row('manual')).disabled).toBe(true);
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
it.each(['transfer', 'detail'])('A5 %s 列序、名称、裁剪占位，生成行无操作，删除确认不显示 ID', async (page) => {
  await open(page);
  const editor = page === 'transfer';
  const region = document.querySelector(`section[aria-label="${editor ? view : '人员调动明细'}"]`)!;
  expect(region).toBeTruthy();
  expect([...region.querySelectorAll('thead th')].map((el) => el.textContent)).toEqual(
    editor ? [...headers, '操作'] : headers,
  );
  expect(row('generated').textContent).toContain('系统生成');
  expect(row('generated').textContent).toContain('本单部门1新部门职位');
  expect(row('generated').querySelectorAll('button')).toHaveLength(0);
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

  expect(region.textContent).not.toContain('新增调动');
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
  expect(row('manual').querySelectorAll('button')).toHaveLength(1);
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

  expect(region.textContent).not.toContain('新增调动');
  expect(region.querySelector('button')).toBeNull();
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
