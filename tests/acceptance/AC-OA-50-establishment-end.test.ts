/** AC-OA-50 结束编制部分（E3）：对象在生效日之后已有版本 → 提交 / 同意 / 执行都拒绝，不留半套。 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld, EST, type EstWorld } from './AC-OA-11e-support.js';
import { expectError, only } from './AC-OA-head-support.js';

const testDb = useTestDb();
const FUTURE = '2026-12-01';

async function fixture(label: string) {
  const w = await estWorld(testDb().db, label);
  const src = await w.capacity(w.src, 3, { inclusiveCapacity: 5 });
  const sub = await w.capacity(w.sub, 2);
  expect((await w.addItem(w.view.id, w.stop(w.src))).status).toBe(201);
  return { w, src: src.id, sub: sub.id };
}

/** 外部（编制模块人工入口）在生效日之后给对象追加 V2。 */
async function appendFuture(w: EstWorld, objectId: string, local: number, inclusive: number) {
  const current = (await (await w.detail(objectId)).json()) as { revision: number };
  const res = await w.call('PATCH', `${EST}/capacities/${objectId}`, {
    ifMatch: current.revision,
    body: { effectiveDate: FUTURE, localCapacity: local, inclusiveCapacity: inclusive },
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

it('AC-OA-50 提交：同年对象已有 E 之后的 V2 → 409 EST_FUTURE_VERSION_EXISTS 并列出对象，单据不变', async () => {
  const { w, src } = await fixture('oa50-submit');
  await appendFuture(w, src, 3, 6);
  const before = (await w.stored(w.view.id))!;
  const res = await w.submit(w.view.id);
  await expectError(res, 409, 'EST_FUTURE_VERSION_EXISTS');
  expect(await res.clone().text()).toContain(src);
  expect(await w.stored(w.view.id)).toEqual(before);
});

it('AC-OA-50 同意：提交后出现 V2 → 同意 409 且只列出操作人可读的对象（范围外对象不出现）', async () => {
  const { w, src, sub } = await fixture('oa50-consent');
  await w.submitted(w.view.id);
  await appendFuture(w, src, 3, 6);
  await appendFuture(w, sub, 3, 3);
  w.access.establishment = only(w.src);
  const res = await w.act(w.view.id, w.hrbp, 'approve');
  await expectError(res, 409, 'EST_FUTURE_VERSION_EXISTS');
  const text = await res.clone().text();
  expect(text).toContain(src);
  expect(text).not.toContain(sub);
});

it('AC-OA-50 执行：审批后出现 V2 → 整组失败，组织不停用、编制不结束，接管重跑不重复处理', async () => {
  const { w, src, sub } = await fixture('oa50-run');
  await w.approve();
  await appendFuture(w, src, 3, 6);
  const marks = await w.versions([w.src, w.sub]);
  expect((await w.run()).completed).toEqual([w.view.id]);
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: true });
  expect(await w.versions([w.src, w.sub])).toEqual(marks);
  expect(await w.ended([w.src, w.sub])).toEqual([]);
  const [lead] = [...(await w.outcomes(w.view.id)).values()].filter((row) => !row.created_org_id);
  expect(lead).toMatchObject({ execution_result: 2 });
  w.advance();
  await w.run();
  expect(await w.versions([w.src, w.sub])).toEqual(marks);
  expect(sub).toBeTruthy();
});
