import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { itemBody, orgBody, orgReceipt } from '../../apps/web/src/org-adjustment/model.js';
import { setup } from './AC-OA-02-05-support.js';
import { flatten, reader, type ItemsView } from './AC-OA-read-support.js';

const db = useTestDb();

it('AC-OA-02 前端换负责人生成两类调动，PATCH 清空负责人后撤销全部生成行', async () => {
  const { w, view, unit, newHead, sub1, sub2, boss } = await setup(db().db, 'fe2e4a');
  const read = reader(w);
  const transfers = async () => {
    const response = await read.itemsRes(view.id, 'transfer');
    expect(response.status, await response.clone().text()).toBe(200);
    const section = (await response.json()) as ItemsView;
    expect(section.hiddenRowCount).toBe(0);
    return section.items;
  };
  const nodes = flatten((await read.preview(view.id)).roots);
  const target = nodes.find((node) => node.orgId === unit)!;
  // 简称保留在行上，清空负责人后仍满足“至少修改一项”。
  const values = {
    shortName: '合成简称',
    personInChargeId: newHead,
    transferOldHeadSubordinates: true,
    adjustNewHeadManager: true,
  };
  const created = await w.item(view.id, orgBody('detail.change', target, itemBody(values, nodes, false)));
  expect(orgReceipt(created, view.id, view.revision)).toEqual({ id: view.id });
  const id = created.items[0]!.id;
  expect((await read.items(view.id)).items).toMatchObject([{ id, ...values }]);
  const rows = await transfers();
  expect(rows).toHaveLength(3);
  for (const employeeId of [sub1, sub2, newHead]) {
    expect(rows.find((row) => row.employeeId === employeeId)).toMatchObject({
      generatedByItemId: id,
      generatedReason: employeeId === newHead ? 'new_head_manager' : 'old_head_subordinate',
      directManagerId: employeeId === newHead ? boss : newHead,
    });
  }
  const body = itemBody({ personInChargeId: null }, nodes, true);
  expect(body).toEqual({
    personInChargeId: null,
    transferOldHeadSubordinates: null,
    adjustNewHeadManager: null,
    newHeadManagerId: null,
  });
  const response = await w.patchItem(view.id, id, body, created.revision);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(orgReceipt(await response.json(), view.id, created.revision, id, 'edit')).toEqual({ id: view.id });
  expect((await read.items(view.id)).items).toMatchObject([{ id, shortName: values.shortName, ...body }]);
  expect(await transfers()).toEqual([]);
});

it('AC-OA-02 正式行拟任人变为现任，单改简称 400，明确清联动后可一并保存', async () => {
  const { w, view, unit, newHead, boss, headChange } = await setup(db().db, 'fe4a-current');
  const created = await w.item(view.id, headChange({ newHeadManagerId: boss }));
  const id = created.items[0]!.id;
  const changed = await w.patchOrg(unit, { personInChargeId: newHead, effectiveDate: view.effectiveDate });
  expect(changed.status, await changed.clone().text()).toBe(200);
  const patch = (fields: Record<string, unknown>) =>
    w.patchItem(view.id, id, itemBody({ shortName: '新简称', ...fields }, [], true), created.revision);
  const rejected = await patch({});
  expect(rejected.status, await rejected.clone().text()).toBe(400);
  expect(await rejected.json()).toMatchObject({
    error: { code: 'VALIDATION_FAILED', message: '负责人未变化时不能选择负责人联动' },
  });
  const cleared = { transferOldHeadSubordinates: null, adjustNewHeadManager: null, newHeadManagerId: null };
  const accepted = await patch(cleared);
  expect(accepted.status, await accepted.clone().text()).toBe(200);
  expect((await reader(w).items(view.id)).items).toMatchObject([
    { id, shortName: '新简称', personInChargeId: newHead, ...cleared },
  ]);
});

it('AC-OA-02 暂存行未填两项联动，允许只改简称', async () => {
  const { w, view, newHead, headChange } = await setup(db().db, 'fe4a-staged');
  const staged = { isStaged: true, transferOldHeadSubordinates: null, adjustNewHeadManager: null };
  const created = await w.item(view.id, headChange(staged));
  const id = created.items[0]!.id;
  const body = itemBody({ shortName: '暂存简称' }, [], true);
  const accepted = await w.patchItem(view.id, id, body, created.revision);
  expect(accepted.status, await accepted.clone().text()).toBe(200);
  expect((await reader(w).items(view.id)).items).toMatchObject([{ id, ...staged, ...body, personInChargeId: newHead }]);
});

it('AC-OA-02 暂存行联动为空，PATCH 只换负责人成功', async () => {
  const { w, view, sub1, headChange } = await setup(db().db, 'fe4a-staged-head');
  const staged = { isStaged: true, transferOldHeadSubordinates: null, adjustNewHeadManager: null };
  const created = await w.item(view.id, headChange(staged));
  const id = created.items[0]!.id;
  const body = itemBody({ personInChargeId: sub1 }, [], true);
  expect(body).toEqual({ personInChargeId: sub1 });
  const accepted = await w.patchItem(view.id, id, body, created.revision);
  expect(accepted.status, await accepted.clone().text()).toBe(200);
  expect((await reader(w).items(view.id)).items).toMatchObject([{ id, ...staged, ...body, newHeadManagerId: null }]);
});
