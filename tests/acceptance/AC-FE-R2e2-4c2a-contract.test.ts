/// <reference lib="dom" />
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, expect, it, vi } from 'vitest';
import { createApiClient } from '../../apps/web/src/foundation/client.js';
import { createFormStore } from '../../apps/web/src/foundation/forms/store.js';
import { projectFields, type Values } from '../../apps/web/src/foundation/forms/values.js';
import {
  detailPath,
  itemValues,
  orgReceipt,
  transferBody,
  type OrgItem,
  type PreviewNode,
} from '../../apps/web/src/org-adjustment/model.js';
import type { TransferCatalog } from '../../apps/web/src/transfer/types.js';
import { deactivationWorld } from './AC-OA-33-support.js';
import { flatten, reader } from './AC-OA-read-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const db = useTestDb();
const requireWeb = createRequire(resolve('apps/web/package.json'));
const { createElement } = requireWeb('react');
const { renderToStaticMarkup } = requireWeb('react-dom/server');
const { CommandStatus } = await import(resolve('apps/web/src/foundation/forms/CommandStatus.tsx'));
const { route } = await import(resolve('apps/web/src/org-adjustment/org-create.ts'));
const { catalogPath } = await import(resolve('apps/web/src/org-adjustment/TransferFields.tsx'));
afterEach(() => vi.unstubAllGlobals());

async function setup(label: string) {
  const w = await deactivationWorld(db().db, label);
  const { id, effectiveDate } = w.view;
  const employee = await w.staff(w.a);
  const position = await w.position(w.b, '合成原部门职位');
  const saved = await w.transfer(id, w.transferBody(employee, { orgId: w.b }, { positionId: position.id }));
  const itemId = saved.items[0]!.id;
  const nodes = flatten((await reader(w).preview(id)).roots);
  expect(nodes.some((node) => node.orgId === w.src)).toBe(true);
  const catalogResponse = await w.call('GET', catalogPath + effectiveDate);
  expect(catalogResponse.status, await catalogResponse.clone().text()).toBe(200);
  const catalog = (await catalogResponse.json()) as TransferCatalog;
  const read = async () => {
    const res = await reader(w).itemsRes(id, 'transfer');
    expect(res.status, await res.clone().text()).toBe(200);
    const { items } = (await res.json()) as { items: OrgItem[] };
    expect(items).toMatchObject([{ id: itemId, employeeId: employee, generatedByItemId: null }]);
    return itemValues(items[0]!, 'transfer');
  };
  const { method, suffix } = route('edit', 'transfer', itemId);
  expect([method, suffix]).toEqual(['PATCH', '/transfer-items/' + itemId]);
  const url = detailPath(id) + suffix;
  const api = createApiClient(() => ({ tenantId: w.tenant.id, identityKey: w.hr.id }));
  const writes: { body: Values; status: number; revision: number; message?: string }[] = [];
  // 只补测试身份，真实客户端构造版本、幂等键、路径和 JSON，原样交给 Hono。
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const body = JSON.parse(String(init.body));
    const response = await w.api.request(init.method!, path, {
      user: w.hr.id,
      headers,
      body,
      idempotencyKey: headers['idempotency-key'] ?? null,
    });
    const data = (await response.clone().json()) as { error?: { message?: string } };
    writes.push({ body, status: response.status, revision: Number(headers['if-match']), message: data.error?.message });
    return response;
  });
  const store = createFormStore();
  const send = async (baseline: Values, changes: Values, revision: number, build: (changed: Values) => Values) =>
    store.submit(id, {
      businessId: id,
      baseline,
      values: { ...baseline, ...changes },
      editableFields: Object.keys(changes),
      revision,
      patchOnly: true,
      send: async (sent) => {
        const command = { ...sent, body: build(sent.body) };
        const result = await api.request(url, { method, command });
        return orgReceipt(result, id, sent.revision, itemId, 'edit');
      },
    });
  return { w, id, itemId, position, read, nodes, catalog, send, store, writes, revision: saved.revision };
}

it('E9 真实 PATCH 逐次改经理、换部门清职位、换类型带表单、清虚线经理，409 核对后再提交', async () => {
  const ctx = await setup('fe4c2a9');
  const { w, id, itemId, read, nodes, catalog, send, store, writes } = ctx;
  const manager = await w.staff(w.a);
  const second = await w.staff(w.b);
  let version = ctx.revision;
  let base = await read();
  const patchBody: (changes: Values, nodes: PreviewNode[], catalog: TransferCatalog, base: Values) => Values =
    transferBody;
  const submit = (changes: Values) => send(base, changes, version, (delta) => patchBody(delta, nodes, catalog, base));
  async function patch(changes: Values, body: Values, expected: Values) {
    const state = await submit(changes);
    expect(state.status, String(state.error)).toBe('done');
    expect(writes.at(-1)).toMatchObject({ revision: version, status: 200 });
    expect(writes.at(-1)?.body).toEqual(body);
    expect(await w.revisionOf(id)).toBe(++version);
    base = await read();
    expect(base).toMatchObject(expected);
  }
  const direct = { directManagerId: manager };
  await patch(direct, direct, { ...direct, positionId: ctx.position.id });
  const department = { departmentId: w.src, positionId: null };
  await patch(department, { department: { orgId: w.src }, positionId: null }, department);
  const type = catalog.types.find((entry) => entry.code === 'job_post')!;
  const change = { transferTypeCode: type.code, formId: type.formId };
  await patch({ transferTypeCode: type.code }, change, change);
  await patch({ dottedManagerId: 'clear' }, { dottedManagerId: null }, { dottedManagerId: null });
  const [stored] = await w.inTenant(async (tx) =>
    resultRows<{ specified: boolean }>(
      await tx.execute(sql`SELECT dotted_manager_specified AS specified FROM org_adjustment_transfer_items
        WHERE adjustment_id = ${id} AND id = ${itemId}`),
    ),
  );
  expect(stored?.specified).toBe(true);
  const other = await w.patchTransfer(id, itemId, { reasonCode: 'lateral' }, version);
  expect(other.status, await other.clone().text()).toBe(200);
  const mine = { directManagerId: second };
  expect((await submit(mine)).status).toBe('conflict');
  expect(writes.at(-1)?.status).toBe(409);
  await store.reread(id, async () => ({ id, revision: await w.revisionOf(id), values: await read() }));
  expect(store.get(id)?.values).toMatchObject({ ...mine, reasonCode: 'lateral' });
  expect(store.get(id)?.status).toBe('conflict');
  expect(writes).toHaveLength(5);
  store.confirm(id);
  version = store.get(id)!.revision;
  base = store.get(id)!.baseline;
  await patch(mine, mine, { ...mine, reasonCode: 'lateral' });
});

it('E10 DEC-1572 原职位被裁剪时只换部门，真实接口应拒绝，单据和明细不变，前端显示原文', async () => {
  const { w, id, read, nodes, catalog, send, writes, revision, position } = await setup('fe4c2a10');
  expect(await read()).toMatchObject({ departmentId: w.b, positionId: position.id });
  w.access.hiddenFields.add('transferItems.positionId');
  w.access.deniedFields.add('transferItems.positionId');
  const base = await read();
  expect(base).not.toHaveProperty('positionId');
  expect(base).not.toHaveProperty('positionItemId');
  const before = await w.stored(id);
  const rows = await w.transfers();
  expect(rows).toMatchObject([{ department_id: w.b, position_id: position.id }]);
  // 用现有调动构造器解析部门引用，再由内核投影唯一可写的变更。编辑入口尚未实现时也能验证服务端。
  const state = await send(base, { departmentId: w.src }, revision, (delta) => {
    const values = { ...delta, transferTypeCode: base.transferTypeCode };
    return projectFields(transferBody(values, nodes, catalog), ['department']);
  });
  const after = await w.stored(id);
  const saved = await w.transfers();
  expect(writes).toHaveLength(1);
  const result = writes[0]!;
  expect(result.body).toEqual({ department: { orgId: w.src } });
  expect(result.revision).toBe(revision);
  const evidence = {
    status: result.status,
    revision: [before?.revision, after?.revision],
    changedDepartment: saved[0]?.department_id === w.src,
    keptOldPosition: saved[0]?.position_id === position.id,
    message: result.message,
  };
  expect(result.status, JSON.stringify(evidence)).toBe(400);
  expect(after).toEqual(before);
  expect(saved).toEqual(rows);
  expect(await read()).toEqual(base);
  expect(result.message).toMatch(/职位.*部门/);
  expect(state.status).toBe('rejected');
  const html = renderToStaticMarkup(createElement(CommandStatus, { submission: { state } }));
  expect(html).toContain(result.message);
});
