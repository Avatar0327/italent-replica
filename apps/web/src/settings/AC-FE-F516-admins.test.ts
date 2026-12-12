/// <reference lib="dom" />
// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, h, uiHarness } from '../../../../tests/acceptance/support/f474-ui.js';
import { AdminsPage } from './AdminsPage.js';
let ui: ReturnType<typeof uiHarness>;
beforeEach(() => {
  ui = uiHarness();
});
afterEach(async () => ui.close());
it('AC-FE-F516 管理员显示主职部门，并从现有范围裁剪组织树读取筛选候选', async () => {
  await ui.render(h(AdminsPage, { code: 'permission.admins', title: '管理员', editable: false }), '/', undefined, {
    '/api/tenant/permission/admins': {
      items: [
        {
          id: 'admin',
          userId: 'user',
          displayName: '合成管理员',
          department: { id: 'org', name: '合成主职部门' },
          mous: [],
          role: 'audit_admin',
        },
      ],
      total: 1,
    },
    '/api/tenant/org/organizations/tree': {
      roots: [{ id: 'org', name: '合成主职部门', children: [] }],
      total: 1,
      hasDataPermission: true,
    },
  });
  expect(ui.host.querySelector('tbody')!.textContent).toContain('合成主职部门');
  expect(ui.host.querySelector('input[aria-label="部门"]')).not.toBeNull();
  const urls = vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url), 'http://localhost'));
  expect(urls.find((url) => url.pathname.endsWith('/organizations/tree'))!.searchParams.get('dimension')).toBe('admin');
});

const path = '/api/tenant/permission/admins';
const admin = { id: 'a', displayName: '合成目标', role: 'system_admin', mous: [], revision: 3 };
const buttons = () => Array.from(ui.host.querySelectorAll('button')).filter((b) => b.textContent === '撤销');
async function show(editable: boolean, canRevoke: boolean) {
  await ui.render(h(AdminsPage, { code: 'permission.admins', title: '管理员', editable }), '/', undefined, {
    [path]: { items: [{ ...admin, canRevoke }], total: 1 },
  });
}

it.each([
  [false, true],
  [true, false],
])('AC-FE-F657 菜单可编辑=%s 行可撤销=%s 时隐藏操作', async (edit, allowed) => {
  await show(edit, allowed);
  expect(ui.host.textContent).toContain(admin.displayName);
  expect(buttons()).toHaveLength(0);
});

it.each([200, 403])('AC-FE-F657 二次确认后带版本撤销，响应 %i 后不展示原数据', async (status) => {
  await show(true, true);
  const mock = vi.mocked(fetch).mockClear();
  expect(buttons()).toHaveLength(1);
  await act(async () => buttons()[0]!.click());
  expect(mock).not.toHaveBeenCalled();
  mock.mockResolvedValueOnce(Response.json({ error: { message: '隐藏详情' } }, { status }));
  if (status === 200) mock.mockResolvedValueOnce(Response.json({ items: [], total: 0 }));
  await act(async () => document.querySelector<HTMLButtonElement>('.ant-popconfirm .ant-btn-primary')!.click());
  const [url, init] = mock.mock.calls[0]!;
  expect([url, init?.method]).toEqual([`${path}/a/revoke`, 'POST']);
  const headers = new Headers(init?.headers);
  expect(headers.get('if-match')).toBe('3');
  expect(headers.get('idempotency-key')).toBeTruthy();
  if (status === 200) expect(String(mock.mock.calls[1]?.[0])).toContain(path);
  else expect(ui.host.textContent).toContain('暂无访问权限');
  expect(document.body.textContent).not.toContain(admin.displayName);
  expect(document.body.textContent).not.toContain('隐藏详情');
});
