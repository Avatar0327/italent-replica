/// <reference lib="dom" />
import { resolve } from 'node:path';
import { CONTRACT_OBJECT, MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { afterEach, expect, it, vi } from 'vitest';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { createApiClient, type ApiError } from '../../apps/web/src/foundation/client.js';
import { createFormStore } from '../../apps/web/src/foundation/forms/store.js';
import type { Values } from '../../apps/web/src/foundation/forms/values.js';
import {
  detailPath,
  itemValues,
  orgReceipt,
  transferBody,
  type OrgItem,
} from '../../apps/web/src/org-adjustment/model.js';
import type { TransferCatalog } from '../../apps/web/src/transfer/types.js';
import { transferWorld } from './AC-OA-11cb-support.js';
import { ALL, onlyPeople } from './AC-OA-head-support.js';
import { flatten, reader } from './AC-OA-read-support.js';
import { uniqueSuffix } from './support/unique.js';

const db = useTestDb();
const { route } = await import(resolve('apps/web/src/org-adjustment/org-create.ts'));
const { catalogPath } = await import(resolve('apps/web/src/org-adjustment/TransferFields.tsx'));
afterEach(() => vi.unstubAllGlobals());

type World = Awaited<ReturnType<typeof transferWorld>>;

/** 真实授权器按租户把合同自定义字段并入合同对象目录；共用夹具只给静态目录，这里补上同样的可见范围。 */
function discloseCustomField(w: World, code: string) {
  const catalog = (objectCode: string) =>
    Object.values(MODULE_OBJECTS)
      .find((object) => object.code === objectCode)
      ?.fields.map((field) => field.code) ?? [];
  registerScopeProvider(w.authorize, {
    scope: async (query) => (query.objectCode === CONTRACT_OBJECT && w.access.contract) || ALL,
    authorize: async (request) => w.authorize(request),
    fields: async (_tenant, _user, objectCode) =>
      new Set(
        [...catalog(objectCode), ...(objectCode === CONTRACT_OBJECT ? [code] : [])].filter(
          (field) => !w.access.hiddenFields.has(field),
        ),
      ),
  });
}

const filled = { signingDate: '2026-10-02' as string | null, flag: true };
/** 原行四项都有：两个不同接收人、一个虚线下属、组织角色；合同含普通字段和自定义字段。 */
async function fullLinkage(w: World, mover: string, { signingDate, flag }: typeof filled) {
  const direct = await w.employee('ZZ_直接下属');
  await w.hire(direct.id, { departmentId: w.a, directManagerId: mover });
  const dotted = await w.employee('ZZ_虚线下属');
  await w.hire(dotted.id, { departmentId: w.a, dottedManagerId: mover });
  const [first, second] = [await w.staff(w.b), await w.staff(w.b)];
  const custom = await w.call('POST', '/api/tenant/employment/custom-fields', {
    ifMatch: 0,
    body: { name: '合成意向', objectType: 'contract', valueType: 'boolean' },
  });
  expect(custom.status, await custom.clone().text()).toBe(201);
  const customId = ((await custom.json()) as { id: string }).id;
  const headed = await w.call('POST', '/api/tenant/org/organizations', {
    ifMatch: 0,
    body: {
      name: `ZZ_负责人组织${uniqueSuffix()}`,
      establishedOn: '2020-01-01',
      parents: { admin: { parentId: w.a } },
      personInChargeId: mover,
    },
  });
  expect(headed.status, await headed.clone().text()).toBe(201);
  const orgId = ((await headed.json()) as { id: string }).id;
  const linkage = {
    contract: {
      targetId: await w.contractOf(mover),
      fields: { signingDate, endDate: '2029-10-09', customFields: { [customId]: flag } },
    },
    onTrial: { months: 3 },
    adjustSalary: true,
    dutyTransfer: {
      subordinates: [
        { employeeId: direct.id, receiverId: first, relation: 'direct' },
        { employeeId: dotted.id, receiverId: second, relation: 'dotted' },
      ],
      orgRoles: [{ orgId, role: 'person_in_charge', receiverId: first }],
    },
  };
  return { linkage, custom: `custom:${customId}`, outsider: first };
}

async function setup(label: string, contract = filled) {
  const w = await transferWorld(db().db, label);
  const mover = await w.staff(w.a);
  const view = await w.created(w.headBody({ adjustmentRange: [w.a, w.b] }));
  const { linkage, custom, outsider } = await fullLinkage(w, mover, contract);
  discloseCustomField(w, custom);
  const saved = await w.transfer(view.id, w.transferBody(mover, { orgId: w.b }, { linkage }));
  const itemId = saved.items[0]!.id;
  const nodes = flatten((await reader(w).preview(view.id)).roots);
  const catalogResponse = await w.call('GET', catalogPath + view.effectiveDate);
  expect(catalogResponse.status, await catalogResponse.clone().text()).toBe(200);
  const catalog = (await catalogResponse.json()) as TransferCatalog;
  const read = async () => {
    const res = await reader(w).itemsRes(view.id, 'transfer');
    expect(res.status, await res.clone().text()).toBe(200);
    const { items } = (await res.json()) as { items: OrgItem[] };
    expect(items).toMatchObject([{ id: itemId, employeeId: mover }]);
    return itemValues(items[0]!, 'transfer');
  };
  const stored = async () => (await w.transferRows(view.id))[0]!.linkage;
  return { w, id: view.id, itemId, linkage, custom, outsider, nodes, catalog, read, stored, revision: saved.revision };
}

/** 页面同一条提交链：表单内核给出改动项，生产 transferBody 组请求体，真实客户端发给 Hono。 */
async function saveTrial(ctx: Awaited<ReturnType<typeof setup>>, trial: Values) {
  const { w, id, itemId, nodes, catalog } = ctx;
  const baseline = await ctx.read();
  const { method, suffix } = route('edit', 'transfer', itemId);
  const api = createApiClient(() => ({ tenantId: w.tenant.id, identityKey: w.hr.id }));
  const writes: { path: string; body: Values; status: number; message?: string }[] = [];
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
    writes.push({ path, body, status: response.status, message: data.error?.message });
    return response;
  });
  const store = createFormStore();
  const state = await store.submit(id, {
    businessId: id,
    baseline,
    values: { ...baseline, trial },
    editableFields: ['trial'],
    revision: ctx.revision,
    patchOnly: true,
    send: async (sent) => {
      const command = { ...sent, body: transferBody(sent.body, nodes, catalog, baseline) };
      const result = await api.request(detailPath(id) + suffix, { method, command });
      return orgReceipt(result, id, sent.revision, itemId, 'edit');
    },
  });
  expect(writes).toHaveLength(1);
  return { state, write: writes[0]!, baseline };
}

const trial = { months: 5, startDate: '2026-11-15' };

it('AC-FE-R2e2-4c-3a L4 对照 有全部权限时只改试岗成功，合同与职责转交读回不变', async () => {
  const ctx = await setup('fe4c3a0');
  const before = await ctx.stored();
  const { state, write, baseline } = await saveTrial(ctx, trial);
  expect(state.status, write.message).toBe('done');
  expect(write.body).toEqual({ linkage: { ...ctx.linkage, onTrial: trial } });
  expect(write.path).toBe(detailPath(ctx.id) + '/transfer-items/' + ctx.itemId);
  expect(await ctx.stored()).toEqual({ ...before, onTrial: trial });
  const { dutyTransfer, contractChange, adjustSalary } = baseline;
  expect(contractChange).toMatchObject({ endDate: '2029-10-09', [ctx.custom]: true });
  expect(await ctx.read()).toMatchObject({ dutyTransfer, contractChange, adjustSalary, trial });
});

it('AC-FE-R2e2-4c-3a L4 合同字段为 null、false，试岗不填开始日期，请求与落库都原样保留', async () => {
  const ctx = await setup('fe4c3a4', { signingDate: null, flag: false });
  const before = await ctx.stored();
  const { state, write, baseline } = await saveTrial(ctx, { months: 5, startDate: null });
  expect(state.status, write.message).toBe('done');
  expect(write.body).toEqual({ linkage: { ...ctx.linkage, onTrial: { months: 5 } } });
  const stored = await ctx.stored();
  expect(stored).toEqual({ ...before, onTrial: { months: 5, startDate: null } });
  expect(stored).toMatchObject({ contract: ctx.linkage.contract });
  const { dutyTransfer, contractChange, adjustSalary } = baseline;
  expect(contractChange).toMatchObject({ signingDate: null, [ctx.custom]: false });
  const after = await ctx.read();
  expect(after).toMatchObject({ dutyTransfer, contractChange, adjustSalary, trial: { months: 5, startDate: null } });
});

const refusals: Record<number, string> = { 403: '无权执行该操作', 404: '合同数据不存在' };
async function refused(ctx: Awaited<ReturnType<typeof setup>>, status: number, contractChange: unknown) {
  const { w, id } = ctx;
  const [before, revision] = [await ctx.stored(), await w.revisionOf(id)];
  const { state, write, baseline } = await saveTrial(ctx, trial);
  expect(baseline.contractChange).toEqual(contractChange);
  expect(write.body).toMatchObject({ linkage: { onTrial: trial, dutyTransfer: ctx.linkage.dutyTransfer } });
  expect(write.status, write.message).toBe(status);
  expect(write.message).toBe(refusals[status]);
  expect(state.status).toBe('rejected');
  // 页面取 serverMessage 显示原文（org-create.ts itemNotice），message 只是底座默认文案。
  expect((state.error as ApiError).serverMessage).toBe(write.message);
  expect(state.values.trial).toEqual(trial);
  expect(await ctx.stored()).toEqual(before);
  expect(await w.revisionOf(id)).toBe(revision);
}

it('AC-FE-R2e2-4c-3a L4① 合同不在本人范围，只改试岗被服务端拒绝，原合同与试岗都不变', async () => {
  const ctx = await setup('fe4c3a1');
  ctx.w.access.contract = onlyPeople(ctx.w.a, ctx.outsider);
  await refused(ctx, 404, null);
});

it('AC-FE-R2e2-4c-3a L4② 合同可见但一个已填普通字段无查看权，只改试岗被拒绝，内容不变', async () => {
  const ctx = await setup('fe4c3a2');
  // 真实授权器里编辑须以可查看为前提（packages/domain/src/permission/effective.ts），撤查看即同时失去编辑。
  ctx.w.access.hiddenFields.add('endDate');
  ctx.w.access.deniedFields.add('endDate');
  const { targetId } = ctx.linkage.contract;
  await refused(ctx, 403, { targetId, signingDate: '2026-10-02', [ctx.custom]: true });
});

it('AC-FE-R2e2-4c-3a L4② 合同可见但已填自定义字段无查看权，只改试岗被拒绝，内容不变', async () => {
  const ctx = await setup('fe4c3a3');
  ctx.w.access.hiddenFields.add(ctx.custom);
  ctx.w.access.deniedFields.add(ctx.custom);
  const { targetId } = ctx.linkage.contract;
  await refused(ctx, 403, { targetId, signingDate: '2026-10-02', endDate: '2029-10-09' });
});
