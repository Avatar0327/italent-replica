import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { itemBody, orgBody, orgReceipt } from '../../apps/web/src/org-adjustment/model.js';
import { itemsWorld } from './AC-OA-items-support.js';
import { flatten, reader } from './AC-OA-read-support.js';
import { uniqueSuffix } from './support/unique.js';

const db = useTestDb();
it('AC-OA-43 明细列表三种前端载荷走路由 4，items/org 按行读回类型、目标和引用', async () => {
  const w = await itemsWorld(db().db, 'fe2e3');
  const stop = await w.org('停用' + uniqueSuffix(), w.b);
  const view = await w.created(w.head({ adjustmentRange: [w.a, w.b] }));
  const read = reader(w);
  const nodes = async () => flatten((await read.preview(view.id)).roots);
  const before = await nodes();
  const parent = before.find((n) => n.orgId === w.b)!;
  const name = '合成新建' + uniqueSuffix();
  const create = orgBody('detail.create', parent, { name });
  w.access.deniedButtons.add('OrgAjustDetailCreate');
  expect((await w.addItem(view.id, create)).status).toBe(403);
  expect((await read.items(view.id)).items).toEqual([]);
  w.access.deniedButtons.clear();
  const added = await w.item(view.id, create);
  expect(orgReceipt(added, view.id, view.revision)).toEqual({ id: view.id });
  const draft = added.items[0]!.id;
  const options = await nodes();
  const change = orgBody(
    'detail.change',
    options.find((n) => n.orgId === w.a)!,
    itemBody({ parentKey: draft, addEmployment: false }, options, false),
  );
  const changed = await w.item(view.id, change);
  expect(orgReceipt(changed, view.id, added.revision)).toEqual({ id: view.id });
  const deactivate = orgBody(
    'detail.stop',
    options.find((n) => n.orgId === stop)!,
    itemBody({ transferKey: w.b }, options, false),
  );
  const stopped = await w.item(view.id, deactivate);
  expect(orgReceipt(stopped, view.id, changed.revision)).toEqual({ id: view.id });
  const { items } = await read.items(view.id);
  expect(items).toMatchObject([
    { id: draft, adjustType: 1, adjustTypeLabel: '新建', name, parentOrgId: w.b },
    { id: changed.items[0]!.id, adjustType: 2, adjustTypeLabel: '变更', targetOrgId: w.a, parentItemId: draft },
    { id: stopped.items[0]!.id, adjustType: 3, adjustTypeLabel: '停用', targetOrgId: stop, transferToOrgId: w.b },
  ]);
});
