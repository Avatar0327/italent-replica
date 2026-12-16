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
async function openList(entryObjects: string[], items: object[], total = 31, ...next: Promise<Response>[]) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {} }));
  const requests: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    if (String(url).endsWith('/permission/me/snapshot')) {
      const apps = [{ app: 'transfer', visible: true, entryObjects }];
      return Response.json({ session: { ...session, userId: 'reader' }, apps, scope: [], adminMenus: [] });
    }
    if (String(url).endsWith('/integration/views')) return Response.json({ counts: { initiated: 1 } });
    requests.push(String(url));
    if (requests.length === 1) return Response.json({ items, total });
    if (next.length) return next.shift()!;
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
  expect([...host.querySelectorAll('thead th')].map((node) => node.textContent)).toEqual([
    '姓名',
    '工号',
    '融入方案',
    '融入状态',
    '入职日期',
    '完成日期',
  ]);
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

async function chooseSize(size: number) {
  const selector = host.querySelector('.ant-select-selector')!;
  await act(async () => {
    selector.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  const options = document.querySelectorAll<HTMLElement>('.ant-select-item-option');
  const option = [...options].reverse().find((node) => node.textContent === `${size}${ui.perPage}`);
  expect(option).toBeDefined();
  await act(async () => option!.click());
}

it('AC-FE-F651A1 15 → 20 → 15 挂起时不回显旧行、总数或空态，忽略迟到的 20 条响应', async () => {
  let late!: (response: Response) => void;
  let finish!: (response: Response) => void;
  const requests = await openList(
    grants,
    [{ employeeName: '合成旧行' }],
    31,
    new Promise((resolve) => {
      late = resolve;
    }),
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  expect(host.textContent).toContain('合成旧行');
  await chooseSize(20);
  const pending = host.textContent;
  await chooseSize(15);
  expect(requests).toEqual([15, 20, 15].map((size) => `${path}?page=1&pageSize=${size}`));
  await act(async () => late(Response.json({ items: [{ employeeName: '合成迟到行' }], total: 20 })));
  for (const text of [host.textContent, pending]) {
    expect(text).not.toContain('合成');
    expect(text).not.toContain(ui.totalRows(31));
    expect(text).not.toContain(ui.empty);
    expect(text).toContain(ui.loading);
  }
  await act(async () => finish(Response.json({ items: [], total: 0 })));
  expect(host.textContent).toContain(ui.empty);
});

it('AC-FE-F651A1 第 2 页可见总数从 16 缩至 15 时自动回读第 1 页', async () => {
  const requests = await openList(
    grants,
    [{ employeeName: '合成旧行' }],
    16,
    Promise.resolve(Response.json({ items: [], total: 15 })),
    Promise.resolve(Response.json({ items: [{ employeeName: '合成新行' }], total: 15 })),
  );
  await act(async () => host.querySelector<HTMLElement>('.ant-pagination-item-2')!.click());
  expect(requests).toEqual([1, 2, 1].map((page) => `${path}?page=${page}&pageSize=15`));
  expect(host.textContent).toContain('合成新行');
  expect(host.textContent).toContain(ui.totalRows(15));
  expect(host.textContent).not.toContain(ui.empty);
});
