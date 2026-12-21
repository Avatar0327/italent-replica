import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { itemBody, itemValues, orgBody, orgReceipt } from '../../apps/web/src/org-adjustment/model.js';
import type { OrgItem, PreviewNode } from '../../apps/web/src/org-adjustment/model.js';
import { itemsWorld } from './AC-OA-items-support.js';
import { flatten, reader } from './AC-OA-read-support.js';

// FE-R2e2-2a：编辑器变更 / 停用 / 改明细的前端载荷与回执核对，对着真实路由 4 / 5 与预览接口。
const db = useTestDb();
async function world(label: string) {
  const w = await itemsWorld(db().db, label);
  const c1 = await w.org(`下级一${randomUUID()}`, w.a);
  const c2 = await w.org(`下级二${randomUUID()}`, w.a);
  const view = await w.created(w.head({ adjustmentRange: [w.a, w.b] }));
  const read = reader(w);
  const nodes = async () => flatten((await read.preview(view.id)).roots) as unknown as PreviewNode[];
  return { w, c1, c2, view, read, nodes };
}

it('AC-OA-04 编辑器停用有 2 个下级的组织，预览整支 deactivated', async () => {
  const { w, c1, c2, view, nodes } = await world('fe2a04');
  const before = await nodes();
  const target = before.find((n) => n.orgId === w.a)!;
  const body = orgBody('editor.stop', target, itemBody({ transferKey: w.b, batchTransfer: true }, before, false));
  expect(body).toEqual({
    entry: 'editor.stop',
    adjustType: 3,
    targetOrgId: w.a,
    transferTo: { orgId: w.b },
    batchTransfer: true,
  });
  const receipt = await w.item(view.id, body);
  expect(orgReceipt(receipt, view.id, view.revision)).toEqual({ id: view.id });
  const branch = (await nodes()).filter((n) => [w.a, c1, c2].includes(n.orgId!));
  expect(branch).toHaveLength(3);
  for (const node of branch) expect(node).toMatchObject({ mark: 'deactivated', itemId: expect.any(String) });
});

it('AC-OA-01 编辑器变更上级后改明细：读回的上级引用可回填，PATCH 只发改动字段且回执可核对', async () => {
  const { w, view, read, nodes } = await world('fe2a01');
  const before = await nodes();
  const target = before.find((n) => n.orgId === w.a)!;
  const values = { name: '合成改名', parentKey: w.b, addEmployment: false };
  const added = await w.item(view.id, orgBody('editor.change', target, itemBody(values, before, false)));
  const itemId = added.items[0]!.id;
  const { items } = (await read.items(view.id)) as unknown as { items: OrgItem[] };
  expect(itemValues(items.find((i) => i.id === itemId)!)).toMatchObject({ ...values, adjustType: 2 });
  expect((await nodes()).find((n) => n.orgId === w.a)).toMatchObject({ mark: 'changed', itemId });
  const res = await w.patchItem(view.id, itemId, itemBody({ shortName: '合成简称' }, before, true), added.revision);
  expect(res.status, await res.clone().text()).toBe(200);
  expect(orgReceipt(await res.json(), view.id, added.revision)).toEqual({ id: view.id });
});
