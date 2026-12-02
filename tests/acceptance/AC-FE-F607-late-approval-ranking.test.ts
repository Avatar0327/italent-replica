/// <reference lib="dom" />
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { Window } from 'happy-dom';
import { expect, it, vi } from 'vitest';
import { cellText } from '../../apps/web/src/hr-reports/model.js';
import {
  processDefaults,
  processDetailTable,
  processDetailUrl,
  processOverviewUrl,
  type ProcessDetail,
  type ProcessOverview,
} from '../../apps/web/src/hr-analytics/process-model.js';
import {
  approveCurrent,
  approveTo,
  direct,
  otherwise,
  publishRouted,
  routeScene,
  taskPost,
  when,
} from './AC-APV-F478-support.js';
import { grantFieldAccess, permissionAdmin } from './AC-APV-support.js';
import { PROCESS_BASE } from './AC-HA-13c-support.js';

// 真实服务保留 Node 的 URL、Request 和 Response，页面才使用 happy-dom。
const dom = new Window({ url: 'http://localhost' });
for (const key of Object.getOwnPropertyNames(dom)) {
  if (key in globalThis) continue;
  const value = (dom as unknown as Record<string, unknown>)[key];
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(dom) : value,
  });
}
Object.assign(globalThis, { window: dom, document: dom.document, Event: dom.Event });
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.localStorage });

const database = useTestDb();
const requireWeb = createRequire(resolve('apps/web/package.json'));
const { createElement: h, act } = requireWeb('react');
const { createRoot } = requireWeb('react-dom/client');
const { SessionProvider } = await import(resolve('apps/web/src/foundation/Session.tsx'));
const { ProcessBoard } = await import(resolve('apps/web/src/hr-analytics/ProcessBoard.tsx'));

const today = '2026-10-20';
const code = 'lateApprovalByApprover';
const detailPath = `${PROCESS_BASE}/components/${code}`;
const filters = processDefaults(today);

async function lateApprovals() {
  const s = await routeScene(database().db, 'f607-instance-ranking');
  const { w, home, depts, people } = s;
  const avoid = { actions: { avoidSelf: false, avoidSubjects: true } };
  const nodes = s.nodes({
    n2: { approver: { type: 'object_field', value: 'direct_manager' } },
    n3: avoid,
    n4: avoid,
  });
  await publishRouted(w, nodes, {
    n2: [approveTo(when(1, 'eq', depts.d2, 'END'), when(2, 'eq', depts.d3, 'n4'), otherwise('n3'))],
    n3: [approveTo(direct('END'))],
  });

  async function start(employeeId: string, departmentId: string) {
    w.setNow('2026-10-05T01:00:00.000Z');
    const draft = await w.application(employeeId, { departmentId }, { effectiveDate: '2026-10-06' });
    const view = await w.submit(draft);
    w.setNow('2026-10-07T01:00:00.000Z');
    return view;
  }

  const systemIds: string[] = [];
  for (const node of ['n3', 'n4'] as const) {
    const view = await start(people[node].employeeId, node === 'n3' ? depts.d1 : depts.d3);
    await w.json(await taskPost(s, view, 'jump', { toNodeKey: node, comment: '跳转后由系统处理' }));
    const done = await w.detail(view.id);
    expect(done.status).toBe('approved');
    expect(done.tasks.find(({ nodeKey }) => nodeKey === node)).toMatchObject({ origin: 'subject_skip' });
    systemIds.push(view.id);
  }

  const manual = new Map<string, string>();
  for (let index = 0; index < 10; index += 1) {
    const manager = await w.person(`合成审批人 ${index}`, home);
    const subject = await w.person(`合成员工 ${index}`, home, { directManagerId: manager.employeeId });
    const view = await approveCurrent(s, await start(subject.employeeId, depts.d2));
    expect(w.pending(view)[0]?.assigneeUserId).toBe(manager.userId);
    expect((await approveCurrent(s, view)).status).toBe('approved');
    manual.set(view.id, manager.userId);
  }
  w.setNow(`${today}T01:00:00.000Z`);
  const admin = await permissionAdmin(w);
  const reader = people.n1.userId;
  await grantFieldAccess(admin, reader, { view: [] }, MODULE_OBJECTS.hrProcessDashboard);
  await w.json(
    await admin.api.request('PUT', '/api/tenant/permission/scopes/' + reader + '/TenantBase', {
      ...admin.asAdmin,
      ifMatch: 0,
      body: {
        kind: 'org_range',
        orgRanges: [home, ...Object.values(depts)].map((orgId) => ({ orgId, includeDescendants: false })),
      },
    }),
  );
  return { w, api: admin.api, systemIds, manual, reader, readerWithoutGrant: people.n4.userId };
}

async function waitFor<T>(read: () => T | null | undefined): Promise<T> {
  return vi.waitFor(async () => {
    await act(async () => {});
    const value = read();
    expect(value).toBeTruthy();
    return value!;
  });
}

it('AC-FE-F607 7.2.15 实例总数对齐 7.2.14，图仅前十且显示系统处理，系统明细审批人为 —', async () => {
  const { w, api, systemIds, manual, reader, readerWithoutGrant } = await lateApprovals();
  const get = (path: string) => api.request('GET', path, w.as(reader));
  const readWithoutGrant = (path: string) => api.request('GET', path, w.as(readerWithoutGrant));
  const overview = await w.json<ProcessOverview>(await get(processOverviewUrl(filters)));
  const ranking = overview.components.find((component) => component.code === code)!;
  const category = overview.components.find((component) => component.code === 'lateApprovalByCategory')!;
  const detailUrl = processDetailUrl(code, filters, 1, {});
  const detail = await w.json<ProcessDetail>(await get(detailUrl));
  expect(ranking.groups.find(({ key }) => key === 'system')).toMatchObject({ count: 2, label: '系统处理' });
  expect([ranking.groups.length, ranking.total, ranking.groups.reduce((sum, group) => sum + group.count, 0)]).toEqual([
    11,
    12,
    category.total,
  ]);
  expect([category.total, detail.total, detail.items.length]).toEqual([12, 12, 12]);
  expect(detail.items.map(({ instanceId }) => instanceId).sort()).toEqual([...systemIds, ...manual.keys()].sort());
  expect(
    detail.items
      .filter(({ group }) => group === 'system')
      .map(({ instanceId }) => instanceId)
      .sort(),
  ).toEqual([...systemIds].sort());
  expect((await readWithoutGrant(processOverviewUrl(filters))).status).toBe(403);
  expect((await readWithoutGrant(detailUrl)).status).toBe(403);

  const table = processDetailTable(detail);
  expect
    .soft(
      table.columns.map(({ label }) => label),
      '7.2.15 明细应显示审批人 ID 列',
    )
    .toEqual(['实例 ID', '审批人 ID']);
  for (const row of table.rows) {
    expect
      .soft(cellText('group', row.group), '系统实例审批人为空，人工实例只显示已披露的审批人 ID')
      .toBe(manual.get(String(row.instanceId)) ?? '—');
  }

  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const requests: URL[] = [];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, 'http://local');
    expect(init.method ?? 'GET').toBe('GET');
    requests.push(url);
    return get(url.pathname + url.search);
  });

  try {
    await act(async () =>
      root.render(
        h(
          SessionProvider,
          {
            session: {
              tenantId: w.tenant.id,
              userId: reader,
              identityKey: 'f607',
              timezone: 'Asia/Shanghai',
              source: 'server',
            },
          },
          h(ProcessBoard, { title: '人事流程看板', today, refresh() {} }),
        ),
      ),
    );
    const card = await waitFor(() => host.querySelector('article[aria-label="晚审批按审批人排名"]'));
    const bars = Array.from(card.querySelectorAll('.board-chart-label'), (label) => label.textContent);
    expect
      .soft(bars, '7.2.15 按实例数降序只画前十，系统处理保留显示名')
      .toEqual(['系统处理', ...[...manual.values()].sort().slice(0, 9)]);
    expect.soft(card.textContent).not.toContain('统计口径暂不可用');
    const systemBar = card.querySelector<HTMLButtonElement>('button[aria-label="查看详情：系统处理，2"]');
    expect(systemBar, '系统处理横条应按实例数显示，并能打开明细').not.toBeNull();
    await act(async () => systemBar!.click());

    const detailRows = () => Array.from(document.querySelectorAll('[role="dialog"] tbody tr[data-row-key]'));
    const rows = await waitFor(() => (detailRows().length === 2 ? detailRows() : null));
    expect(requests.find(({ pathname }) => pathname === detailPath)?.searchParams.get('group')).toBe('system');
    expect(rows.map((row) => Array.from(row.querySelectorAll('td'), (cell) => cell.textContent))).toEqual(
      [...systemIds].sort().map((id) => [id, '—']),
    );

    const eleventh = [...manual.values()].sort().at(-1)!;
    const instance = [...manual].find(([, approver]) => approver === eleventh)![0];
    await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] .ant-drawer-close')!.click());
    await waitFor(() => !detailRows().length || null);

    await act(async () => card.querySelector<HTMLButtonElement>('button[aria-label="查看详情"]')!.click());
    await waitFor(() => detailRows().length === 12 || null);
    const detailRequests = () => requests.filter(({ pathname }) => pathname === detailPath);
    expect(detailRequests().at(-1)?.searchParams.has('group'), '查看详情应先读全量实例').toBe(false);

    const group = document.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="分组"]')!;
    const press = (key: string, keyCode: number) =>
      act(async () => group.dispatchEvent(new KeyboardEvent('keydown', { key, keyCode, bubbles: true })));
    await press('Enter', 13);
    await waitFor(() => group.getAttribute('aria-expanded') === 'true' || null);
    // 从「全部分组」向上回绕，选中前十以外的最后一个分组。
    await press('ArrowUp', 38);
    const active = document.getElementById(group.getAttribute('aria-activedescendant') ?? '');
    expect(active?.getAttribute('aria-label'), '抽屉分组应包含第十一组').toBe(eleventh);
    await press('Enter', 13);

    const selected = await waitFor(() => (detailRows().length === 1 ? detailRows()[0] : null));
    expect(detailRequests().at(-1)?.searchParams.get('group')).toBe(eleventh);
    expect(Array.from(selected.querySelectorAll('td'), (cell) => cell.textContent)).toEqual([instance, eleventh]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
}, 120_000);
