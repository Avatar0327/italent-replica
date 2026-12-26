import { resolve } from 'node:path';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { detailPath, itemValues, orgReceipt, type OrgItem } from '../../apps/web/src/org-adjustment/model.js';
import { FORM_ID, TRANSFER_TYPE, transferWorld } from './AC-OA-11cb-support.js';

// 命令模块依赖 React，沿用 F566 在运行时加载，根验收工程无需编译 TSX。
const { route } = await import(resolve('apps/web/src/org-adjustment/org-create.ts'));
const db = useTestDb();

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
  expect(await read()).toMatchObject([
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
  const remove = () => w.call(method, base + suffix, { body: {}, ifMatch: saved.revision });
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
