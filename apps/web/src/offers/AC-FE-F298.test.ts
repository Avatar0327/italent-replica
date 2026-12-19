// @vitest-environment happy-dom
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { message } from 'antd';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OFFER_APPROVAL_STATUSES, OFFER_VIEWS, missingOfferFields, offerRequiredFields } from '@italent/domain';
import { parseOfferCreate } from '../../../api/src/modules/offer/input.js';
// 后端错误类经 @italent/db 解析迁移目录，浏览器环境加载不了；只替换错误类，解析规则仍是真实的 createSchema。
vi.mock('../../../api/src/errors.js', () => ({ AppError: class extends Error {} }));
import { SessionProvider } from '../foundation/Session.js';
import { PermissionsProvider } from '../foundation/Permissions.js';
import { ui } from '../foundation/messages.js';
import { messages as forms } from '../foundation/forms/messages.js';
import { m as refText } from '../contracts/messages.js';
import { offerForm } from './messages.js';
const tenant = '10000000-0000-4000-8000-000000000001';
const snapshotFixture = {
  session: { tenantId: tenant, timezone: 'Asia/Shanghai' },
  apps: [],
  scope: [],
  adminMenus: [],
};
import { offerRow, offerPermission, listFixture } from '../../smoke/offer-list-fixture.js';
import { OfferList } from './OfferList.js';

let host: HTMLDivElement;
let root: Root;
let row: Record<string, unknown>;
let permission: typeof offerPermission;
let response: () => Promise<Response>;
const allText = () => document.body.textContent ?? '';
async function render(identityKey = 'reader') {
  await act(async () =>
    root.render(
      h(SessionProvider, {
        session: {
          tenantId: tenant,
          identityKey,
          tenantName: '',
          timezone: 'Asia/Shanghai',
          displayName: '',
          source: 'server',
        },
        children: h(PermissionsProvider, { children: h(MemoryRouter, { children: h(OfferList) }) }),
      }),
    ),
  );
}
async function click(text: string) {
  const button = [...document.querySelectorAll('button')].find((node) => node.textContent?.trim() === text);
  expect(button, text).toBeDefined();
  await act(async () => button!.click());
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addListener() {}, removeListener() {} }));
  row = { ...offerRow };
  permission = { ...offerPermission };
  response = async () => Response.json(listFixture([row]));
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/permission/me/snapshot')) return Response.json(snapshotFixture);
    if (url.includes('/permission/me/objects/')) return Response.json(permission);
    if (url.endsWith('/offers/views')) return Response.json({ items: OFFER_VIEWS });
    if ([`/offers/${offerRow.id}`, `/offers/${offerRow.id}/editing`].some((tail) => url.endsWith(tail)))
      return Response.json({ ...row, name: '合成详情候选人' });
    return response();
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('AC-FE-F298 真实列表与详情', () => {
  it.each(OFFER_APPROVAL_STATUSES)('待发与全部列表将审批状态 %s 显示为中文', async (status) => {
    row.approvalStatus = status;
    const labels = { unsubmitted: '未发起审批', approving: '审批中', approved: '审批通过', disapproved: '审批不通过' };
    const approvalCell = () => {
      const index = [...document.querySelectorAll('th')].findIndex((node) => node.textContent === '审批状态');
      expect(index).toBeGreaterThanOrEqual(0);
      return document.querySelector(`tr[data-row-key="${offerRow.id}"]`)?.querySelectorAll('td')[index]?.textContent;
    };
    await render();
    expect(approvalCell()).toBe(labels[status]);
    const allTab = document.querySelector<HTMLButtonElement>('button[aria-label="全部Offer"]');
    expect(allTab).not.toBeNull();
    await act(async () => allTab!.click());
    expect(approvalCell()).toBe(labels[status]);
  });

  it('列表显示服务端名称，点姓名用真实 ID 重读详情，六类名称不回落 UUID', async () => {
    await render();
    expect(allText()).toContain(offerRow.name);
    expect(allText()).toContain(offerRow.departmentName);
    await click(offerRow.name);
    expect(allText()).toContain('合成详情候选人');
    for (const key of ['departmentName', 'departmentFullName', 'positionName', 'postName', 'directManagerName'])
      expect(allText()).toContain(row[key]);
    for (const key of ['departmentId', 'positionId', 'postId', 'directManagerId'])
      expect(allText()).not.toContain(row[key]);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith(`/offers/${offerRow.id}`))).toBe(true);
    expect(allText()).not.toContain('演示数据');
  });
  it('字段裁剪后隐藏列及详情字段，不拿旧值或 ID 补回名称', async () => {
    for (const key of ['departmentId', 'departmentName', 'departmentFullName', 'positionId', 'positionName'])
      delete row[key];
    permission = {
      ...permission,
      viewableFields: permission.viewableFields.filter((key) => !['departmentId', 'positionId'].includes(key)),
    };
    await render();
    expect([...document.querySelectorAll('th')].map((node) => node.textContent)).not.toContain('录用部门');
    await click(offerRow.name);
    const detail = document.querySelector('.detail-drawer')!;
    expect(detail.textContent).not.toContain('录用部门');
    expect(detail.textContent).not.toContain('组织全称');
    expect(detail.textContent).not.toContain(offerRow.departmentName);
  });
  it('ID 可见且名称 null 时单元格为空占位，详情不显示 UUID', async () => {
    row.departmentName = null;
    row.departmentFullName = null;
    await render();
    const headers = [...document.querySelectorAll('th')].map((node) => node.textContent);
    const index = headers.findIndex((text) => text?.startsWith('录用部门'));
    const cells = document.querySelector(`tr[data-row-key="${offerRow.id}"]`)?.querySelectorAll('td');
    expect(cells?.[index]?.textContent).toBe('--');
    await click(offerRow.name);
    expect(document.querySelector('.detail-drawer')!.textContent).toContain('--');
    expect(allText()).not.toContain(offerRow.departmentId);
  });
  it.each(['empty', 'forbidden', 'network', 'scope'] as const)('区分列表状态 %s，不显示演示样例', async (state) => {
    response = async () => {
      if (state === 'network') throw new TypeError('Failed to fetch');
      if (state === 'forbidden') return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 });
      return Response.json({ ...listFixture([]), hasDataPermission: state !== 'scope' });
    };
    await render();
    expect(allText()).toContain(
      { empty: ui.empty, forbidden: ui.denied, network: ui.failed, scope: ui.noScope }[state],
    );
    expect(allText()).not.toContain('合成社招甲');
  });
  it('切换身份立即清旧列表，迟到响应不能带回旧身份数据', async () => {
    await render();
    expect(allText()).toContain(offerRow.name);
    const old: ((value: Response) => void)[] = [];
    response = () => new Promise((resolve) => old.push(resolve));
    await render('second-reader');
    expect(allText()).not.toContain(offerRow.name);
    response = async () => Response.json(listFixture([{ ...offerRow, name: '合成新身份候选人' }]));
    await render('third-reader');
    await act(async () => old.forEach((resolve) => resolve(Response.json(listFixture([offerRow])))));
    expect(allText()).toContain('合成新身份候选人');
    expect(allText()).not.toContain(offerRow.name);
  });
  it.each([403, 404, 503])('详情读取 %s 不拿列表数据冒充详情', async (status) => {
    await render();
    const original = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) =>
      String(input).endsWith(`/offers/${offerRow.id}`)
        ? Promise.resolve(Response.json({ error: { code: 'READ_FAILED' } }, { status }))
        : original(input, init),
    );
    await click(offerRow.name);
    const detail = document.querySelector('.detail-drawer')!;
    expect(detail.textContent).toContain(status === 403 ? ui.denied : status === 404 ? ui.missing : ui.failed);
    expect(detail.textContent).not.toContain(offerRow.departmentName);
  });
});

describe('AC-FE-F650a Offer 写表单', () => {
  const fields = ['entry', 'name', 'personalEmail', 'plannedEntryDate', 'departmentId'];
  const writer = (action = 'edit', deny = false) => {
    Object.assign(permission, {
      dataOperations: { create: true, update: true },
      buttons: [
        { buttonCode: 'create', level: 'list' },
        { buttonCode: 'update', level: 'detail' },
      ],
      viewableFields: [...fields, 'revision', 'positionId'],
      editableFields: fields,
    });
    Object.assign(row, { revision: 7, rowActions: { primary: [action], menu: [] } });
    const original = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url).includes('/org/organizations'))
        return Response.json({ items: [{ id: offerRow.departmentId, name: '合成部门' }] });
      if (!init?.body) return original(url, init);
      if (deny) return Response.json({ error: { code: 'FORBIDDEN', message: '敏感回执' } }, { status: 403 });
      return Response.json({ id: row.id, revision: 8, entrySync: 'pushed' });
    });
  };
  const input = (name: string) => document.querySelector<HTMLInputElement>(`.form-overlay #${name}`)!;
  async function fill(name: string, value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(name), value);
      input(name).dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  async function save(method: string, revision: string, body: object) {
    await act(async () => document.querySelector<HTMLButtonElement>('.form-overlay button.ant-btn-primary')!.click());
    const writes = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.body);
    expect(writes).toHaveLength(1);
    const [url, init] = writes[0]!;
    expect(url).toBe('/api/tenant/offers' + (method === 'POST' ? '' : '/' + offerRow.id));
    expect(init?.method).toBe(method);
    expect(new Headers(init?.headers).get('if-match')).toBe(revision);
    expect(new Headers(init?.headers).get('idempotency-key')).toBeTruthy();
    expect(JSON.parse(String(init?.body))).toEqual(body);
  }
  const cancel = () =>
    act(async () => document.querySelector<HTMLButtonElement>('.form-overlay .ant-drawer-footer button')!.click());
  const sentId = () =>
    new Headers(vi.mocked(fetch).mock.calls.find(([, init]) => init?.body)![1]?.headers).get('idempotency-key');
  const summary = (businessId: unknown, revision: number, extra = {}) =>
    Response.json({
      commandId: sentId(),
      status: 'succeeded',
      commandType: 'PUT /api/tenant/offers/:id',
      businessId,
      revision,
      ...extra,
    });
  const problem = (status: number, code: string) => Response.json({ error: { code } }, { status });
  describe('F650a2 新建入口', () => {
    const { name, personalEmail, plannedEntryDate, departmentId } = offerRow;
    const [level, person, company] = ['a0', 'a1', 'a2'].map((p) => `${p}000000-0000-4000-8000-000000000652`);
    const internBody = { name, personalEmail, plannedEntryDate, departmentId };
    const socialBody = { ...internBody, channelName: '合成渠道', costCenter: 'CC-652', levelId: level };
    Object.assign(socialBody, { directManagerId: person, hrbpId: person, contractCompanyId: company });
    const bodyOf = (entry: string) => ({ entry, ...(entry === 'offer' ? socialBody : internBody) });
    const social = offerRequiredFields(null);
    const created = '40000000-0000-4000-8000-000000000652';
    let departments: object[] = [];
    let departmentsDenied = (_: URLSearchParams) => false;
    const CREATE = 'POST /api/tenant/offers';
    // 实际候选读取（每页 200）的第 page 页拒权；首页 pageSize=1 的探测不拒（r2b 审查 P2-3(a)）。
    const actualPage = (page: number) => (q: URLSearchParams) =>
      q.get('pageSize') === '200' && q.get('page') === `${page}`;
    // n 个部门，已选部门放在第 at 条（下标）：对齐 RefSelect 的五页上限（r2b 审查第 147–157 行）。
    const many = (n: number, at: number) =>
      Array.from({ length: n }, (_, i) => ({ id: i === at ? departmentId : `dept-${i}`, name: `合成部门${i}` }));
    const primary = () => document.querySelector<HTMLButtonElement>('.form-overlay button.ant-btn-primary')!;
    const deferred = () => {
      let deliver!: (response: Response) => void;
      vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>((resolve) => (deliver = resolve)));
      return (response: Response) => act(async () => deliver(response));
    };
    const writes = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.body);
    // 候选按真实读口路径返回；部门可缩小范围或拒权（P2-3）。
    function author(editable: readonly string[] = social, deny = false) {
      writer('edit', deny);
      const granted = ['entry', ...editable];
      Object.assign(permission, {
        editableFields: granted,
        viewableFields: [...permission.viewableFields, ...granted],
      });
      departments = [{ id: departmentId, name: '合成部门' }];
      departmentsDenied = () => false;
      const refs = { '/job/levels': level, '/personnel/employees': person, '/master-data/companies': company };
      const original = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation(async (url, init) => {
        if (String(url).includes('/org/organizations')) {
          const q = new URL(String(url), 'http://local').searchParams;
          const size = Number(q.get('pageSize') ?? 200);
          const from = (Number(q.get('page') ?? 1) - 1) * size;
          if (departmentsDenied(q)) return problem(403, 'FORBIDDEN');
          return Response.json({ items: departments.slice(from, from + size), total: departments.length });
        }
        const hit = Object.entries(refs).find(([path]) => String(url).includes(path));
        return hit && !init?.body ? Response.json({ items: [{ id: hit[1], name: '合成候选' }] }) : original(url, init);
      });
    }
    const menuItem = (text: string) =>
      [...document.querySelectorAll<HTMLElement>('.ant-dropdown-menu-item')].find((n) => n.textContent === text)!;
    async function openCreate(entry: string) {
      if (entry === '新建Offer') return click(entry);
      await click('新建实习Offer ▾');
      await act(async () => menuItem(entry).click());
    }
    async function pick(field: string, text?: string) {
      const item = document.querySelector(`.form-overlay label[for="${field}"]`)!.closest('.ant-form-item')!;
      const select = item.querySelector('.ant-select-selector')!;
      await act(async () => select.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
      const options = [...document.querySelectorAll<HTMLElement>('.ant-select-item-option')];
      await act(async () => (text ? options.find((n) => n.textContent === text) : options.at(-1))!.click());
    }
    async function fillAll(entry: string) {
      for (const [key, value] of Object.entries({ name, personalEmail, plannedEntryDate })) await fill(key, value);
      await pick('departmentId');
      if (entry !== 'offer') return;
      for (const key of ['channelName', 'costCenter'] as const) await fill(key, socialBody[key]);
      for (const key of ['levelId', 'directManagerId', 'hrbpId', 'contractCompanyId']) await pick(key);
    }
    // 真实后端解析与必填校验（P2-1）：载荷不全时成功用例也不能算过。
    function backendAccepts(entry: string) {
      const sent = parseOfferCreate(JSON.parse(String(writes()[0]![1]!.body)));
      expect(missingOfferFields(entry === 'offer' ? null : 'intern', sent)).toEqual([]);
    }
    it.each([
      ['新建Offer', 'offer'],
      ['新建实习生', 'intern'],
    ])('%s：从真实候选新建，载荷过后端解析与必填校验，带入口', async (label, entry) => {
      author();
      await render();
      await openCreate(label);
      await fillAll(entry);
      await save('POST', '0', bodyOf(entry));
      backendAccepts(entry);
      expect(input('name')).toBeNull();
    });
    // F-729 改口径：校招生提前实习与新建实习生同一准入；无实习准入时整个下拉不显示（见下方“按各自必填字段隐藏入口”）。
    it('必填未填不发请求；有实习准入时校招生提前实习入口放开', async () => {
      author();
      await render();
      await openCreate('新建Offer');
      await act(async () => document.querySelector<HTMLButtonElement>('.form-overlay button.ant-btn-primary')!.click());
      expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.body)).toBe(false);
      await cancel();
      await click('新建实习Offer ▾');
      expect(menuItem('校招生提前实习').getAttribute('aria-disabled')).not.toBe('true');
    });
    describe('F-729 校招生提前实习：*校招Offer 下拉', () => {
      const campusId = '50000000-0000-4000-8000-000000000729';
      const full = {
        id: campusId,
        name: '合成校招甲',
        personalEmail: 'campus729@example.com',
        departmentName: '合成部门',
      };
      // 字段被裁剪：个人邮箱置空、部门不返回（F-728 trimOffer 口径）。
      const trimmed = { id: '50000000-0000-4000-8000-000000000730', name: '合成校招乙', personalEmail: null };
      const fullLabel = '合成校招甲 · campus729@example.com · 合成部门';
      const pageOf = (items: object[], total = items.length) => Response.json({ items, total, page: 1, pageSize: 20 });
      let campus: (q: URLSearchParams) => Response;
      const reads = () =>
        vi
          .mocked(fetch)
          .mock.calls.map(([url]) => new URL(String(url), 'http://local'))
          .filter((url) => url.pathname === '/api/tenant/offers/campus-candidates');
      const searchBy = (hits: (keyword: string) => Response) => {
        const ok = campus;
        campus = (q) => (q.get('keyword') ? hits(q.get('keyword')!) : ok(q));
      };
      function campusAuthor() {
        author();
        campus = (q) => Response.json({ items: [full, trimmed], total: 2, page: Number(q.get('page')), pageSize: 20 });
        const original = vi.mocked(fetch).getMockImplementation()!;
        vi.mocked(fetch).mockImplementation(async (url, init) => {
          const href = new URL(String(url), 'http://local');
          return href.pathname.endsWith('/campus-candidates') ? campus(href.searchParams) : original(url, init);
        });
      }
      const field = () => document.querySelector('.form-overlay label[for="campusOfferId"]')?.closest('.ant-form-item');
      const campusTexts = () =>
        [...document.querySelectorAll('.ant-select-item-option')]
          .map((n) => n.textContent ?? '')
          .filter((t) => t.includes('校招'));
      async function openCampus() {
        await render();
        await openCreate('校招生提前实习');
        await vi.waitFor(() => expect(reads().length).toBeGreaterThan(0));
      }
      const dropdown = () =>
        act(async () =>
          field()!
            .querySelector('.ant-select-selector')!
            .dispatchEvent(new MouseEvent('mousedown', { bubbles: true })),
        );
      async function chooseFull() {
        await dropdown();
        await vi.waitFor(() => expect(campusTexts()).toContain(fullLabel));
        await pick('campusOfferId', fullLabel);
      }
      // 真实鼠标点击：按下会先触发 rc-select 的外部点击收起（P2-3 r2），只调 click() 测不出。
      async function press(text: string) {
        const button = [...document.querySelectorAll('button')].find((n) => n.textContent?.trim() === text)!;
        for (const type of ['mousedown', 'mouseup', 'click'])
          await act(async () => void button.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true })));
      }
      const idle = () => act(() => new Promise((done) => setTimeout(done, 400)));
      async function search(keyword: string) {
        const box = field()!.querySelector<HTMLInputElement>('input')!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, keyword);
          box.dispatchEvent(new Event('input', { bubbles: true }));
        });
      }
      it('选项按接口渲染、裁剪字段不出空段；未选不提交并提示必填，选中后带 entry 与 campusOfferId', async () => {
        campusAuthor();
        await openCampus();
        expect(field()!.querySelector('.ant-form-item-required')?.textContent).toBe(offerForm.campusOffer);
        expect(field()!.textContent).toContain('请选择');
        expect(reads()[0]!.searchParams.get('page')).toBe('1');
        await fillAll('intern');
        await dropdown();
        await vi.waitFor(() =>
          expect(campusTexts()).toEqual(['合成校招甲 · campus729@example.com · 合成部门', '合成校招乙']),
        );
        await act(async () => primary().click());
        await vi.waitFor(() => expect(field()!.textContent).toContain(offerForm.required));
        expect(writes()).toHaveLength(0);
        await pick('campusOfferId', campusTexts()[0]);
        await save('POST', '0', { ...bodyOf('campus_early_intern'), campusOfferId: campusId });
        backendAccepts('campus_early_intern');
      });
      it('关键字检索带 keyword 重读首页；“加载更多”读下一页并追加', async () => {
        campusAuthor();
        const rows = Array.from({ length: 3 }, (_, i) => ({
          id: `${campusId.slice(0, -2)}${10 + i}`,
          name: `合成校招${i}`,
        }));
        campus = (q) => {
          const [page, size] = [Number(q.get('page')), Number(q.get('pageSize'))];
          return Response.json({
            items: rows.slice((page - 1) * 2, page * 2),
            total: rows.length,
            page,
            pageSize: size,
          });
        };
        await openCampus();
        await dropdown();
        await click(ui.noticeMore);
        await vi.waitFor(() => expect(reads().at(-1)!.searchParams.get('page')).toBe('2'));
        // 每页实返 2 条、共 3 条（少于虚拟列表可视数）：“加载更多”消失且三条各一次，替换、丢页、重复追加都判红（P3-1）。
        const more = () => [...document.querySelectorAll('button')].some((b) => b.textContent === ui.noticeMore);
        await vi.waitFor(() => expect(more()).toBe(false));
        expect(campusTexts()[0]).toBe('合成校招0');
        expect(campusTexts()).toEqual(['合成校招0', '合成校招1', '合成校招2']);
        await search('合成校招2');
        await vi.waitFor(() => expect(reads().at(-1)!.searchParams.get('keyword')).toBe('合成校招2'));
        expect(reads().at(-1)!.searchParams.get('page')).toBe('1');
      });
      it.each([
        ['准入 403（无 Offer id 查看权等）', 'CANDIDATE_ID_HIDDEN'],
        ['检索遇 FILTER_FIELD_HIDDEN', 'FILTER_FIELD_HIDDEN'],
      ])('候选接口%s：入口不可用提示，不显示空下拉，也不进整页拒权', async (_, reason) => {
        campusAuthor();
        const ok = campus;
        const denied = (q: URLSearchParams) => reason === 'CANDIDATE_ID_HIDDEN' || !!q.get('keyword');
        const body = { error: { code: 'FORBIDDEN', message: '合成拒绝', details: { reason } } };
        campus = (q) => (denied(q) ? Response.json(body, { status: 403 }) : ok(q));
        await openCampus();
        if (reason === 'FILTER_FIELD_HIDDEN') await search('合成');
        await vi.waitFor(() => expect(field()!.textContent).toContain(offerForm.campusUnavailable));
        expect(field()!.querySelector('.ant-select')).toBeNull();
        expect(allText()).not.toContain(ui.denied);
        expect(document.querySelector('.list-card')).not.toBeNull();
      });
      it.each(['CANDIDATE_ID_HIDDEN', 'FILTER_FIELD_HIDDEN'])('已选后检索 403 %s：旧选择作废', async (reason) => {
        campusAuthor();
        searchBy(() => Response.json({ error: { code: 'FORBIDDEN', details: { reason } } }, { status: 403 }));
        await openCampus();
        await fillAll('intern');
        await chooseFull();
        await search('合成');
        await vi.waitFor(() => expect(field()!.textContent).toContain(offerForm.campusUnavailable));
        await act(async () => primary().click());
        await vi.waitFor(() => expect(field()!.textContent).toContain(offerForm.required));
        expect(writes()).toHaveLength(0);
      });
      it('已选甲后检索：零命中出空态、命中乙不混入甲，无姓名行不拼占位段', async () => {
        campusAuthor();
        searchBy((k) => pageOf(k === '乙' ? [trimmed, { id: '0', departmentName: '校招部' }] : []));
        await openCampus();
        await chooseFull();
        await search('无此人');
        await vi.waitFor(() => expect(allText()).toContain(offerForm.campusEmpty));
        expect(campusTexts()).toEqual([]);
        await search('乙');
        await vi.waitFor(() => expect(campusTexts()).toEqual(['合成校招乙', '校招部']));
      });
      it('结果未知后重开：已选甲不在候选首页时显示已选占位，不露原始 ID', async () => {
        campusAuthor();
        await openCampus();
        await fillAll('intern');
        await chooseFull();
        vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
        await save('POST', '0', { ...bodyOf('campus_early_intern'), campusOfferId: campusId });
        campus = () => pageOf([trimmed], 21);
        await cancel();
        await openCreate('校招生提前实习');
        await vi.waitFor(() => expect(field()!.textContent).toContain(offerForm.campusChosen));
        expect(field()!.textContent).not.toContain(campusId);
      });
      it.each([
        ['503', () => problem(503, 'UNAVAILABLE'), offerForm.campusFailed],
        ['网络失败', () => Promise.reject(new TypeError('offline')), offerForm.campusFailed],
        ['401', () => problem(401, 'UNAUTHENTICATED'), ui.login],
      ])('搜甲成功后改搜乙首页 %s：不再展示甲，可重试的恢复后只剩乙', async (_, fail, text) => {
        campusAuthor();
        let broken = true;
        searchBy((k) => (k === '甲' ? pageOf([full]) : broken ? (fail() as Response) : pageOf([trimmed])));
        await openCampus();
        await dropdown();
        await search('甲');
        await vi.waitFor(() => expect(campusTexts()).toEqual([fullLabel]));
        await search('乙');
        await vi.waitFor(() => expect(field()!.textContent).toContain(text));
        expect(campusTexts()).toEqual([]);
        if (text === ui.login) return expect(field()!.textContent).not.toContain(ui.retry);
        broken = false;
        await press(ui.retry);
        await vi.waitFor(() => expect(campusTexts()).toEqual(['合成校招乙']));
        await idle();
        expect(reads().at(-1)!.searchParams.get('keyword')).toBe('乙');
        expect(campusTexts()).toEqual(['合成校招乙']);
      });
      it('搜乙续页失败后鼠标重试：保留乙首页并追加第二页，不回到无关键字首页', async () => {
        campusAuthor();
        let broken = true;
        const rows = [trimmed, { id: '1', name: '合成校招乙二' }, { id: '2', name: '合成校招乙三' }];
        const ok = campus;
        campus = (q) => {
          if (!q.get('keyword')) return ok(q);
          if (q.get('page') === '2') return broken ? problem(503, 'UNAVAILABLE') : pageOf(rows.slice(2), 3);
          return pageOf(rows.slice(0, 2), 3);
        };
        await openCampus();
        await dropdown();
        await search('乙');
        await vi.waitFor(() => expect(campusTexts()).toEqual(['合成校招乙', '合成校招乙二']));
        await click(ui.noticeMore);
        await vi.waitFor(() => expect(allText()).toContain(offerForm.campusFailed));
        broken = false;
        await press(ui.retry);
        await idle();
        expect(campusTexts()).toEqual(['合成校招乙', '合成校招乙二', '合成校招乙三']);
        expect(reads().at(-1)!.searchParams.get('keyword')).toBe('乙');
      });
      it('候选 503：可重试提示，重新加载后恢复；空列表显示空态文案', async () => {
        campusAuthor();
        let fail = true;
        campus = () =>
          fail ? problem(503, 'UNAVAILABLE') : Response.json({ items: [], total: 0, page: 1, pageSize: 20 });
        await openCampus();
        await vi.waitFor(() => expect(field()!.textContent).toContain(offerForm.campusFailed));
        expect(field()!.querySelector('.ant-select')).not.toBeNull();
        fail = false;
        await click(ui.retry);
        await vi.waitFor(() => expect(field()!.textContent).not.toContain(offerForm.campusFailed));
        await dropdown();
        await vi.waitFor(() => expect(allText()).toContain(offerForm.campusEmpty));
      });
    });
    it.each(['无新建操作', '入口字段不可编辑'])('%s：不显示新建入口', async (mode) => {
      writer();
      if (mode === '无新建操作') Object.assign(permission, { dataOperations: { create: false, update: true } });
      else permission.editableFields = fields.filter((field) => field !== 'entry') as never;
      await render();
      expect(allText()).toContain(offerRow.name);
      expect(allText()).not.toMatch(/新建Offer|新建实习Offer/);
    });
    it.each([
      ['普通新建缺职级编辑权', 'levelId', ['新建实习Offer ▾']],
      ['实习新建缺部门编辑权', 'departmentId', []],
    ])('%s：按各自必填字段隐藏入口，具备条件的入口保留', async (_, missing, kept) => {
      author(social.filter((field) => field !== missing));
      await render();
      expect(allText()).toContain(offerRow.name);
      const entries = [...document.querySelectorAll('button')].map((b) => b.textContent ?? '');
      expect(entries.filter((text) => text.startsWith('新建'))).toEqual(kept);
    });
    it.each([
      ['新增人员', 'new_hire'],
      ['实习生转正', 'intern_conversion'],
      ['无来源编辑权', undefined],
    ])('来源 %s：请求体按所选来源发送，无编辑权不发', async (label, source) => {
      author(source ? [...social, 'source'] : social);
      await render();
      await openCreate('新建Offer');
      await fillAll('offer');
      const radios = () => [...document.querySelectorAll<HTMLElement>('.form-overlay .ant-radio-wrapper')];
      if (!source) expect(radios()).toHaveLength(0);
      else
        await act(async () =>
          radios()
            .find((n) => n.textContent === label)!
            .querySelector('input')!
            .click(),
        );
      await save('POST', '0', { ...bodyOf('offer'), ...(source && { source }) });
      backendAccepts('offer');
    });
    it.each([
      ['全部读取', () => true],
      ['实际首页（探测成功）', actualPage(1)],
      ['第二页（首页成功）', actualPage(2)],
    ])('部门候选%s 403：整页拒权，表单与列表都不留', async (_, denied) => {
      author();
      departments = many(201, 0);
      departmentsDenied = denied;
      await render();
      await openCreate('新建实习生');
      await vi.waitFor(() => expect(allText()).toContain(ui.denied));
      expect(input('name')).toBeNull();
      expect(document.querySelector('.list-card')).toBeNull();
    });
    // 结果未知后按原命令查询，确认 failed/400：解锁并保留原输入（P2-3(a)(c)、P2-6 与分页核验的共同起点）。
    async function failedAfterUnknown() {
      author();
      await render();
      await openCreate('新建实习生');
      await fillAll('intern');
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
      await save('POST', '0', bodyOf('intern'));
      vi.mocked(fetch).mockResolvedValueOnce(
        summary(null, 0, { status: 'failed', httpStatus: 400, revision: null, commandType: CREATE }),
      );
      await click('查询结果');
      await fill('name', '合成改名');
    }
    it.each([
      ['部门核验读取 403', () => (departmentsDenied = () => true), ui.denied],
      ['部门共 1000 条、已选为第 1000 条', () => (departments = many(1000, 999)), refText.optionsLimit],
      ['部门共 1001 条、已选在首页', () => (departments = many(1001, 0)), refText.optionsLimit],
    ])('回查确认 400 后保存，%s：不放行，提示原因', async (_, change, text) => {
      await failedAfterUnknown();
      change();
      await act(async () => primary().click());
      await vi.waitFor(() => expect(writes().length > 1 || allText().includes(text)).toBe(true));
      expect(writes()).toHaveLength(1);
      expect(allText()).toContain(text);
      if (text === ui.denied) expect(input('name')).toBeNull();
    });
    it('回查确认 400 后保存，部门核验未返回时取消：抽屉关闭后不再提交', async () => {
      await failedAfterUnknown();
      const respond = deferred();
      await act(async () => primary().click());
      await cancel();
      await respond(Response.json({ items: departments, total: departments.length }));
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(input('name')).toBeNull();
      expect(writes()).toHaveLength(1);
    });
    it.each(['成功', '确认 403'])(
      '同一新建命令查询中关闭并重开，迟到%s：重开的抽屉接住结果，不再发 POST',
      async (mode) => {
        author();
        await render();
        await openCreate('新建实习生');
        await fillAll('intern');
        vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
        await save('POST', '0', bodyOf('intern'));
        const respond = deferred();
        await click('查询结果');
        await cancel();
        await openCreate('新建实习生');
        expect(input('name').disabled).toBe(true);
        const denied = { status: 'failed', httpStatus: 403, revision: null, commandType: CREATE };
        await respond(mode === '成功' ? summary(created, 1, { commandType: CREATE }) : summary(null, 0, denied));
        expect(input('name')).toBeNull();
        expect(allText().includes(ui.denied)).toBe(mode !== '成功');
        expect(writes()).toHaveLength(1);
      },
    );
    it('400 明确失败后取消：换入口不回填，部门范围缩小后旧部门不能再提交', async () => {
      author();
      await render();
      await openCreate('新建实习生');
      await fillAll('intern');
      vi.mocked(fetch).mockResolvedValueOnce(problem(400, 'VALIDATION_FAILED'));
      await save('POST', '0', bodyOf('intern'));
      await cancel();
      departments = [];
      await openCreate('新建Offer');
      expect(input('name').value).toBe('');
      for (const [key, value] of Object.entries({ name, personalEmail, plannedEntryDate })) await fill(key, value);
      await act(async () => document.querySelector<HTMLButtonElement>('.form-overlay button.ant-btn-primary')!.click());
      expect(writes()).toHaveLength(1);
      expect(allText()).not.toContain(departmentId);
    });
    it('新建 403：整页拒权，不留半截表单与回执', async () => {
      author(social, true);
      await render();
      await openCreate('新建实习生');
      await fillAll('intern');
      await save('POST', '0', bodyOf('intern'));
      expect(input('name')).toBeNull();
      expect(allText()).toContain(ui.denied);
      expect(allText()).not.toMatch(/敏感回执|合成接线候选人/);
    });
    it('结果未知：换入口重开仍锁定，按原命令查询成功后解锁', async () => {
      author();
      await render();
      await openCreate('新建Offer');
      await fillAll('offer');
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
      await save('POST', '0', bodyOf('offer'));
      await cancel();
      await openCreate('新建实习生');
      expect(input('name').disabled).toBe(true);
      vi.mocked(fetch).mockResolvedValueOnce(summary(created, 1, { commandType: 'POST /api/tenant/offers' }));
      await click('查询结果');
      expect(input('name')).toBeNull();
      expect(writes()).toHaveLength(1);
    });
    // P2-3(c)：结果未知期间锁照旧；回查确认失败 / 未执行后，已移出候选的旧部门不能再提交，须重选。
    const rollback = { businessType: null, httpStatus: 503, completedAt: '2026-12-14T00:00:00.000Z' };
    const failed400 = { status: 'failed', httpStatus: 400 };
    const notExecuted = { status: 'not_executed', ...rollback };
    it.each([
      ['failed/400', '直接', failed400],
      ['not_executed/503', '直接', notExecuted],
      ['failed/400', '查询中关闭，收到结果后重开', failed400],
      ['not_executed/503', '查询中关闭并重开后收到结果', notExecuted],
    ])('结果未知后部门缩小，回查确认 %s（%s）：选有效部门前 POST 只有 1 次', async (_, mode, verdict) => {
      author();
      await render();
      await openCreate('新建实习生');
      await fillAll('intern');
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
      await save('POST', '0', bodyOf('intern'));
      await cancel();
      const kept = 'd0000000-0000-4000-8000-000000000652';
      departments = [{ id: kept, name: '合成部门乙' }];
      await openCreate('新建实习生');
      expect(input('name').disabled).toBe(true);
      const result = { ...verdict, revision: null, commandType: CREATE };
      const respond = deferred();
      await click('查询结果');
      if (mode !== '直接') await cancel();
      if (mode.endsWith('重开后收到结果')) await openCreate('新建实习生');
      await respond(summary(null, 0, result));
      if (mode.endsWith('收到结果后重开')) await openCreate('新建实习生');
      await fill('name', '合成改名');
      const flagged = () => !!document.querySelector('.form-overlay .ant-form-item-has-error');
      await act(async () => primary().click());
      await vi.waitFor(() => expect(writes().length > 1 || flagged()).toBe(true));
      expect(writes()).toHaveLength(1);
      await pick('departmentId', '合成部门乙');
      await act(async () => primary().click());
      await vi.waitFor(() => expect(writes()).toHaveLength(2));
      expect(JSON.parse(String(writes()[1]![1]!.body))).toMatchObject({ name: '合成改名', departmentId: kept });
    });
    // P2-4：列表上的编辑回查与新建抽屉互不干扰，迟到结果只作用于原命令和原实例。
    it.each(['迟到成功', '迟到确认 403'])('编辑回查%s：新建抽屉里已填的姓名不清空，不多写', async (mode) => {
      author();
      await render();
      await click('Offer编辑');
      await fill('name', '合成甲修改');
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
      await save('PUT', '7', { name: '合成甲修改' });
      await cancel();
      let deliver!: (response: Response) => void;
      vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>((resolve) => (deliver = resolve)));
      await click('查询结果');
      await openCreate('新建实习生');
      await fill('name', '合成新建草稿');
      row.revision = 8;
      const denied = summary(null, 0, { status: 'failed', httpStatus: 403, revision: null });
      await act(async () => deliver(mode === '迟到成功' ? summary(row.id, 8) : denied));
      expect(input('name').value).toBe('合成新建草稿');
      expect(allText()).not.toContain(ui.denied);
      expect(writes()).toHaveLength(1);
    });
    // P2-7：迟到结果触发的列表重读失败（可恢复）时，新建草稿不随列表错误卸载，重新加载后仍在。
    it.each(['迟到成功', '迟到确认 403'])('编辑回查%s后列表重读 503：新建草稿保留，重新加载后仍在', async (mode) => {
      author();
      await render();
      await click('Offer编辑');
      await fill('name', '合成甲修改');
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
      await save('PUT', '7', { name: '合成甲修改' });
      await cancel();
      const late = deferred();
      await click('查询结果');
      await openCreate('新建实习生');
      await fill('name', '合成新建草稿');
      row.revision = 8;
      response = async () => problem(503, 'UNAVAILABLE');
      const denied = summary(null, 0, { status: 'failed', httpStatus: 403, revision: null });
      await late(mode === '迟到成功' ? summary(row.id, 8) : denied);
      await vi.waitFor(() => expect(allText()).toContain(ui.failed));
      expect(input('name')?.value).toBe('合成新建草稿');
      response = async () => Response.json(listFixture([row]));
      await click(ui.retry);
      await vi.waitFor(() => expect(allText()).not.toContain(ui.failed));
      expect(input('name')?.value).toBe('合成新建草稿');
      expect(writes()).toHaveLength(1);
    });
    // r4 P2-7①：列表明确拒权 / 登录失效后表单作废，重新加载期间与再遇 503 时都不恢复旧表单。
    async function retryInto503(sent = 1) {
      let fail!: () => void;
      response = () => new Promise<Response>((resolve) => (fail = () => resolve(problem(503, 'UNAVAILABLE'))));
      await click(ui.retry);
      expect(input('name')).toBeNull();
      await act(async () => fail());
      await vi.waitFor(() => expect(allText()).toContain(ui.failed));
      expect(input('name')).toBeNull();
      expect(writes()).toHaveLength(sent);
    }
    it.each([
      [403, 'FORBIDDEN'],
      [401, 'UNAUTHENTICATED'],
    ])('编辑回查迟到成功后列表 %s，重新加载遇 503：新建草稿不再出现', async (status, code) => {
      author();
      await render();
      await click('Offer编辑');
      await fill('name', '合成甲修改');
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
      await save('PUT', '7', { name: '合成甲修改' });
      await cancel();
      const late = deferred();
      await click('查询结果');
      await openCreate('新建实习生');
      await fill('name', '合成新建草稿');
      row.revision = 8;
      response = async () => problem(status, code);
      await late(summary(row.id, 8));
      await vi.waitFor(() => expect(input('name')).toBeNull());
      await retryInto503();
    });
    it('新建回查迟到成功后列表 403，重新加载遇 503：编辑表单不再出现，重开时重读详情', async () => {
      author();
      await render();
      await openCreate('新建实习生');
      await fillAll('intern');
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
      await save('POST', '0', bodyOf('intern'));
      const late = deferred();
      await click('查询结果');
      await cancel();
      await click('Offer编辑');
      await fill('name', '合成编辑草稿');
      response = async () => problem(403, 'FORBIDDEN');
      await late(summary(created, 1, { commandType: CREATE }));
      await vi.waitFor(() => expect(input('name')).toBeNull());
      const details = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('/editing')).length;
      const read = details();
      await retryInto503();
      response = async () => Response.json(listFixture([row]));
      await click(ui.retry);
      await click('Offer编辑');
      await vi.waitFor(() => expect(details()).toBe(read + 1));
    });
    // r5 P2-7③：列表拒权自动关掉结果未知的编辑抽屉后，审批中的单没有编辑按钮，列表上仍须按原 PUT 查询。
    it('新建迟到成功后列表 403 关掉结果未知的编辑，503 后恢复：审批中的 Offer 在列表按原 PUT 查询成功', async () => {
      author([...social, 'salaryAfterRegular']);
      Object.assign(row, { approvalStatus: 'approved', salaryAfterRegular: 10000 });
      await render();
      await openCreate('新建实习生');
      await fillAll('intern');
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
      await save('POST', '0', bodyOf('intern'));
      const late = deferred();
      await click('查询结果');
      await cancel();
      await click('Offer编辑');
      await fill('salaryAfterRegular', '12000');
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
      await act(async () => primary().click());
      const put = new Headers(writes()[1]![1]!.headers).get('idempotency-key');
      response = async () => problem(403, 'FORBIDDEN');
      await late(summary(created, 1, { commandType: CREATE }));
      await vi.waitFor(() => expect(input('name')).toBeNull());
      await retryInto503(2);
      Object.assign(row, { revision: 8, approvalStatus: 'approving', rowActions: { primary: [], menu: [] } });
      response = async () => Response.json(listFixture([row]));
      await click(ui.retry);
      await vi.waitFor(() => expect(allText()).toContain(offerRow.name));
      expect(allText()).not.toContain('Offer编辑');
      const verdict = { commandId: put, status: 'succeeded', commandType: 'PUT /api/tenant/offers/:id' };
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...verdict, businessId: row.id, revision: 8 }));
      await click('查询结果');
      expect(vi.mocked(fetch).mock.calls.some(([url]) => url === `/api/tenant/commands/${put}/result`)).toBe(true);
      await vi.waitFor(() => expect(allText()).not.toContain('查询结果'));
      expect(input('name')).toBeNull();
      expect(writes().map(([, init]) => init?.method)).toEqual(['POST', 'PUT']);
    });
    // r4 P2-3(c)：回查确认失败后连续纠错，直接被拒的新命令照样核部门，直到取消或保存成功；首次保存不读部门。
    it('回查确认 400 后邮箱再被拒 400，部门缩小后修正邮箱：选有效部门前 POST 保持 2 次', async () => {
      author();
      await render();
      await openCreate('新建实习生');
      await fillAll('intern');
      const orgReads = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/organizations'));
      const before = orgReads().length;
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
      await save('POST', '0', bodyOf('intern'));
      expect(orgReads()).toHaveLength(before);
      vi.mocked(fetch).mockResolvedValueOnce(summary(null, 0, { ...failed400, revision: null, commandType: CREATE }));
      await click('查询结果');
      const base = vi.mocked(fetch).getMockImplementation()!;
      const reject = async (url: RequestInfo | URL, init?: RequestInit) =>
        init?.body ? problem(400, 'VALIDATION_FAILED') : base(url, init);
      vi.mocked(fetch).mockImplementation(reject);
      await fill('personalEmail', 'retry652@example.com');
      await act(async () => primary().click());
      await vi.waitFor(() => expect(writes()).toHaveLength(2));
      vi.mocked(fetch).mockImplementation(base);
      departments = [{ id: 'd0000000-0000-4000-8000-000000000652', name: '合成部门乙' }];
      await fill('personalEmail', personalEmail);
      await act(async () => primary().click());
      await vi.waitFor(() => expect(allText()).toContain(offerForm.departmentGone));
      expect(writes()).toHaveLength(2);
    });
    // F-736：部门核验按命令缓存读取结果，同一命令重复核验不重读；重选部门、换新命令必须重读。
    const orgReads = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('/organizations'));
    async function failedWith(more: object[] = []) {
      author();
      departments = [...more, ...departments];
      await render();
      await openCreate('新建实习生');
      await fillAll('intern');
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
      await save('POST', '0', bodyOf('intern'));
      vi.mocked(fetch).mockResolvedValueOnce(summary(null, 0, { ...failed400, revision: null, commandType: CREATE }));
      await click('查询结果');
      return orgReads().length;
    }
    it('F-736 同一命令内多次核验只读一次部门，重选部门后重读', async () => {
      const base = await failedWith([{ id: 'd0000000-0000-4000-8000-000000000736', name: '合成部门乙' }]);
      await fill('name', '');
      await act(async () => primary().click());
      await vi.waitFor(() => expect(orgReads()).toHaveLength(base + 1));
      // 清空后选回原部门、改选乙再改回原部门：每次重选都重读。
      const item = document.querySelector('.form-overlay label[for="departmentId"]')!.closest('.ant-form-item')!;
      const clear = new MouseEvent('mousedown', { bubbles: true });
      await act(async () => item.querySelector('.ant-select-clear')!.dispatchEvent(clear));
      expect(item.querySelector('.ant-select-selection-item')).toBeNull();
      await pick('departmentId', '合成部门');
      await vi.waitFor(() => expect(orgReads()).toHaveLength(base + 2));
      await pick('departmentId', '合成部门乙');
      await vi.waitFor(() => expect(orgReads()).toHaveLength(base + 3));
      await pick('departmentId', '合成部门');
      await vi.waitFor(() => expect(orgReads()).toHaveLength(base + 4));
      await fill('name', '合成改名');
      await act(async () => primary().click());
      await vi.waitFor(() => expect(writes()).toHaveLength(2));
      expect(orgReads()).toHaveLength(base + 4);
      expect(JSON.parse(String(writes()[1]![1]!.body))).toMatchObject({ name: '合成改名', departmentId });
    });
    it('F-736 连续纠错：每条新命令各重读一次部门，不借上一命令的读取结果', async () => {
      const base = await failedWith();
      const original = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation(async (url, init) =>
        init?.body ? problem(400, 'VALIDATION_FAILED') : original(url, init),
      );
      await act(async () => primary().click());
      await vi.waitFor(() => expect(writes()).toHaveLength(2));
      expect(orgReads()).toHaveLength(base + 1);
      await act(async () => primary().click());
      await vi.waitFor(() => expect(writes()).toHaveLength(3));
      expect(orgReads()).toHaveLength(base + 2);
    });
    // r1 P2-1：再次点选当前已选部门（值不变、无 onChange）也算重选，作废缓存，保存时重读。
    async function reselect() {
      const item = document.querySelector('.form-overlay label[for="departmentId"]')!.closest('.ant-form-item')!;
      await act(async () =>
        item.querySelector('.ant-select-selector')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })),
      );
      const current = document.querySelector<HTMLElement>('.ant-select-item-option-selected')!;
      expect(current.textContent).toBe('合成部门');
      await act(async () => current.click());
    }
    const gone = 'd0000000-0000-4000-8000-000000000737';
    it('F-736 r1 部门有效→失效后再点选当前部门：保存重读，提示失效，不发 POST', async () => {
      const base = await failedWith();
      await fill('name', '');
      await act(async () => primary().click());
      await vi.waitFor(() => expect(orgReads()).toHaveLength(base + 1));
      departments = [{ id: gone, name: '合成部门乙' }];
      await reselect();
      await fill('name', '合成改名');
      await act(async () => primary().click());
      await vi.waitFor(() => expect(allText()).toContain(offerForm.departmentGone));
      expect(orgReads()).toHaveLength(base + 2);
      expect(writes()).toHaveLength(1);
    });
    it('F-736 r1 部门失效→恢复有效后再点选当前部门：保存重读，按原部门提交', async () => {
      const base = await failedWith();
      const valid = departments;
      departments = [{ id: gone, name: '合成部门乙' }];
      await act(async () => primary().click());
      await vi.waitFor(() => expect(allText()).toContain(offerForm.departmentGone));
      expect(orgReads()).toHaveLength(base + 1);
      departments = valid;
      await reselect();
      await act(async () => primary().click());
      await vi.waitFor(() => expect(writes()).toHaveLength(2));
      expect(orgReads()).toHaveLength(base + 2);
      expect(JSON.parse(String(writes()[1]![1]!.body))).toMatchObject({ name, departmentId });
    });
    it('新建回查挂起时关闭，再编辑另一单：原新建回查确认 403 不清编辑草稿', async () => {
      author();
      await render();
      await openCreate('新建实习生');
      await fillAll('intern');
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
      await save('POST', '0', bodyOf('intern'));
      let deliver!: (response: Response) => void;
      vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>((resolve) => (deliver = resolve)));
      await click('查询结果');
      await cancel();
      await click('Offer编辑');
      await fill('name', '合成乙草稿');
      const denied = { status: 'failed', httpStatus: 403, revision: null, commandType: 'POST /api/tenant/offers' };
      await act(async () => deliver(summary(null, 0, denied)));
      expect(input('name').value).toBe('合成乙草稿');
      expect(allText()).not.toContain(ui.denied);
      expect(writes()).toHaveLength(1);
    });
    it('从 0 新建到 1：抽屉关闭，主表出现新行，待发与全部数量同步', async () => {
      author();
      let items: object[] = [];
      response = async () => Response.json(listFixture(items));
      // 待发与各视图数量各自读未筛选读口的 total（七个视图）。
      const counts = () => [
        ...new Set([...document.querySelectorAll('.offer-views strong')].map((n) => n.textContent)),
      ];
      await render();
      expect(counts()).toEqual(['0']);
      await openCreate('新建实习生');
      await fillAll('intern');
      items = [row];
      await save('POST', '0', bodyOf('intern'));
      expect(input('name')).toBeNull();
      expect(allText()).toContain(offerRow.name);
      expect(counts()).toEqual(['1']);
      expect(document.querySelectorAll('.offer-views strong')).toHaveLength(7);
    });
  });
  it.each(['edit', 'editSync', '403'])('详情基线、差异提交和拒权清屏 %s', async (mode) => {
    const sync = mode === 'editSync';
    writer(sync ? mode : 'edit', mode === '403');
    await render();
    await click(sync ? '编辑并同步' : 'Offer编辑');
    expect(input('name')?.value).toBe('合成详情候选人');
    expect(input('positionId')).toBeNull();
    await fill('name', '合成修改');
    if (sync)
      await act(async () => document.querySelector<HTMLInputElement>('#syncPendingEntry input:not(:checked)')!.click());
    await save('PUT', '7', { name: '合成修改', ...(sync && { syncPendingEntry: true }) });
    expect(input('name')).toBeNull();
    if (mode === '403') {
      expect(allText()).toContain(ui.denied);
      expect(allText()).not.toMatch(/敏感回执|合成接线候选人|合成详情候选人/);
    }
  });
  it('再次编辑同一条时，新详情返回前不显示上次详情', async () => {
    writer();
    await render();
    await click('Offer编辑');
    expect(input('name').value).toBe('合成详情候选人');
    const cancel = document.querySelector<HTMLButtonElement>('.form-overlay .ant-drawer-footer button')!;
    await act(async () => cancel.click());
    vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>(() => {}));
    await click('Offer编辑');
    expect(input('name')).toBeNull();
  });
  it('同步默认否，读到 409 时保留草稿，核对后仅按新版本显式重提', async () => {
    writer('editSync');
    await render();
    await click('编辑并同步');
    expect(input('name')?.value).toBe('合成详情候选人');
    await fill('name', '合成新姓名');
    const mock = vi.mocked(fetch);
    mock.mockResolvedValueOnce(Response.json({ error: { code: 'REVISION_CONFLICT' } }, { status: 409 }));
    const body = { name: '合成新姓名', syncPendingEntry: false };
    await save('PUT', '7', body);
    row.revision = 8;
    row.personalEmail = 'changed@example.com';
    await click('重读最新版本');
    await click('已核对差异，继续编辑');
    expect(input('name').value).toBe(body.name);
    expect(input('personalEmail').value).toBe(row.personalEmail);
    expect(mock.mock.calls.filter(([, init]) => init?.body)).toHaveLength(1);
    mock.mockClear().mockResolvedValueOnce(Response.json({ id: row.id, revision: 9 }));
    await save('PUT', '8', body);
    expect(input('name')).toBeNull();
  });
  it('冲突重读时姓名转为只读，重提只发仍可编辑的邮箱', async () => {
    writer();
    await render();
    await click('Offer编辑');
    await fill('name', '合成旧草稿');
    const mock = vi.mocked(fetch);
    mock.mockResolvedValueOnce(Response.json({ error: { code: 'REVISION_CONFLICT' } }, { status: 409 }));
    await save('PUT', '7', { name: '合成旧草稿' });
    row.revision = 8;
    Object.assign(permission, { editableFields: ['personalEmail'] });
    await click('重读最新版本');
    await click('已核对差异，继续编辑');
    expect(input('name')).toBeNull();
    await fill('personalEmail', 'new@example.com');
    mock.mockClear().mockResolvedValueOnce(Response.json({ id: row.id, revision: 9 }));
    await save('PUT', '8', { personalEmail: 'new@example.com' });
  });
  it.each(['断网', '回执裁剪'])('%s 后锁定，按命令 ID 查询并回读同一 Offer，不重发写入', async (mode) => {
    writer();
    await render();
    await click('Offer编辑');
    expect(input('name')?.value).toBe('合成详情候选人');
    await fill('name', '合成修改');
    const mock = vi.mocked(fetch);
    if (mode === '断网') mock.mockRejectedValueOnce(new TypeError('offline'));
    else mock.mockResolvedValueOnce(Response.json({ name: '不可展示的回执' }));
    await save('PUT', '7', { name: '合成修改' });
    const commandId = new Headers(mock.mock.calls.find(([, init]) => init?.body)![1]?.headers).get('idempotency-key');
    expect(input('name').disabled).toBe(true);
    expect(allText()).not.toContain('不可展示的回执');
    const result = { commandId, status: 'succeeded', commandType: 'PUT /api/tenant/offers/:id', businessId: row.id };
    mock.mockResolvedValueOnce(Response.json({ ...result, revision: 8 }));
    await click('查询结果');
    expect(input('name').disabled).toBe(true);
    row.revision = 8;
    mock.mockResolvedValueOnce(Response.json({ ...result, revision: 8 }));
    await click('查询结果');
    expect(mock.mock.calls.some(([url]) => url === `/api/tenant/commands/${commandId}/result`)).toBe(true);
    expect(mock.mock.calls.filter(([, init]) => init?.body)).toHaveLength(1);
    expect(input('name')).toBeNull();
  });
  it('有编辑权限但无按钮授权，不显示编辑', async () => {
    writer();
    permission.buttons = [];
    await render();
    expect(allText()).not.toContain('Offer编辑');
  });
  it('仅查看时不显示新建和编辑入口', async () => {
    row.rowActions = { primary: ['edit', 'editSync'], menu: [] };
    await render();
    expect(allText()).not.toMatch(/新建.*Offer|Offer编辑|编辑并同步/);
  });
  it('清空已有的出生日期后保存，按 null 提交', async () => {
    writer();
    Object.assign(row, { birthDate: '1990-01-01' });
    Object.assign(permission, { editableFields: [...fields, 'birthDate'] });
    permission.viewableFields = [...permission.viewableFields, 'birthDate'];
    await render();
    await click('Offer编辑');
    expect(input('birthDate').value).toBe('1990-01-01');
    await fill('birthDate', '');
    await save('PUT', '7', { birthDate: null });
  });
  it.each(['回查确认 403', '读回详情 404', '重读时拒权', '摘要 404'])(
    '%s：拒权与出范围清屏，摘要未出仍待确认',
    async (mode) => {
      writer();
      await render();
      await click('Offer编辑');
      await fill('name', '合成修改');
      const mock = vi.mocked(fetch);
      if (mode === '重读时拒权') mock.mockResolvedValueOnce(problem(409, 'REVISION_CONFLICT'));
      else mock.mockRejectedValueOnce(new TypeError('offline'));
      await save('PUT', '7', { name: '合成修改' });
      if (mode === '重读时拒权') {
        const original = mock.getMockImplementation()!;
        mock.mockImplementation(async (url, init) =>
          String(url).includes('/permission/me/objects/') ? problem(403, 'FORBIDDEN') : original(url, init),
        );
        await click('重读最新版本');
      } else {
        if (mode === '回查确认 403')
          mock.mockResolvedValueOnce(summary(null, 0, { status: 'failed', httpStatus: 403, revision: null }));
        if (mode === '读回详情 404')
          mock.mockResolvedValueOnce(summary(row.id, 8)).mockResolvedValueOnce(problem(404, 'NOT_FOUND'));
        if (mode === '摘要 404') mock.mockResolvedValueOnce(problem(404, 'NOT_FOUND'));
        await click('查询结果');
      }
      const pending = mode === '摘要 404';
      expect(!!document.querySelector('.list-card')).toBe(pending);
      expect(allText().includes('合成接线候选人')).toBe(pending);
      if (pending) expect(input('name').disabled).toBe(true);
      else expect(allText()).toContain(ui.denied);
    },
  );
  it('并入批量审批的并发 409 先重读详情和权限，核对后才按新版本重提', async () => {
    writer();
    await render();
    await click('Offer编辑');
    await fill('name', '合成新姓名');
    const mock = vi.mocked(fetch);
    const details = { reason: 'OFFER_CONCURRENT_CONFLICT' };
    const error = { code: 'CONFLICT', message: 'Offer 正被并发处理，请刷新后重试', details };
    mock.mockResolvedValueOnce(Response.json({ error }, { status: 409 }));
    await save('PUT', '7', { name: '合成新姓名' });
    expect(input('name').disabled).toBe(true);
    row.revision = 8;
    await click('重读最新版本');
    await click('已核对差异，继续编辑');
    mock.mockClear().mockResolvedValueOnce(Response.json({ id: row.id, revision: 9 }));
    await save('PUT', '8', { name: '合成新姓名' });
    expect(input('name')).toBeNull();
  });
  it.each(['审批中', '失效'])('关闭后原单%s，挂起命令仍可只读回查', async (mode) => {
    writer();
    await render();
    await click('Offer编辑');
    await fill('name', '合成修改');
    const mock = vi.mocked(fetch);
    mock.mockRejectedValueOnce(new TypeError('offline'));
    await save('PUT', '7', { name: '合成修改' });
    Object.assign(row, { revision: 8, rowActions: { primary: ['view'], menu: [] } });
    await cancel();
    expect(allText()).not.toContain('Offer编辑');
    const copy = '40000000-0000-4000-8000-000000000650';
    if (mode === '审批中') mock.mockResolvedValueOnce(summary(row.id, 8));
    else
      mock
        .mockResolvedValueOnce(summary(copy, 1, { replacedOfferId: row.id }))
        .mockResolvedValueOnce(Response.json({ id: copy, revision: 1 }));
    await click('查询结果');
    expect(mock.mock.calls.filter(([, init]) => init?.body)).toHaveLength(1);
    expect(allText()).not.toContain('查询结果');
  });
  it('A 的迟到回执不冲掉 B 的未提交草稿', async () => {
    writer();
    const other = { ...row, id: '40000000-0000-4000-8000-000000000651', name: '合成乙候选人' };
    response = async () => Response.json(listFixture([row, other]));
    const mock = vi.mocked(fetch);
    const original = mock.getMockImplementation()!;
    mock.mockImplementation(async (url, init) =>
      String(url).endsWith(`${other.id}/editing`)
        ? Response.json({ ...other, name: '合成乙详情' })
        : original(url, init),
    );
    const edit = (index: number) =>
      act(async () =>
        [...document.querySelectorAll('button')].filter((b) => b.textContent === 'Offer编辑')[index]!.click(),
      );
    await render();
    await edit(0);
    await fill('name', '合成甲修改');
    mock.mockRejectedValueOnce(new TypeError('offline'));
    await save('PUT', '7', { name: '合成甲修改' });
    let deliver!: (response: Response) => void;
    mock.mockReturnValueOnce(new Promise<Response>((resolve) => (deliver = resolve)));
    await click('查询结果');
    await cancel();
    await edit(1);
    await fill('name', '合成乙草稿');
    row.revision = 8;
    await act(async () => deliver(summary(row.id, 8)));
    expect(input('name').value).toBe('合成乙草稿');
  });
  it('已办审批人兼有编辑权：普通详情是冻结快照，编辑改读现值后可保存', async () => {
    writer();
    const mock = vi.mocked(fetch);
    const original = mock.getMockImplementation()!;
    const frozen = { id: row.id, name: '合成冻结姓名', contentView: { mode: 'frozen' } };
    mock.mockImplementation(async (url, init) => {
      if (String(url).endsWith(`/offers/${offerRow.id}`)) return Response.json(frozen);
      if (String(url).endsWith(`/offers/${offerRow.id}/editing`)) return Response.json({ ...row, name: '合成现值' });
      return original(url, init);
    });
    await render();
    await click('Offer编辑');
    expect(input('name').value).toBe('合成现值');
    await fill('name', '合成修改');
    mock.mockResolvedValueOnce(Response.json({ id: row.id, revision: 8 }));
    await save('PUT', '7', { name: '合成修改' });
    expect(input('name')).toBeNull();
  });
  describe('P2-6 新单回查用命令摘要里的权威字段', () => {
    const copy = '40000000-0000-4000-8000-000000000650';
    async function lostReceipt() {
      writer();
      await render();
      await click('Offer编辑');
      await fill('name', '合成修改');
      vi.mocked(fetch).mockRejectedValueOnce(new TypeError('offline'));
      await save('PUT', '7', { name: '合成修改' });
    }
    it.each([false, true])('新单无法读来源字段（有权 %s）：回查成功解锁并显示重审提示', async (visible) => {
      const success = vi.spyOn(message, 'success');
      await lostReceipt();
      const detail = { id: copy, revision: 1, ...(visible && { copiedFromOfferId: row.id }) };
      vi.mocked(fetch)
        .mockResolvedValueOnce(summary(copy, 1, { replacedOfferId: row.id }))
        .mockResolvedValueOnce(Response.json(detail));
      await click('查询结果');
      expect(input('name')).toBeNull();
      expect(success).toHaveBeenCalledWith(offerForm.replaced);
    });
    it('摘要没有关联到本单的新单：不采信，保持锁定', async () => {
      await lostReceipt();
      vi.mocked(fetch)
        .mockResolvedValueOnce(summary(copy, 1))
        .mockResolvedValueOnce(Response.json({ id: copy, revision: 1, copiedFromOfferId: row.id }));
      await click('查询结果');
      expect(input('name').disabled).toBe(true);
    });
    it.each(['failed', 'skipped'] as const)('同步 %s 依据命令摘要提示', async (entrySync) => {
      const warning = vi.spyOn(message, 'warning');
      await lostReceipt();
      vi.mocked(fetch).mockResolvedValueOnce(summary(row.id, 8, { entrySync }));
      row.revision = 8;
      await click('查询结果');
      expect(input('name')).toBeNull();
      expect(warning).toHaveBeenCalledWith(offerForm[entrySync]);
    });
  });
  describe('r3a 实例令牌、重读 404 与列表回查结果', () => {
    const other = { ...offerRow, id: '40000000-0000-4000-8000-000000000651', name: '合成乙候选人' };
    let aGone = false;
    const edit = (index: number) =>
      act(async () =>
        [...document.querySelectorAll('button')].filter((b) => b.textContent === 'Offer编辑')[index]!.click(),
      );
    // extra：额外开放的可编辑字段（r8 用必审字段“转正后基本工资”）。
    async function lostThenClose(extra?: string) {
      writer();
      const viewableFields = [...permission.viewableFields, ...(extra ? [extra] : [])];
      if (extra) Object.assign(permission, { editableFields: [...fields, extra], viewableFields });
      aGone = false;
      Object.assign(other, { revision: 7, rowActions: row.rowActions });
      response = async () => Response.json(listFixture([row, other]));
      const mock = vi.mocked(fetch);
      const original = mock.getMockImplementation()!;
      mock.mockImplementation(async (url, init) => {
        if (String(url).endsWith(`${other.id}/editing`)) return Response.json({ ...other, name: '合成乙详情' });
        if (aGone && String(url).endsWith(`${row.id}/editing`)) return problem(404, 'NOT_FOUND');
        return original(url, init);
      });
      await render();
      await edit(0);
      await fill('name', '合成甲修改');
      mock.mockRejectedValueOnce(new TypeError('offline'));
      await save('PUT', '7', { name: '合成甲修改' });
      await cancel();
      return mock;
    }
    it.each(['重读最新版本', '回查原单'])('撤范围后点“%s”读到 404：清屏，不留旧列表和草稿', async (button) => {
      writer();
      const mock = vi.mocked(fetch);
      const original = mock.getMockImplementation()!;
      mock.mockImplementation(async (url, init) =>
        aGone && String(url).endsWith(`${row.id}/editing`) ? problem(404, 'NOT_FOUND') : original(url, init),
      );
      aGone = false;
      await render();
      await click('Offer编辑');
      await fill('name', '合成修改');
      if (button === '重读最新版本') mock.mockResolvedValueOnce(problem(409, 'REVISION_CONFLICT'));
      else mock.mockRejectedValueOnce(new TypeError('offline'));
      await save('PUT', '7', { name: '合成修改' });
      aGone = true;
      await click(button);
      expect(document.querySelector('.list-card')).toBeNull();
      expect(input('name')).toBeNull();
      expect(allText()).not.toContain(offerRow.name);
      expect(allText()).toContain(ui.denied);
    });
    it.each(['确认 403', '成功后详情 404', '迟到成功'])('列表发起回查，A %s 迟到不清 B 的草稿', async (mode) => {
      const mock = await lostThenClose();
      let deliver!: (response: Response) => void;
      mock.mockReturnValueOnce(new Promise<Response>((resolve) => (deliver = resolve)));
      await click('查询结果');
      await edit(1);
      await fill('name', '合成乙草稿');
      row.revision = 8;
      aGone = mode === '成功后详情 404';
      const late = mode === '确认 403' ? summary(null, 0, { status: 'failed', httpStatus: 403, revision: null }) : null;
      await act(async () => deliver(late ?? summary(row.id, 8)));
      expect(input('name').value).toBe('合成乙草稿');
      expect(document.querySelector('.list-card')).not.toBeNull();
      expect(allText()).not.toContain(ui.denied);
      expect(allText()).not.toContain('查询结果');
    });
    it.each(['failed 409', 'not_executed', '成功'])('列表回查结果 %s 在页面上可区分', async (mode) => {
      const success = vi.spyOn(message, 'success');
      const mock = await lostThenClose();
      const rollback = { businessType: null, revision: null, httpStatus: 503, completedAt: '2026-12-13T00:00:00Z' };
      if (mode === 'failed 409')
        mock.mockResolvedValueOnce(summary(null, 0, { status: 'failed', httpStatus: 409, revision: null }));
      if (mode === 'not_executed')
        mock.mockResolvedValueOnce(summary(null, 0, { status: 'not_executed', commandType: null, ...rollback }));
      if (mode === '成功') row.revision = 8;
      if (mode === '成功') mock.mockResolvedValueOnce(summary(row.id, 8));
      await click('查询结果');
      expect(mock.mock.calls.filter(([, init]) => init?.body)).toHaveLength(1);
      expect(allText().includes(forms.resultFailed)).toBe(mode === 'failed 409');
      expect(allText().includes(forms.resultNotExecuted)).toBe(mode === 'not_executed');
      expect(success.mock.calls.some(([text]) => text === offerForm.saved)).toBe(mode === '成功');
      expect(allText()).toContain(offerRow.name);
    });
    // r4 P2-7：迟到拒权只隔离 A 已失权的内容；B 的草稿不动，同单重开时同步清屏。
    it.each(['打开 B', '重开 A'])('列表回查成功后 A 详情迟到 404（%s）：隔离 A 的失权内容', async (mode) => {
      const mock = await lostThenClose();
      let deliver!: (response: Response) => void;
      mock.mockReturnValueOnce(new Promise<Response>((resolve) => (deliver = resolve)));
      await click('查询结果');
      await edit(mode === '打开 B' ? 1 : 0);
      if (mode === '打开 B') await fill('name', '合成乙草稿');
      row.revision = 8;
      aGone = true;
      await act(async () => deliver(summary(row.id, 8)));
      expect(mock.mock.calls.filter(([, init]) => init?.body)).toHaveLength(1);
      expect(allText()).not.toMatch(new RegExp(`${offerRow.name}|合成详情候选人|合成甲修改|查询结果`));
      if (mode === '打开 B') {
        expect(input('name').value).toBe('合成乙草稿');
        expect(allText()).toContain(other.name);
        expect(allText()).not.toContain(ui.denied);
      } else {
        expect(input('name')).toBeNull();
        expect(allText()).toContain(ui.denied);
      }
    });
    // r4 P2：回查期间重开再关闭原单，迟到的确认结果由 useOfferEditor 按原命令保存，列表照常显示。
    it.each(['failed 409', 'not_executed', '成功'])('列表回查中重开再关闭 A，迟到结果 %s 仍可区分', async (mode) => {
      const success = vi.spyOn(message, 'success');
      const mock = await lostThenClose();
      let deliver!: (response: Response) => void;
      mock.mockReturnValueOnce(new Promise<Response>((resolve) => (deliver = resolve)));
      await click('查询结果');
      await edit(0);
      expect(input('name').disabled).toBe(true);
      await cancel();
      const rollback = { businessType: null, revision: null, httpStatus: 503, completedAt: '2026-12-13T00:00:00Z' };
      row.revision = 8;
      const late = {
        'failed 409': () => summary(null, 0, { status: 'failed', httpStatus: 409, revision: null }),
        not_executed: () => summary(null, 0, { status: 'not_executed', commandType: null, ...rollback }),
        成功: () => summary(row.id, 8),
      }[mode]!;
      await act(async () => deliver(late()));
      expect(mock.mock.calls.filter(([, init]) => init?.body)).toHaveLength(1);
      expect(allText().includes(forms.resultFailed)).toBe(mode === 'failed 409');
      expect(allText().includes(forms.resultNotExecuted)).toBe(mode === 'not_executed');
      expect(success.mock.calls.some(([text]) => text === offerForm.saved)).toBe(mode === '成功');
    });
    // r5～r8 共用：列表回查挂起时重开 A，原查询迟到失败，表单解锁后手动再保存（第二次断网 / 409 / 403 / 成功）；
    // change 为第二次修改的字段与值（r8 改必审字段）。
    const resaveAfterLateFailure = async (
      late: 'failed' | 'not_executed',
      next: 'offline' | 409 | 403 | 'ok',
      change = ['name', '合成甲再改'],
    ) => {
      const success = vi.spyOn(message, 'success');
      const mock = await lostThenClose(change[0] === 'name' ? undefined : change[0]);
      let deliver!: (response: Response) => void;
      mock.mockReturnValueOnce(new Promise<Response>((resolve) => (deliver = resolve)));
      await click('查询结果');
      await edit(0);
      const rollback = { businessType: null, revision: null, httpStatus: 503, completedAt: '2026-12-13T00:00:00Z' };
      const failed = { status: 'failed', httpStatus: 409, revision: null };
      const notRun = { status: 'not_executed', commandType: null, ...rollback };
      await act(async () => deliver(summary(null, 0, late === 'not_executed' ? notRun : failed)));
      expect(input('name').disabled).toBe(false);
      await fill(change[0]!, change[1]!);
      if (next === 'offline') mock.mockRejectedValueOnce(new TypeError('offline'));
      if (next === 409) mock.mockResolvedValueOnce(problem(409, 'REVISION_CONFLICT'));
      if (next === 403) mock.mockResolvedValueOnce(problem(403, 'FORBIDDEN'));
      await act(async () => document.querySelector<HTMLButtonElement>('.form-overlay button.ant-btn-primary')!.click());
      const writes = mock.mock.calls.filter(([, init]) => init?.body);
      expect(writes).toHaveLength(2);
      const [first, second] = writes.map(([, init]) => new Headers(init?.headers).get('idempotency-key'));
      expect(second).toBeTruthy();
      expect(second).not.toBe(first);
      return { mock, success, second: second! };
    };
    // 第二条命令按命令 ID 回查成功：只查第二条、不再写、提示已保存，且没有旧命令的失败 / 未执行文案。
    type Resaved = Awaited<ReturnType<typeof resaveAfterLateFailure>>;
    const verdict = (second: string, extra = {}) =>
      Response.json({ commandId: second, status: 'succeeded', commandType: 'PUT /api/tenant/offers/:id', ...extra });
    // 只有第二条命令的结果、写入仍是两次，旧命令的失败 / 未执行文案不再出现。
    const noStale = (mock: Resaved['mock']) => {
      expect(mock.mock.calls.filter(([, init]) => init?.body)).toHaveLength(2);
      expect(allText()).not.toContain(forms.resultFailed);
      expect(allText()).not.toContain(forms.resultNotExecuted);
    };
    const confirmSecond = async ({ mock, success, second }: Resaved) => {
      row.revision = 8;
      mock.mockResolvedValueOnce(verdict(second, { businessId: row.id, revision: 8 }));
      await click('查询结果');
      expect(mock.mock.calls.some(([url]) => url === `/api/tenant/commands/${second}/result`)).toBe(true);
      expect(success.mock.calls.some(([text]) => text === offerForm.saved)).toBe(true);
      noStale(mock);
    };
    // r5 P2：重开后原查询迟到失败、在同一抽屉手动再保存；列表只认新命令，旧结果不遮蔽新命令的状态。
    it.each(['failed 409 后断网', 'not_executed 后断网', '保存成功'])(
      '重开 A、原查询失败后再次保存（%s）：按新命令显示',
      async (mode) => {
        const late = mode.startsWith('not_executed') ? 'not_executed' : 'failed';
        const { mock, success, second } = await resaveAfterLateFailure(late, mode === '保存成功' ? 'ok' : 'offline');
        if (mode !== '保存成功') await cancel();
        expect(allText()).not.toContain(forms.resultFailed);
        expect(allText()).not.toContain(forms.resultNotExecuted);
        if (mode === '保存成功') {
          expect(input('name')).toBeNull();
          expect(success.mock.calls.some(([text]) => text === offerForm.saved)).toBe(true);
          expect(allText()).not.toContain('查询结果');
          return;
        }
        await confirmSecond({ mock, success, second });
      },
    );
    // r6 P2：第二次断网后不关抽屉，直接在抽屉里回查第二条命令成功；关闭后列表不得留第一条命令的失败结果。
    it.each(['failed', 'not_executed'] as const)(
      '重开 A、原查询 %s 后再次保存断网，抽屉内回查成功：无旧失败提示',
      async (late) => {
        const resaved = await resaveAfterLateFailure(late, 'offline');
        expect(input('name').disabled).toBe(true);
        await confirmSecond(resaved);
        expect(input('name')).toBeNull();
        expect(allText()).not.toContain('查询结果');
      },
    );
    // r7 P2：第二条命令之后进入无权页，点“刷新页面”回到列表，同单第一条命令的结果不得再现。
    const lateCases = ['failed', 'not_executed'] as const;
    // 只剩详情里没有的出生日期可编辑：对象编辑权还在，表单内无可编辑字段，进入抽屉内的局部无权页。
    const onlyBirthDate = () =>
      Object.assign(permission, { editableFields: ['birthDate'], viewableFields: [...fields, 'birthDate'] });
    it.each(lateCases)('原查询 %s，第二次断网后回查原单失去字段编辑权：局部无权页刷新后列表查询成功', async (late) => {
      const resaved = await resaveAfterLateFailure(late, 'offline');
      onlyBirthDate();
      await click(forms.original);
      expect(input('name')).toBeNull();
      await click(ui.refreshPage);
      await confirmSecond(resaved);
    });
    it.each(lateCases)('原查询 %s，第二次 409 重读时失去字段编辑权：局部无权页刷新后无旧结果', async (late) => {
      const { mock } = await resaveAfterLateFailure(late, 409);
      onlyBirthDate();
      await click('重读最新版本');
      expect(input('name')).toBeNull();
      await click(ui.refreshPage);
      expect(allText()).toContain(offerRow.name);
      noStale(mock);
    });
    it.each(lateCases)('原查询 %s，第二次保存直接 403：整页无权刷新后无旧结果', async (late) => {
      const { mock } = await resaveAfterLateFailure(late, 403);
      expect(allText()).toContain(ui.denied);
      await click(ui.refreshPage);
      expect(allText()).toContain(offerRow.name);
      noStale(mock);
    });
    it.each(lateCases)('原查询 %s，第二次断网、抽屉回查确认 403：整页无权刷新后无旧结果', async (late) => {
      const { mock, second } = await resaveAfterLateFailure(late, 'offline');
      mock.mockResolvedValueOnce(verdict(second, { status: 'failed', httpStatus: 403, revision: null }));
      await click('查询结果');
      expect(allText()).toContain(ui.denied);
      await click(ui.refreshPage);
      expect(allText()).toContain(offerRow.name);
      noStale(mock);
    });
    // r8（DEC-1308）：整页拒权刷新只清旧结果，列表仍按第二条命令给查询入口；重开 A 也只读回查，不重发。
    it.each(lateCases)('原查询 %s，第二次回查成功但详情读回 404：恢复权限刷新后重开再查成功', async (late) => {
      const resaved = await resaveAfterLateFailure(late, 'offline');
      row.revision = 8;
      aGone = true;
      resaved.mock.mockResolvedValueOnce(verdict(resaved.second, { businessId: row.id, revision: 8 }));
      await click('查询结果');
      expect(allText()).toContain(ui.denied);
      aGone = false;
      await click(ui.refreshPage);
      expect(allText()).toContain(offerRow.name);
      expect(allText()).toContain('查询结果');
      noStale(resaved.mock);
      await edit(0);
      expect(input('name').disabled).toBe(true);
      await confirmSecond(resaved);
      expect(input('name')).toBeNull();
    });
    // r8 P2-1：审批通过的 A 第二次改必审字段，服务端重新发起审批，A 进入审批中、行上无编辑入口。
    const reapproving = () =>
      Object.assign(row, { revision: 8, approvalStatus: 'approving', rowActions: { primary: [], menu: [] } });
    // 恢复权限刷新后不靠编辑按钮：列表按第二条命令查询并确认，旧命令结果不再出现，写入仍两次。
    const restoreAndConfirm = async (resaved: Resaved) => {
      expect(allText()).toContain(ui.denied);
      aGone = false;
      await click(ui.refreshPage);
      // A 仍在列表上但审批中无编辑操作（reapproving 置空行操作；审批状态列在本组权限下不显示）。
      const rowOfA = document.querySelector(`tr[data-row-key="${offerRow.id}"]`)?.textContent;
      expect(rowOfA).toContain(offerRow.name);
      expect(rowOfA).not.toContain('Offer编辑');
      noStale(resaved.mock);
      await confirmSecond(resaved);
      expect(allText()).not.toContain('查询结果');
    };
    const resaveMustApprove = async (late: (typeof lateCases)[number]) => {
      Object.assign(row, { approvalStatus: 'approved', salaryAfterRegular: 10000 });
      const resaved = await resaveAfterLateFailure(late, 'offline', ['salaryAfterRegular', '12000']);
      const writes = resaved.mock.mock.calls.filter(([, init]) => init?.body);
      expect(JSON.parse(String(writes[1]![1]!.body))).toMatchObject({ salaryAfterRegular: 12000 });
      return resaved;
    };
    it.each(lateCases)('原查询 %s，改必审字段后抽屉回查读回 404：刷新后审批中的 A 仍可在列表查询', async (late) => {
      const resaved = await resaveMustApprove(late);
      reapproving();
      aGone = true;
      resaved.mock.mockResolvedValueOnce(verdict(resaved.second, { businessId: row.id, revision: 8 }));
      await click('查询结果');
      await restoreAndConfirm(resaved);
    });
    it.each(lateCases)('原查询 %s，再次保存断网后关闭，列表回查读回 404：刷新后审批中的 A 仍可查询', async (late) => {
      const resaved = await resaveMustApprove(late);
      await cancel();
      reapproving();
      aGone = true;
      resaved.mock.mockResolvedValueOnce(verdict(resaved.second, { businessId: row.id, revision: 8 }));
      await click('查询结果');
      await restoreAndConfirm(resaved);
    });
    // r9 P2-1：重读权限后失去全部字段编辑权（对象编辑开关仍在），不经拒权回调直接整页无权；
    // 刷新后与第二条命令确认后都不得出现第一条命令的旧结果，写入始终两次。
    const noFields = () => Object.assign(permission, { editableFields: [] });
    const wholePageDenied = () => {
      expect(document.querySelector('.list-card')).toBeNull();
      expect(allText()).toContain(ui.denied);
    };
    it.each(lateCases)('原查询 %s，第二次断网后回查原单失去全部字段编辑权：整页无权刷新后查询成功', async (late) => {
      const resaved = await resaveAfterLateFailure(late, 'offline');
      noFields();
      await click(forms.original);
      wholePageDenied();
      await click(ui.refreshPage);
      expect(allText()).toContain(offerRow.name);
      noStale(resaved.mock);
      await confirmSecond(resaved);
    });
    it.each(lateCases)('原查询 %s，第二次 409 重读时失去全部字段编辑权：整页无权刷新后无旧结果', async (late) => {
      const { mock } = await resaveAfterLateFailure(late, 409);
      noFields();
      await click('重读最新版本');
      wholePageDenied();
      await click(ui.refreshPage);
      expect(allText()).toContain(offerRow.name);
      noStale(mock);
    });
  });
});
