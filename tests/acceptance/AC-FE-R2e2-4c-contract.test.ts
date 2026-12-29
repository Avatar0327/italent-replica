/// <reference lib="dom" />
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { Window } from 'happy-dom';
import { afterAll, expect, it, vi } from 'vitest';
import {
  detailPath,
  itemValues,
  orgReceipt,
  transferBody,
  type OrgItem,
} from '../../apps/web/src/org-adjustment/model.js';
import { FORM_ID, TRANSFER_TYPE, transferWorld } from './AC-OA-11cb-support.js';

import { deactivationWorld } from './AC-OA-33-support.js';
import { newOrg, rename } from './AC-OA-items-support.js';
import { flatten, reader } from './AC-OA-read-support.js';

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

it('A7 前端新增体经真实调动接口提交、读回与删除，拒绝重复员工及变更组织引用', async () => {
  const w = await deactivationWorld(db().db, 'fe4c');
  const { id } = w.view;
  const read = reader(w);
  const position = await w.position(w.b, '合成职位');
  const added = (await w.item(id, newOrg(w.a))).items[0]!;
  const changed = (await w.item(id, rename(w.a))).items[0]!;
  const nodes = flatten((await read.preview(id)).roots);
  const catalog = { types: [{ code: TRANSFER_TYPE, name: '跨部门', formId: FORM_ID }], reasons: [] };
  let revision = await w.revisionOf(id);
  async function send(expectedMethod: string, body: object, status: number, itemId?: string) {
    const { method, suffix } = route(itemId ? 'delete' : 'transfer', 'transfer', itemId);
    expect(method).toBe(expectedMethod);
    const res = await w.call(method, detailPath(id) + suffix, { body, ifMatch: revision });
    expect(res.status, await res.clone().text()).toBe(status);
    const data = (await res.json()) as { items: OrgItem[]; error?: { details?: { reason?: string } } };
    if (res.ok) {
      expect(orgReceipt(data, id, revision, itemId, itemId ? 'delete' : 'transfer')).toEqual({ id });
      expect(res.headers.get('etag')).toBe('"' + ++revision + '"');
    }
    return data;
  }
  const add = async (departmentId: string, extra = {}) => {
    const employeeId = await w.staff(w.a);
    const body = transferBody({ employeeId, departmentId, transferTypeCode: TRANSFER_TYPE, ...extra }, nodes, catalog);
    const saved = await send('POST', body, 201);
    return { employeeId, body, itemId: saved.items[0]!.id };
  };
  const first = await add(w.b);
  expect((await send('POST', first.body, 409)).error?.details?.reason).toBe('ORG_ADJUSTMENT_ITEM_DUPLICATE');
  const second = await add(added.id);
  const third = await add(w.b, { positionId: position.id, postId: w.post.id });
  const fourth = await add(w.b, { dottedManagerId: 'clear' });
  expect(fourth.body).toHaveProperty('dottedManagerId', null);
  const invalid = { ...first.body, employeeId: await w.staff(w.a), department: { itemId: changed.id } };
  await send('POST', invalid, 400);
  const result = await read.itemsRes(id, 'transfer');
  expect(result.status).toBe(200);
  const rows = (await result.json()) as { items: OrgItem[] };
  const values = rows.items.map((row) => itemValues(row, 'transfer'));
  expect(values).toMatchObject([
    { employeeId: first.employeeId, departmentId: w.b, transferTypeCode: TRANSFER_TYPE, formId: FORM_ID },
    { employeeId: second.employeeId, departmentItemId: added.id },
    { employeeId: third.employeeId, positionId: position.id },
    { employeeId: fourth.employeeId, dottedManagerId: null },
  ]);
  await send('DELETE', {}, 200, first.itemId);
  expect((await w.transferRows(id)).map((row) => row.employee_id)).not.toContain(first.employeeId);
});

it.each([true, false])('S4 停用生成行分批转移=%s，换部门由服务端重算职位或拒绝且原行不变', async (batchTransfer) => {
  const w = await deactivationWorld(db().db, batchTransfer ? 'fe4c2bon' : 'fe4c2boff');
  const { id } = w.view;
  const source = await w.position(w.src, '合成转移职位');
  const target = await w.position(w.b, '合成转移职位');
  const employeeId = await w.hireIn(w.src, source.id);
  const stop = await w.addStop({ batchTransfer });
  expect(stop.status, await stop.clone().text()).toBe(201);
  const read = reader(w);
  async function readBack() {
    const res = await read.itemsRes(id, 'transfer');
    expect(res.status, await res.clone().text()).toBe(200);
    const { items } = (await res.json()) as { items: OrgItem[] };
    expect(items).toHaveLength(1);
    return items[0]!;
  }
  const first = await readBack();
  expect(first).toMatchObject({
    employeeId,
    generatedReason: 'deactivation_transfer',
    departmentId: w.b,
    positionId: target.id,
  });
  const nodes = flatten((await read.preview(id)).roots);
  const base = itemValues(first, 'transfer');
  const body = transferBody({ departmentId: w.a }, nodes, { types: [], reasons: [] }, base);
  const { method, suffix } = route('edit', 'transfer', first.id);
  expect([method, suffix]).toEqual(['PATCH', '/transfer-items/' + first.id]);
  const ifMatch = await w.revisionOf(id);
  const res = await w.call(method, detailPath(id) + suffix, { body, ifMatch });
  expect.soft(body).toEqual({ department: { orgId: w.a } });
  if (!batchTransfer) {
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: { code: 'CONFLICT', details: { reason: 'ORG_ADJUSTMENT_ITEM_GENERATED' } },
    });
    expect(await readBack()).toEqual(first);
    expect(await w.revisionOf(id)).toBe(ifMatch);
    return;
  }
  expect(res.status, await res.clone().text()).toBe(200);
  expect(orgReceipt(await res.json(), id, ifMatch, first.id, 'edit')).toEqual({ id });
  const after = await readBack();
  expect(after).toMatchObject({
    id: first.id,
    departmentId: w.a,
    positionId: null,
    positionItemId: expect.any(String),
  });
  expect(await w.positionRows()).toContainEqual(
    expect.objectContaining({
      id: after.positionItemId,
      adjust_type: 4,
      org_id: w.a,
      source_position_id: source.id,
    }),
  );
  expect(await w.revisionOf(id)).toBe(ifMatch + 1);
});

it('S4 手工行单行刷新从真实按钮发空体，读回任职最新基线和原单版本', async () => {
  const w = await deactivationWorld(db().db, 'fe4c2brebase');
  const { id } = w.view;
  const employeeId = await w.staff(w.a);
  const saved = await w.transfer(id, w.transferBody(employeeId, { orgId: w.b }));
  const itemId = saved.items[0]!.id;
  const read = reader(w);
  const row = await read.detail(id);
  const readBack = async () => {
    const res = await read.itemsRes(id, 'transfer');
    expect(res.status, await res.clone().text()).toBe(200);
    const { items } = (await res.json()) as { items: (OrgItem & { baseEmployeeRevision: number })[] };
    expect(items).toMatchObject([{ id: itemId, generatedByItemId: null, baseRecordId: expect.any(String) }]);
    return items[0]!;
  };
  const item = await readBack();
  await w.inTenant((tx) =>
    tx.execute(sql`UPDATE employment_employees SET revision=revision+1
    WHERE tenant_id=${w.tenant.id} AND id=${employeeId}`),
  );
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const session = { tenantId: w.tenant.id, identityKey: w.hr.id };
  const preview = { editRead: { current: 0 }, refresh: vi.fn(), loading: false };
  const props = { row, preview, roots: [], refresh: vi.fn(), section: 'transfer', item, canRemove: true };
  const writes: unknown[][] = [];
  let sent: Promise<Response> | undefined;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json({ name: '合成员工' });
    const headers = new Headers(init.headers);
    const body = JSON.parse(String(init.body));
    const ifMatch = Number(headers.get('if-match'));
    writes.push([url, init.method, body, ifMatch]);
    sent = w.call(init.method!, url, { body, ifMatch, idempotencyKey: headers.get('idempotency-key') });
    return (await sent).clone();
  });
  try {
    await act(async () => root.render(h(SessionProvider, { session }, h(EditorActions, props))));
    const button = Array.from(host.querySelectorAll('button')).find((el) => el.textContent === '单行刷新基线');
    expect(button?.disabled).toBe(false);
    await act(async () => {
      button!.click();
      await sent;
    });
    expect(writes).toEqual([[detailPath(id) + '/items/transfer/' + itemId + '/rebase', 'POST', {}, saved.revision]]);
    const res = await sent!;
    expect(res.status, await res.clone().text()).toBe(200);
    expect(orgReceipt(await res.json(), id, saved.revision, itemId, 'rebase')).toEqual({ id });
    expect(await readBack()).toEqual({ ...item, baseEmployeeRevision: item.baseEmployeeRevision + 1 });
    expect(await w.revisionOf(id)).toBe(saved.revision + 1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
