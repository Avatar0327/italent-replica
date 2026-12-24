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
