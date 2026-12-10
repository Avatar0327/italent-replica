/**
 * BE-11e 授权反例（DEC-1016 自检）：按钮、编制对象字段写权、编制对象范围、跨租户、读侧行裁剪。
 * 越权一律不留明细行，范围类拒绝与“行不存在”同形，不泄露存在性。
 */
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld } from './AC-OA-11e-support.js';
import { bodyOf, expectError, only } from './AC-OA-head-support.js';

const testDb = useTestDb();

it('按钮 / 编制对象字段写权被拒 → 403 且不留明细行', async () => {
  const w = await estWorld(testDb().db, 'oa11e-authz-deny');
  await w.capacity(w.a, 5);
  const body = { operation: 2, orgId: w.a, delta: -1 };
  w.access.deniedButtons.add('AddOrgEstApprovalOfOrgApprovalDetail');
  await expectError(await w.estSend('POST', '', body), 403, 'FORBIDDEN');
  w.access.deniedButtons.clear();
  w.access.deniedFields.add('localCapacity');
  await expectError(await w.estSend('POST', '', body), 403, 'FORBIDDEN');
  w.access.deniedFields.clear();
  w.access.deniedFields.add('establishmentItems.delta');
  await expectError(await w.estSend('POST', '', body), 403, 'FORBIDDEN');
  expect(await w.estRows()).toEqual([]);
});

it('编制对象范围外的组织 → 404 与不存在同形、不留行；跨租户组织与随机 ID 同一响应', async () => {
  const w = await estWorld(testDb().db, 'oa11e-authz-scope');
  await w.capacity(w.a, 5);
  await w.capacity(w.b, 5);
  w.access.establishment = only(w.a);
  const denied = await w.estSend('POST', '', { operation: 2, orgId: w.b, delta: 1 });
  await expectError(denied, 404, 'NOT_FOUND');
  expect(await w.estRows()).toEqual([]);
  w.access.establishment = undefined;
  const foreign = await estWorld(testDb().db, 'oa11e-authz-foreign');
  const cross = await w.estSend('POST', '', { operation: 2, orgId: foreign.a, delta: 1 });
  const unknown = await w.estSend('POST', '', { operation: 2, orgId: randomUUID(), delta: 1 });
  expect(cross.status).toBe(unknown.status);
  expect((await bodyOf(cross)).error?.code).toBe((await bodyOf(unknown)).error?.code);
  expect(await w.estRows()).toEqual([]);
});

it('读侧：编制对象范围外的行不出现在明细与分区计数里，隐藏行数与行级一致', async () => {
  const w = await estWorld(testDb().db, 'oa11e-authz-read');
  await w.capacity(w.a, 5);
  await w.capacity(w.b, 5);
  await w.estAdd({ operation: 2, orgId: w.a, delta: -1 });
  await w.estAdd({ operation: 2, orgId: w.b, delta: 1 });
  const url = `/api/tenant/org-adjustment/adjustments/${w.view.id}`;
  const all = (await bodyOf(await w.call('GET', `${url}/items/establishment`))) as unknown as {
    items: { orgId: string }[];
    hiddenRowCount: number;
  };
  expect(all.items.map((row) => row.orgId).sort()).toEqual([w.a, w.b].sort());
  expect(all.hiddenRowCount).toBe(0);
  w.access.org = only(w.a);
  const part = (await bodyOf(await w.call('GET', `${url}/items/establishment`))) as unknown as typeof all;
  expect(part.items.map((row) => row.orgId)).toEqual([w.a]);
  expect(part.hiddenRowCount).toBe(1);
  w.access.hiddenFields.add('establishmentItems.delta');
  w.access.hiddenFields.add('establishmentItems.orgId');
  w.access.hiddenFields.add('establishmentItems.operation');
  w.access.hiddenFields.add('establishmentItems.targetOrgId');
  expect((await w.call('GET', `${url}/items/establishment`)).status).toBe(404);
});
