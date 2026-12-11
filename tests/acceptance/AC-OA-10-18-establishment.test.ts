import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld } from './AC-OA-11e-support.js';
import { expectError, only } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';

const testDb = useTestDb();
const OUT_OF_RANGE = 'ORG_ADJUSTMENT_OUT_OF_RANGE';

it('AC-OA-10 一个组织编制减 2、另一个加 2，两边都变更并保留版本链', async () => {
  const w = await estWorld(testDb().db, 'oa10-est');
  await w.capacity(w.a, 5);
  await w.capacity(w.b, 5);
  await w.estAdd({ operation: 2, orgId: w.a, delta: -2 });
  await w.estAdd({ operation: 2, orgId: w.b, delta: 2 });
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  expect((await w.versions([w.a])).map((v) => [v.version_no, v.local_capacity, v.inclusive_capacity])).toEqual([
    [1, 5, 5],
    [2, 3, 3],
  ]);
  expect((await w.versions([w.b])).map((v) => [v.version_no, v.local_capacity, v.inclusive_capacity])).toEqual([
    [1, 5, 5],
    [2, 7, 7],
  ]);
  expect(await w.estRows()).toMatchObject([
    { execution_result: 1, exec_phase: 2 },
    { execution_result: 1, exec_phase: 2 },
  ]);
});

it('AC-OA-18 新建编制只给本单新增组织；已有组织没有编制时 400，调整已有编制放行', async () => {
  const w = await estWorld(testDb().db, 'oa18-est');
  await w.capacity(w.b, 4);
  await expectError(
    await w.estSend('POST', '', { operation: 1, orgId: w.a, delta: 3 }),
    400,
    'VALIDATION_FAILED',
    'ORG_ADJUSTMENT_ESTABLISHMENT_NEW_ORG_ONLY',
  );
  await expectError(
    await w.estSend('POST', '', { operation: 2, orgId: w.a, delta: 3 }),
    400,
    'VALIDATION_FAILED',
    'ORG_ADJUSTMENT_ESTABLISHMENT_NEW_ORG_ONLY',
  );
  expect(await w.estRows()).toEqual([]);
  await w.estAdd({ operation: 2, orgId: w.b, delta: 1 });
  const org = (await w.item(w.view.id, newOrg(w.a, { code: `EST-${randomUUID()}` }))).items[0]!;
  await w.estAdd({ operation: 1, orgItemId: org.id, delta: 3 });
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  const created = (await w.outcomes(w.view.id)).get(org.id)!.created_org_id!;
  expect((await w.versions([created])).map((v) => [v.version_no, v.local_capacity])).toEqual([[1, 3]]);
  expect((await w.versions([w.b])).map((v) => v.local_capacity)).toEqual([4, 5]);
});

it('AC-OA-18 同步调整编制 / 转移方式 / sync_parent 仍 400 且不留明细行（11f 关口）', async () => {
  const w = await estWorld(testDb().db, 'oa18-gate');
  await w.capacity(w.b, 4);
  for (const extra of [{ syncParent: true }, { operation: 3, targetOrgId: w.a }]) {
    await expectError(
      await w.estSend('POST', '', { operation: 2, orgId: w.b, delta: 1, ...extra }),
      400,
      'VALIDATION_FAILED',
      'ORG_ADJUSTMENT_ESTABLISHMENT_SYNC_NOT_AVAILABLE',
    );
  }
  expect(await w.estRows()).toEqual([]);
});

it('AC-OA-42 编制行的组织受调整范围约束：保存与改头都判，响应不泄露存在性', async () => {
  const w = await estWorld(testDb().db, 'oa42-est');
  await w.capacity(w.b, 4);
  await w.estAdd({ operation: 2, orgId: w.b, delta: 1 });
  const revision = (await w.stored(w.view.id))!.revision;
  await expectError(
    await w.patch(w.view.id, { adjustmentRange: [w.a] }, revision),
    400,
    'VALIDATION_FAILED',
    OUT_OF_RANGE,
  );
  await expectError(
    await w.estSend('POST', '', { operation: 2, orgId: w.subject, delta: 1 }),
    400,
    'VALIDATION_FAILED',
    OUT_OF_RANGE,
  );
  expect((await w.stored(w.view.id))!.revision).toBe(revision);
});

it('编制明细 CRUD：改 / 删保留命令 revision，同键重放重验授权，范围外行 404 同形', async () => {
  const w = await estWorld(testDb().db, 'oa11e-crud');
  await w.capacity(w.a, 5);
  const key = randomUUID();
  const body = { operation: 2, orgId: w.a, delta: -1 };
  const base = (await w.stored(w.view.id))!.revision;
  const saved = await w.estSend('POST', '', body, base, key);
  expect(saved.status, await saved.clone().text()).toBe(201);
  const id = ((await saved.json()) as { items: [{ id: string }] }).items[0].id;
  w.access.org = only(w.b);
  await expectError(await w.estSend('POST', '', body, base, key), 404, 'NOT_FOUND');
  await expectError(await w.estSend('PATCH', `/${id}`, { delta: -2 }), 404, 'NOT_FOUND');
  await expectError(await w.estSend('DELETE', `/${randomUUID()}`), 404, 'NOT_FOUND');
  w.access.org = only(w.a, w.b);
  const changed = await w.estSend('PATCH', `/${id}`, { delta: -2 });
  expect(changed.status, await changed.clone().text()).toBe(200);
  const removed = await w.estSend('DELETE', `/${id}`);
  expect(removed.status, await removed.clone().text()).toBe(200);
  expect(await w.estRows()).toEqual([]);
});

it('编制执行按申请人当前组织范围复核，范围外记 APPLICANT_OUT_OF_SCOPE 终态', async () => {
  const w = await estWorld(testDb().db, 'oa11e-scope');
  await w.capacity(w.a, 5);
  await w.estAdd({ operation: 2, orgId: w.a, delta: -1 });
  await w.approve();
  w.access.org = only(w.b);
  await w.run();
  expect(await w.estRows()).toMatchObject([{ execution_result: 2, execution_reason: 'APPLICANT_OUT_OF_SCOPE' }]);
  expect((await w.versions([w.a])).map((v) => v.local_capacity)).toEqual([5]);
});
