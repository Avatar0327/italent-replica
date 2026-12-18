/**
 * BE-11e-2 P2-1：E3（§5.7）共用同一份“实际对象＋写入日”口径。
 * ① 全局最后一版是 ended、但 ended 版本晚于结束日的对象也要拦（E 当日仍有效、E 后才结束）；
 * ② 普通审批编辑不提前触发整单 E3，同意时仍拦。
 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld, EST } from './AC-OA-11e-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { expectError } from './AC-OA-head-support.js';

const testDb = useTestDb();
const FUTURE = '2026-12-01';

/** 外部在 FUTURE 追加一版（可选标成 ended）。 */
async function appendLater(w: Awaited<ReturnType<typeof estWorld>>, objectId: string, ended: boolean) {
  const detail = (await (await w.detail(objectId)).json()) as { revision: number };
  const res = await w.call('PATCH', `${EST}/capacities/${objectId}`, {
    ifMatch: detail.revision,
    body: { effectiveDate: FUTURE, localCapacity: 3, inclusiveCapacity: 21 },
  });
  expect(res.status, await res.clone().text()).toBe(200);
  if (ended)
    await w.inTenant((tx) =>
      tx.execute(sql`INSERT INTO establishment_versions(tenant_id, object_id, version_no, previous_version_id,
          start_date, local_capacity, inclusive_capacity, reserved_local, reserved_inclusive, strict_control, ended)
        SELECT tenant_id, object_id, version_no + 1, id, start_date + 1, local_capacity, inclusive_capacity,
          reserved_local, reserved_inclusive, strict_control, true
        FROM establishment_versions WHERE object_id = ${objectId}::uuid AND start_date = ${FUTURE}::date`),
    );
}

it('P2-1 最后一版是 E 之后的 ended 版本：提交仍 409（不能因 ended 被排除）', async () => {
  const w = await estWorld(testDb().db, 'e2-e3-ended-later');
  const { id } = await w.capacity(w.src, 3, { inclusiveCapacity: 20 });
  expect((await w.addItem(w.view.id, w.stop(w.src))).status).toBe(201);
  await appendLater(w, id, true);
  await expectError(await w.submit(w.view.id), 409, 'EST_FUTURE_VERSION_EXISTS');
});

it('P2-1 普通审批编辑不触发整单 E3；同意时仍 409', async () => {
  const nodes = oaNodes([{ editableFields: ['establishmentItems.delta'] }]);
  const w = await estWorld(testDb().db, 'e2-e3-edit-not-early', {}, { nodes });
  const { id } = await w.capacity(w.src, 3, { inclusiveCapacity: 20 });
  await w.capacity(w.a, 5, { inclusiveCapacity: 40 });
  const row = await w.estAdd({ operation: 2, orgId: w.a, delta: 1 });
  expect((await w.addItem(w.view.id, w.stop(w.src))).status).toBe(201);
  await w.submitted(w.view.id);
  await appendLater(w, id, false);
  const edit = await w.act(w.view.id, w.hrbp, 'edit', {
    fields: { 'establishmentItems.delta': [{ itemId: row, value: 2 }] },
  });
  expect(edit.status, await edit.clone().text()).toBe(200);
  await expectError(await w.act(w.view.id, w.hrbp, 'approve'), 409, 'EST_FUTURE_VERSION_EXISTS');
});
