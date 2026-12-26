/// <reference lib="dom" />
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { useTestDb } from '@italent/testkit';
import { Window } from 'happy-dom';
import { afterAll, expect, it, vi } from 'vitest';
import { detailPath, itemValues, orgReceipt, type OrgItem } from '../../apps/web/src/org-adjustment/model.js';
import { FORM_ID, TRANSFER_TYPE, transferWorld } from './AC-OA-11cb-support.js';

// 同 F110-14，只补渲染需要的 DOM，PGlite 和真实 API 保留 Node 的 URL、Request 和 Response。
const browser = new Window({ url: 'http://localhost' });
for (const key of Object.getOwnPropertyNames(browser)) {
  if (key in globalThis) continue;
  const value = Reflect.get(browser, key);
  vi.stubGlobal(key, typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(browser) : value);
}
vi.stubGlobal('window', browser);
vi.stubGlobal('document', browser.document);
vi.stubGlobal('Event', browser.Event);
vi.stubGlobal('localStorage', browser.localStorage);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
afterAll(() => {
  vi.unstubAllGlobals();
  return browser.happyDOM.close();
});

// 命令模块依赖 React，沿用 F566 在运行时加载，根验收工程无需编译 TSX。
const requireWeb = createRequire(resolve('apps/web/package.json'));
const { createElement: h, act } = requireWeb('react');
const { createRoot } = requireWeb('react-dom/client');
const { SessionProvider } = await import(resolve('apps/web/src/foundation/Session.tsx'));
const { EditorActions } = await import(resolve('apps/web/src/org-adjustment/EditorActions.tsx'));
const { route } = await import(resolve('apps/web/src/org-adjustment/org-create.ts'));
const db = useTestDb();

vi.mock('../../apps/web/src/foundation/Permissions.js', () => ({
  usePermissions: (object: string) => ({
    snapshot: { objects: { [object]: { dataOperations: { update: true } } } },
    can: () => true,
    field: () => ({ visible: true, editable: true }),
  }),
}));

it('AC-FE-R2e2-4c-1a 真实手工行读回、前端 DELETE 路径与回执，重读行消失', async () => {
  const w = await transferWorld(db().db, 'fe4c1a');
  const { id } = await w.created(w.headBody({ adjustmentRange: [w.a, w.b] }));
  const employeeId = await w.staff(w.a);
  const saved = await w.transfer(id, w.transferBody(employeeId, { orgId: w.b }, { reasonCode: 'lateral' }));
  const itemId = saved.items[0]!.id;
  const base = detailPath(id);
  const read = async () => {
    const res = await w.call('GET', base + '/items/transfer');
    expect(res.status, await res.clone().text()).toBe(200);
    const data = (await res.json()) as { items: OrgItem[] };
    expect(data).toMatchObject({ adjustmentId: id, section: 'transfer', hiddenRowCount: 0 });
    return data.items.map((row) => itemValues(row, 'transfer'));
  };
  const items = await read();
  expect(items).toMatchObject([
    {
      id: itemId,
      employeeId,
      departmentId: w.b,
      generatedByItemId: null,
      transferTypeCode: TRANSFER_TYPE,
      formId: FORM_ID,
      reasonCode: 'lateral',
    },
  ]);
  const { method, suffix } = route('delete', 'transfer', itemId);
  expect([method, suffix]).toEqual(['DELETE', '/transfer-items/' + itemId]);
  const row = await (await w.call('GET', base)).json();
  const remove = async () => {
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const session = { tenantId: w.tenant.id, identityKey: w.hr.id };
    const preview = { editRead: { current: 0 }, refresh: vi.fn(), loading: false };
    const props = { row, preview, roots: [], refresh: vi.fn(), section: 'transfer', item: items[0], canRemove: true };
    let sent: Promise<Response> | undefined;
    // 同 AC-FE-0-backend，只补测试身份，原始 If-Match、幂等键和 JSON 均来自生产客户端。
    const send = vi.fn((url: string, init: RequestInit) => {
      if (init.method === 'GET') return Promise.resolve(Response.json({ name: '合成员工' }));
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((value, name) => {
        headers[name] = value;
      });
      sent = w.api.request(init.method!, url, {
        user: w.hr.id,
        headers,
        body: JSON.parse(String(init.body)),
        idempotencyKey: headers['idempotency-key'] ?? null,
      });
      return sent.then((response) => response.clone());
    });
    vi.stubGlobal('fetch', send);
    try {
      await act(async () => root.render(h(SessionProvider, { session }, h(EditorActions, props))));
      await act(async () => host.querySelector('button')!.click());
      await act(async () => document.querySelector<HTMLButtonElement>('.ant-modal .ant-btn-primary')!.click());
      const writes = send.mock.calls.filter(([, init]) => init.method !== 'GET');
      expect(writes).toHaveLength(1);
      const [url, init] = writes[0]!;
      expect([url, init.method, init.body]).toEqual([base + suffix, method, '{}']);
      expect(new Headers(init.headers).get('if-match')).toBe(String(saved.revision));
      expect(sent).toBeDefined();
      await act(async () => {
        await sent;
      });
      return await sent!;
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  };
  w.access.deniedFields.add('transferItems.reasonCode');
  expect((await remove()).status).toBe(403);
  expect(await read()).toHaveLength(1);
  w.access.deniedFields.clear();
  const res = await remove();
  expect(res.status, await res.clone().text()).toBe(200);
  expect(res.headers.get('etag')).toBe('"' + (saved.revision + 1) + '"');
  expect(orgReceipt(await res.json(), id, saved.revision, itemId, 'delete')).toEqual({ id });
  expect(await read()).toEqual([]);
});
