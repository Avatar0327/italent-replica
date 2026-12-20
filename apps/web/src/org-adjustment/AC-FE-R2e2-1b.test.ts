// @vitest-environment happy-dom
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
    snapshot: { objects: { [object]: { dataOperations: { create: !deny.has('create'), update: true } } } },
    can: (code: string, level: string) =>
      code === 'EditAdjustOrgDetailBtn' || (level === 'app_page' && !deny.has(code)),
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
const detail = collection + '/oa';
const node = { personInChargeName: null, masked: [], children: [], establishment: null, orgId: null, mark: 'added' };
const added = { ...node, key: 'draft', itemId: 'draft', name: '本单部门' };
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
let root: ReturnType<typeof createRoot>;
let status: number;
let reads: number;
let writes: unknown[];
let revision: number;
let confirmed: boolean;
let waitPreview: Promise<void> | undefined;
let pending: boolean;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  deny.clear();
  status = 201;
  reads = 0;
  writes = [];
  revision = 1;
  confirmed = false;
  pending = false;
  waitPreview = undefined;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method !== 'GET') {
      writes.push([url, init.method, new Headers(init.headers).get('if-match'), JSON.parse(String(init.body))]);
      if (!status) throw new TypeError('offline');
      if (status === 409) revision++;
      if (status !== 201)
        return Response.json(
          {
            error: {
              code: { 409: 'REVISION_CONFLICT', 403: 'FORBIDDEN', 400: 'VALIDATION_FAILED' }[status],
              message: '服务端拒绝' + status,
            },
          },
          { status },
        );
      confirmed = true;
      return Response.json({ adjustmentId: 'oa', revision: ++revision, items: [{ id: 'new', seq: 2 }] }, { status });
    }
    if (url.includes('/commands/')) {
      if (pending) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      confirmed = true;
      return Response.json({
        commandId: url.split('/').at(-2),
        status: 'succeeded',
        commandType: 'POST /api/tenant/org-adjustment/adjustments/:id/org-items',
        businessId: null,
        revision: ++revision,
        httpStatus: 201,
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
    if (url === detail + '/preview') {
      reads++;
      await waitPreview;
      const children = confirmed ? [added, { ...added, key: 'new', itemId: 'new', name: '新建部门' }] : [added];
      return Response.json({
        adjustmentId: 'oa',
        effectiveDate: '2026-12-21',
        roots: [{ ...node, key: 'org', orgId: 'org', itemId: 'edited', name: '现有部门', mark: 'changed', children }],
      });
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
  await act(async () => root.render(h(SessionProvider, { session, children })));
  const title = [...document.querySelectorAll('.ant-tree-title')].find((t) =>
    t.textContent?.includes(target),
  ) as HTMLElement;
  await act(async () => title.click());
}
async function start(label = '新建下级组织') {
  await click(label);
  await change('组织名称', '新建部门');
}
for (const [target, ref] of [
  ['现有部门', { orgId: 'org' }],
  ['本单部门', { itemId: 'draft' }],
] as const) {
  it.each([
    ['新建下级组织', 'editor.sub'],
    ['新建同级组织', 'editor.peer'],
    ['新建组织', 'editor.create'],
  ])('%s 引用' + target + '并刷新 added', async (label, entry) => {
    await open(target);
    await start(label);
    if (entry === 'editor.create') await change('上级组织', target === '现有部门' ? 'org' : 'draft');
    await change('编码', 'NEW');
    await change('简称', '新');
    await click('保存');
    expect(writes).toEqual([
      [
        detail + '/org-items',
        'POST',
        '1',
        {
          entry,
          adjustType: 1,
          [entry === 'editor.peer' ? 'siblingOf' : 'parent']: ref,
          name: '新建部门',
          code: 'NEW',
          shortName: '新',
        },
      ],
    ]);
    expect(reads).toBe(2);
    expect(document.querySelector('.ant-tree')?.textContent).toContain('新建部门新增');
  });
}
it.each([
  ['AddSubOrgApprovalDetails', '新建下级组织'],
  ['AddPeerOrgApprovalDetail', '新建同级组织'],
  ['AddOrgBtn', '新建组织'],
])('缺 %s 隐藏对应按钮', async (code, label) => {
  deny.add(code);
  await open();
  expect(button(label)).toBeUndefined();
  expect(['新建下级组织', '新建同级组织', '新建组织'].filter((x) => button(x))).toHaveLength(2);
});
it('按两个对象投影字段', async () => {
  deny.add('code').add('orgItems.shortName');
  await open();
  await start();
  expect(document.querySelector('[aria-label="编码"],[aria-label="简称"]')).toBeNull();
  await click('保存');
  expect(writes).toEqual([
    [
      detail + '/org-items',
      'POST',
      '1',
      { entry: 'editor.sub', adjustType: 1, parent: { orgId: 'org' }, name: '新建部门' },
    ],
  ]);
});
it.each([400, 403, 409])('%i 保留输入，冲突重读核对后按新版本提交', async (code) => {
  status = code;
  await open();
  await start();
  await click('保存');
  expect(document.body.textContent).toContain('服务端拒绝' + code);
  expect(document.querySelector<HTMLInputElement>('[aria-label="组织名称"]')?.value).toBe('新建部门');
  if (code === 409) {
    expect(reads).toBe(2);
    await click('已核对差异，继续编辑');
  }
  status = 201;
  await click('保存');
  expect(writes[1]).toMatchObject({ 2: code === 409 ? '2' : '1' });
  expect(document.querySelector('.ant-tree')?.textContent).toContain('新建部门新增');
});
it('断网锁定，关闭重开仍锁定，查询确认后刷新', async () => {
  status = 0;
  await open();
  await start();
  await click('保存');
  expect(button('保存')?.disabled).toBe(true);
  await click('取消');
  await click('返回');
  await click('去调整');
  expect(button('新建组织')?.disabled).toBe(true);
  pending = true;
  await click('查询结果');
  expect(button('新建组织')?.disabled).toBe(true);
  pending = false;
  await click('查询结果');
  expect(writes).toHaveLength(1);
  expect(button('新建组织')?.disabled).toBe(false);
  expect(document.querySelector('.ant-tree')?.textContent).toContain('新建部门新增');
});

it.each(['create', 'name', 'parents', 'orgItems.adjustType', 'orgItems.parentOrgId'])(
  '缺少必需权限 %s 不开放新建',
  async (key) => {
    deny.add(key);
    await open();
    for (const label of ['新建下级组织', '新建同级组织', '新建组织']) expect(button(label)).toBeUndefined();
  },
);
it('409 等待预览重读才显示冲突与确认操作', async () => {
  await open();
  await start();
  status = 409;
  let release!: () => void;
  waitPreview = new Promise<void>((resolve) => {
    release = resolve;
  });
  await click('保存');
  expect(reads).toBe(2);
  expect(document.body.textContent).not.toContain('服务端拒绝409');
  expect(button('已核对差异，继续编辑')).toBeUndefined();
  await act(async () => release());
  expect(document.body.textContent).toContain('服务端拒绝409');
  await click('已核对差异，继续编辑');
  await click('取消');
});

const inputValue = (label: string) => document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)?.value;
it('编码冲突后预览 503，弹窗内重读保留草稿，修改编码后保存', async () => {
  await open();
  await start();
  await change('编码', 'USED');
  const request = fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = await request(url, init);
    if (response.status === 409) {
      revision = 1;
      return Response.json({ error: { code: 'CONFLICT', message: '编码已占用' } }, { status: 409 });
    }
    if (url === detail + '/preview' && reads === 2)
      return Response.json({ error: { code: 'UNAVAILABLE', message: '预览暂不可用' } }, { status: 503 });
    return response;
  });
  status = 409;
  await click('保存');
  const modal = button('保存')!.closest('[role="dialog"]')!;
  expect(modal.textContent).toContain('编码已占用');
  expect(button('保存')?.disabled).toBe(true);
  expect(reads).toBe(2);
  expect(modal.contains(button('重读预览')!)).toBe(true);
  await click('重读预览');
  expect(reads).toBe(3);
  expect(writes).toHaveLength(1);
  expect(inputValue('组织名称')).toBe('新建部门');
  expect(inputValue('编码')).toBe('USED');
  await change('编码', 'FREE');
  status = 201;
  await click('保存');
  expect(writes).toHaveLength(2);
  expect(writes[1]).toMatchObject({ 2: '1', 3: { name: '新建部门', code: 'FREE' } });
  expect(document.querySelector('.ant-tree')?.textContent).toContain('新建部门新增');
});

it('版本冲突在确认区显示生效日期原值和最新值，核对后草稿可编辑', async () => {
  await open();
  await start();
  const request = fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = await request(url, init);
    if (url !== detail && url !== detail + '/preview') return response;
    return Response.json({ ...(await response.json()), effectiveDate: '2026-12-23' });
  });
  status = 409;
  await click('保存');
  const modal = button('保存')!.closest('[role="dialog"]')!;
  expect(modal.textContent).not.toContain('字段值无变化');
  const cells = [...modal.querySelectorAll('tbody tr.ant-table-row td')].map((cell) => cell.textContent);
  expect(cells.slice(0, 3)).toEqual([
    '生效日期',
    expect.stringContaining('2026-12-21'),
    expect.stringContaining('2026-12-23'),
  ]);
  expect(inputValue('组织名称')).toBe('新建部门');
  expect(button('保存')?.disabled).toBe(true);
  await click('已核对差异，继续编辑');
  expect(writes).toHaveLength(1);
  await change('编码', 'NEW');
  status = 201;
  await click('保存');
  expect(writes[1]).toEqual([
    detail + '/org-items',
    'POST',
    '2',
    { entry: 'editor.sub', adjustType: 1, parent: { orgId: 'org' }, name: '新建部门', code: 'NEW' },
  ]);
});

it('保存收到错单号 201 保持结果未知，三个入口锁定且不重复 POST', async () => {
  await open();
  await start();
  const request = fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = await request(url, init);
    if (response.status !== 201) return response;
    return Response.json({ ...(await response.json()), adjustmentId: 'other' }, { status: 201 });
  });
  await click('保存');
  expect(button('保存')!.closest('[role="dialog"]')?.textContent).toContain('结果待确认');
  expect(button('保存')?.disabled).toBe(true);
  await click('保存');
  await click('取消');
  for (const label of ['新建下级组织', '新建同级组织', '新建组织']) {
    expect(button(label)?.disabled).toBe(true);
    await click(label);
  }
  expect(document.body.textContent).toContain('结果待确认');
  expect(writes).toHaveLength(1);
  await click('查询结果');
  expect(writes).toHaveLength(1);
});

it('无日期查看权时原单生效日被改，409 后提示无法核对，确认后草稿仍可编辑', async () => {
  deny.add('effectiveDate');
  const request = fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = await request(url, init);
    if (url !== detail && url !== detail + '/preview') return response;
    const record = await response.json();
    record.effectiveDate = revision === 1 ? '2026-12-21' : '2026-12-23';
    if (deny.has('effectiveDate')) delete record.effectiveDate;
    return Response.json(record);
  });
  await open();
  await start();
  status = 409;
  await click('保存');
  const modal = button('保存')!.closest('[role="dialog"]')!;
  expect(modal.querySelector('tbody')?.textContent).toContain('原单生效日无权查看，无法核对');
  expect(modal.textContent).not.toContain('字段值无变化');
  expect(modal.textContent).not.toMatch(/2026-12-(21|23)/);
  expect(button('保存')?.disabled).toBe(true);
  await click('已核对差异，继续编辑');
  expect(writes).toHaveLength(1);
  expect(inputValue('组织名称')).toBe('新建部门');
  await change('编码', 'NEW');
  expect(inputValue('编码')).toBe('NEW');
  expect(button('保存')?.disabled).toBe(false);
});

// 修复前页面仍有查看权，重读缺日期会误报“字段值无变化”。
it('弹窗打开后撤权，页面权限快照滞后时 409 重读缺日期仍提示无法核对', async () => {
  await open();
  await start();
  const request = fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = await request(url, init);
    if (url !== detail && url !== detail + '/preview') return response;
    const record = await response.json();
    delete record.effectiveDate;
    return Response.json(record);
  });
  status = 409;
  await click('保存');
  const modal = button('保存')!.closest('[role="dialog"]')!;
  expect(modal.textContent).not.toContain('字段值无变化');
  expect(modal.querySelector('tbody')?.textContent).toContain('原单生效日无权查看，无法核对');
  expect(button('保存')?.disabled).toBe(true);
  await click('已核对差异，继续编辑');
  expect(writes).toHaveLength(1);
  expect(inputValue('组织名称')).toBe('新建部门');
  await change('编码', 'NEW');
  expect(inputValue('编码')).toBe('NEW');
  expect(button('保存')?.disabled).toBe(false);
});
