// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { AppPages } from '../foundation/AppPages.js';
import { ui } from '../foundation/messages.js';
import { PermissionsProvider } from '../foundation/Permissions.js';
import { SessionProvider, type Session } from '../foundation/Session.js';

const session: Session = {
  tenantId: 'tenant',
  identityKey: 'reader',
  timezone: 'Asia/Shanghai',
  tenantName: '',
  displayName: '',
  source: 'server',
};
const host = document.createElement('div');
let root: Root;
const path = '/api/tenant/onboarding/integration/views/initiated';
async function openList(entryObjects: string[], items: object[]) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {} }));
  const requests: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    if (String(url).endsWith('/permission/me/snapshot')) {
      const apps = [{ app: 'transfer', visible: true, entryObjects }];
      return Response.json({ session: { ...session, userId: 'reader' }, apps, scope: [], adminMenus: [] });
    }
    requests.push(String(url));
    if (requests.length === 1) return Response.json({ items, total: 31 });
    return Response.json({ error: { code: 'FORBIDDEN', message: '合成拒绝明细' } }, { status: 403 });
  });
  document.body.append(host);
  root = createRoot(host);
  const router = h(MemoryRouter, { initialEntries: ['/integration'], children: h(AppPages) });
  await act(async () =>
    root.render(h(SessionProvider, { session, children: h(PermissionsProvider, { children: router }) })),
  );
  await act(async () => vi.dynamicImportSettled());
  return requests;
}
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('缺融入权限时直达页面也不读列表', async () => {
  expect(await openList(['TenantBase.EmploymentRecord'], [])).toEqual([]);
  expect(host.textContent).toContain(ui.denied);
});

const grants = ['TenantBase.EmploymentRecord', 'TenantBase.OnboardingIntegration'];
it('按服务端分页显示已发起计划，翻页遇 403 清除旧行、总数和拒绝明细', async () => {
  const requests = await openList(grants, [
    {
      id: 'plan-id',
      employeeName: '合成员工',
      employeeCode: 'ZZ01',
      name: { 'zh-CN': '合成方案' },
      status: 'completed',
      startOn: '2026-03-01',
      completedAt: '2026-03-15T18:30:00Z',
    },
  ]);
  expect(requests).toEqual([path + '?page=1&pageSize=15']);
  for (const text of [
    '已发起员工',
    '合成员工',
    'ZZ01',
    '合成方案',
    '已完成',
    '2026-03-01',
    '2026-03-16',
    ui.totalRows(31),
  ])
    expect(host.textContent).toContain(text);
  expect(host.textContent).not.toContain('plan-id');
  await act(async () => host.querySelector<HTMLElement>('.ant-pagination-item-2')!.click());
  expect(requests[1]).toBe(path + '?page=2&pageSize=15');
  expect(host.textContent).toContain(ui.denied);
  expect(host.textContent).not.toMatch(/合成|ZZ01|31/);
});

it('字段裁剪后无 id 仍显示行，不补出被裁剪的姓名、方案和状态列', async () => {
  await openList(grants, [{ employeeCode: 'ZZ02' }, { employeeCode: 'ZZ03' }]);
  expect(host.textContent).toContain('ZZ02');
  expect(host.textContent).toContain('ZZ03');
  expect([...host.querySelectorAll('thead th')].map((node) => node.textContent)).toEqual(['工号']);
});
