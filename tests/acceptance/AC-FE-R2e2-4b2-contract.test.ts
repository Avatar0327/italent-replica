import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { detailPath, orgReceipt, positionBody } from '../../apps/web/src/org-adjustment/model.js';
import { deactivationWorld } from './AC-OA-33-support.js';
import { only } from './AC-OA-head-support.js';
import { reader } from './AC-OA-read-support.js';

const db = useTestDb();

it('A8 AC-FE-R2e2-4b2 职位 PATCH 改名称、明确清上级和单行刷新均返回本行、下一版本与 ETag', async () => {
  const w = await deactivationWorld(db().db, 'fe4b2');
  const { id } = w.view;
  const target = await w.position(w.a, '合成目标');
  const parent = await w.position(w.a, '合成上级');
  const path = detailPath(id);
  const endpoint = path + '/position-items';
  let revision = w.view.revision;
  async function send(method: string, url: string, body: object, itemId?: string) {
    const response = await w.call(method, url, { body, ifMatch: revision });
    expect(response.status, await response.clone().text()).toBe(itemId ? 200 : 201);
    const result = (await response.json()) as { items: { id: string }[] };
    expect(orgReceipt(result, id, revision, itemId)).toEqual({ id });
    expect(response.headers.get('etag')).toBe('"' + ++revision + '"');
    return result.items[0]!;
  }
  const added = await send(
    'POST',
    endpoint,
    positionBody({ targetPositionId: target.id, parentPositionId: parent.id }, [], 2),
  );
  const itemId = added.id;
  const patch = (values: Record<string, unknown>) =>
    send('PATCH', endpoint + '/' + itemId, positionBody(values, []), itemId);
  expect(await patch({ name: '合成新名' })).toMatchObject({ name: '合成新名', parentPositionId: parent.id });
  const clear = positionBody({ parentPositionId: 'none' }, []);
  expect(clear).toEqual({ parentPositionId: null });
  expect(await send('PATCH', endpoint + '/' + itemId, clear, itemId)).toMatchObject({ parentPositionId: null });
  await send('POST', path + '/items/position/' + itemId + '/rebase', {}, itemId);
  w.access.deniedFields.add('name');
  const denied = await w.call('PATCH', endpoint + '/' + itemId, {
    body: positionBody({ name: '无权修改' }, []),
    ifMatch: revision,
  });
  expect(denied.status).toBe(403);
  w.access.deniedFields.clear();
  const rows = await reader(w).itemsRes(id, 'position');
  expect(await rows.json()).toMatchObject({ items: [{ id: itemId, name: '合成新名', parentPositionId: null }] });
  w.access.org = only(w.b);
  const hidden = await w.call('PATCH', endpoint + '/' + itemId, {
    body: positionBody({ name: '范围外修改' }, []),
    ifMatch: revision,
  });
  expect(hidden.status).toBe(404);
  expect(await (await reader(w).itemsRes(id, 'position')).json()).toMatchObject({ items: [] });
});
