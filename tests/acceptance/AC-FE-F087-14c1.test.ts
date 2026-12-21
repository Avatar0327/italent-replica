/// <reference lib="dom" />
// @vitest-environment happy-dom
/**
 * F-087-14c1：职责转交菜单页“查看转交记录”三页签（规格 docs/02_业务建模/30 菜单页；DT-R9）。
 * 夹具形状按后端：记录 GET /api/tenant/duty-transfers/records 返回 { total, items: DutyRecordView[] }
 * （apps/api/src/modules/duty-transfer/records.ts，按字段权限删键）；错误体 { error: { code, message } }；
 * 权限 /permission/me/objects/{code} 为 ObjectPermission，快照 /permission/me/snapshot 为 ServerSnapshot。
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const requireWeb = createRequire(resolve('apps/web/package.json'));
const { createElement: h, act } = requireWeb('react');
const { createRoot } = requireWeb('react-dom/client');
const { SessionProvider } = await import(resolve('apps/web/src/foundation/Session.tsx'));
const { PermissionsProvider } = await import(resolve('apps/web/src/foundation/Permissions.tsx'));
const { DutyTransferPage } = await import(resolve('apps/web/src/duty-transfer/DutyTransferPage.tsx'));

const OBJECT = 'TenantBase.DutyTransferCommon';
const RECORDS = '/api/tenant/duty-transfers/records';
const ALL_FIELDS = ['employeeId', 'receiverId', 'dutyType', 'dutyDetails', 'status', 'transferDate'].concat([
  'transferTime',
  'batchId',
  'source',
  'operatorId',
]);
const E1 = '87140000-0000-4000-8000-000000000001';
const E2 = '87140000-0000-4000-8000-000000000002';
const sessionOf = (identityKey: string) => ({
  tenantId: '10000000-0000-4000-8000-000000000871',
  userId: identityKey,
  identityKey,
  tenantName: '合成租户',
  displayName: '合成用户',
  timezone: 'Asia/Shanghai',
  today: '2026-11-02',
  source: 'server',
});
const record = (id: string, details: string) => ({
  id,
  employeeId: E1,
  receiverId: E2,
  dutyType: 1,
  dutyDetails: details,
  status: 1,
  transferDate: '2026-11-02',
  transferTime: '2026-11-02T02:00:00.000Z',
  batchId: null,
  source: 1,
  operatorId: '20000000-0000-4000-8000-000000000871',
  failure: null,
});
const trim = (row: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(row).filter(([key]) => key === 'id' || key === 'failure' || fields.includes(key)));

let host: HTMLDivElement;
let root: { render(node: unknown): void; unmount(): void };
let identity: string;
let objectStatus: number;
let recordStatus: number;
let fields: string[];
let rows: Record<string, unknown>[];
let requests: URL[];
let hold: Promise<unknown> | undefined;

const json = (status: number, body: unknown) => Response.json(body, { status });
function respond(input: RequestInfo | URL) {
  const url = new URL(String(input), 'http://local');
  const path = url.pathname;
  if (path.endsWith('/permission/me/snapshot'))
    return json(200, {
      session: sessionOf(identity),
      apps: [{ app: 'transfer', visible: true, entryObjects: [OBJECT] }],
      scope: [],
      adminMenus: [],
    });
  if (path.endsWith(`/permission/me/objects/${OBJECT}`))
    return objectStatus === 200
      ? json(200, { objectCode: OBJECT, dataOperations: {}, viewableFields: fields, editableFields: [], buttons: [] })
      : json(objectStatus, { error: { code: 'FORBIDDEN', message: '无权访问' } });
  if (path === RECORDS) {
    requests.push(url);
    if (recordStatus !== 200) return json(recordStatus, { error: { code: 'FORBIDDEN', message: '无权访问' } });
    // 同后端：按 page / pageSize 切片（默认 50），total 为全量条数。
    const size = Number(url.searchParams.get('pageSize') ?? 50);
    const start = (Number(url.searchParams.get('page') ?? 1) - 1) * size;
    return json(200, { total: rows.length, items: rows.slice(start, start + size).map(trim) });
  }
  if (path.startsWith('/api/tenant/personnel/employees/'))
    return json(200, { id: path.split('/').pop(), name: path.endsWith(E1) ? '合成员工甲' : '合成员工乙' });
  return json(404, { error: { code: 'NOT_FOUND', message: '不存在' } });
}
const settle = () => act(() => new Promise((done) => setTimeout(done, 40)));
async function render() {
  await act(async () =>
    root.render(
      h(SessionProvider, { session: sessionOf(identity) }, h(PermissionsProvider, null, h(DutyTransferPage))),
    ),
  );
  await settle();
  await settle();
}
const headers = () => Array.from(host.querySelectorAll('thead th')).map((node) => node.textContent?.trim());
const bodyText = () => host.querySelector('tbody')?.textContent ?? '';
const forbidden = () => !!host.textContent?.includes('暂无访问权限');
const text = (selector: string) => host.querySelector(selector)?.textContent?.trim();
const sourceFilter = () => host.querySelector('[aria-label="数据来源"]')?.closest('.ant-select');
const numbered = (n: number) =>
  record(`81400000-0000-4000-8000-${String(n).padStart(12, '0')}`, `合成部门第${String(n).padStart(2, '0')}条`);
async function clickTab(label: string) {
  const tab = Array.from(host.querySelectorAll('[role="tab"]')).find((node) => node.textContent === label);
  expect(tab, `应有页签：${label}`).toBeTruthy();
  await act(async () => (tab as HTMLElement).click());
  await settle();
}
async function clickButton(label: string) {
  const button = Array.from(host.querySelectorAll('button')).find(
    (node) => node.textContent?.replace(/\s/g, '') === label,
  );
  expect(button, `应有按钮：${label}`).toBeTruthy();
  await act(async () => (button as HTMLElement).click());
  await settle();
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {} }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (hold && new URL(String(input), 'http://local').pathname === RECORDS) await hold;
      return respond(input);
    }),
  );
  identity = '20000000-0000-4000-8000-000000000871';
  objectStatus = 200;
  recordStatus = 200;
  fields = [...ALL_FIELDS];
  rows = [record('81400000-0000-4000-8000-000000000001', '合成研发部 负责人')];
  requests = [];
  hold = undefined;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('AC-FE-F087-14c1 职责转交记录三页签', () => {
  it('三页签各发 tab 参数，待生效默认来源 = 菜单；列与规格原文一致', async () => {
    await render();
    const allColumns = ['被转交人', '数据来源', '职责类型', '职责描述', '接收人', '转交状态', '转交时间'];
    expect(requests.at(-1)?.searchParams.get('tab')).toBe('all');
    expect(requests.at(-1)?.searchParams.has('source')).toBe(false);
    expect(headers()).toEqual(allColumns);
    expect(bodyText()).toContain('合成员工甲');
    expect(bodyText()).toContain('合成员工乙');
    expect(bodyText()).toContain('【职责转交】菜单');
    expect(bodyText()).toContain('2026/11/02 10:00');
    await clickTab('待生效转交记录');
    expect(requests.at(-1)?.searchParams.get('tab')).toBe('pending');
    expect(requests.at(-1)?.searchParams.get('source')).toBe('1');
    expect(headers()).toEqual(['被转交人', '职责类型', '职责描述', '转交日期', '接收人', '操作人']);
    expect(host.querySelector('[aria-label="转交状态"]')).toBeNull();
    await clickTab('已完成转交记录');
    expect(requests.at(-1)?.searchParams.get('tab')).toBe('completed');
    expect(requests.at(-1)?.searchParams.has('source')).toBe(false);
    expect(headers()).toEqual(allColumns);
  });

  it('无本对象权限时显示无权限，不发记录请求', async () => {
    objectStatus = 403;
    await render();
    expect(forbidden()).toBe(true);
    expect(requests).toHaveLength(0);
    expect(host.querySelector('table')).toBeNull();
  });

  it('记录接口 403 后已显示的行被清空', async () => {
    await render();
    expect(bodyText()).toContain('合成研发部 负责人');
    recordStatus = 403;
    await clickButton('刷新');
    expect(forbidden()).toBe(true);
    // 专用无权限态（PageState forbidden）：主标题 + “刷新页面”动作；通用错误态没有这两样。
    expect(text('.ant-result-title')).toBe('暂无访问权限');
    expect(Array.from(host.querySelectorAll('button')).map((node) => node.textContent?.trim())).toContain('刷新页面');
    expect(host.textContent).not.toContain('合成研发部 负责人');
  });

  it('被字段权限裁掉的列与筛选不显示', async () => {
    fields = ALL_FIELDS.filter((field) => field !== 'receiverId' && field !== 'source');
    await render();
    expect(headers()).toEqual(['被转交人', '职责类型', '职责描述', '转交状态', '转交时间']);
    expect(host.querySelector('[aria-label="数据来源"]')).toBeNull();
    expect(host.querySelector('[aria-label="转交状态"]')).not.toBeNull();
  });

  it('换身份后不残留上一身份的记录', async () => {
    await render();
    expect(bodyText()).toContain('合成研发部 负责人');
    identity = '20000000-0000-4000-8000-000000000872';
    rows = [record('81400000-0000-4000-8000-000000000002', '合成市场部 店长')];
    let release = () => {};
    hold = new Promise<void>((done) => (release = done));
    await render();
    // 新身份记录尚未返回：旧身份的行已经不在。
    expect(host.textContent).not.toContain('合成研发部 负责人');
    expect(host.textContent).not.toContain('合成市场部 店长');
    release();
    await settle();
    expect(host.textContent).not.toContain('合成研发部 负责人');
    expect(bodyText()).toContain('合成市场部 店长');
  });

  it('待生效页签清除数据来源后，控件与请求仍为默认“菜单”（后端缺省即按菜单查）', async () => {
    await render();
    await clickTab('待生效转交记录');
    const clear = sourceFilter()?.querySelector('.ant-select-clear');
    if (clear) {
      await act(async () => {
        clear.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        clear.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await settle();
    }
    expect(sourceFilter()?.querySelector('.ant-select-selection-item')?.textContent).toBe('【职责转交】菜单');
    expect(requests.at(-1)?.searchParams.get('tab')).toBe('pending');
    expect(requests.at(-1)?.searchParams.get('source')).toBe('1');
  });

  it('DEC-1433⑥ 操作人列一律显示“--”，页面不出现平台用户 id', async () => {
    const operatorId = record('x', 'x').operatorId;
    await render();
    await clickTab('待生效转交记录');
    const column = headers().indexOf('操作人');
    expect(column).toBeGreaterThanOrEqual(0);
    expect(host.querySelector(`tbody tr.ant-table-row td:nth-child(${column + 1})`)?.textContent).toBe('--');
    expect(host.textContent).not.toContain(operatorId);
  });

  it('末页记录消失后刷新，页码回到最后有效页并显示该页数据', async () => {
    rows = Array.from({ length: 21 }, (_, i) => numbered(i + 1));
    await render();
    await act(async () => (host.querySelector('.ant-pagination-item-2') as HTMLElement).click());
    await settle();
    expect(requests.at(-1)?.searchParams.get('page')).toBe('2');
    expect(bodyText()).toContain('合成部门第21条');
    rows = rows.slice(0, 20);
    await clickButton('刷新');
    expect(requests.at(-1)?.searchParams.get('page')).toBe('1');
    expect(text('.ant-pagination-item-active')).toBe('1');
    expect(bodyText()).toContain('合成部门第01条');
    expect(bodyText()).toContain('合成部门第20条');
  });
});
