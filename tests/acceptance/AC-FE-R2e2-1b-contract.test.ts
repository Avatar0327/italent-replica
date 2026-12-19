import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { orgBody, orgReceipt } from '../../apps/web/src/org-adjustment/model.js';
import { itemsWorld } from './AC-OA-items-support.js';
import { reader } from './AC-OA-read-support.js';

const db = useTestDb();
it('AC-OA-42 编辑器新建下级回执与预览引用一致', async () => {
  const w = await itemsWorld(db().db, 'oa42fe');
  const view = await w.created(w.head({ adjustmentRange: [w.a] }));
  const read = reader(w);
  const parent = (await read.preview(view.id)).roots[0]!;
  const body = orgBody('editor.sub', parent, { name: '合成新增组织' });
  const receipt = await w.item(view.id, body);
  expect(orgReceipt(receipt, view.id, view.revision)).toEqual({ id: view.id });
  expect((await read.preview(view.id)).roots).toMatchObject([
    { orgId: w.a, children: [{ itemId: receipt.items[0]!.id, orgId: null, mark: 'added', name: '合成新增组织' }] },
  ]);
});

it('AC-OA-42 新建回执必须匹配原单、实际提交版本及行标识', () => {
  const receipt = { adjustmentId: 'a', revision: 4, items: [{ id: 'added' }] };
  expect(() => orgReceipt(receipt, 'b', 3)).toThrow();
  expect(() => orgReceipt(receipt, 'a', 4)).toThrow();
  expect(() => orgReceipt({ ...receipt, items: [] }, 'a', 3)).toThrow();
});
