import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { detailPath, orgReceipt, positionBody } from '../../apps/web/src/org-adjustment/model.js';
import { deactivationWorld } from './AC-OA-33-support.js';
import { newOrg } from './AC-OA-items-support.js';
import { flatten, reader } from './AC-OA-read-support.js';

const db = useTestDb();

it('A7 AC-OA-35 前端职位体走真实四种新增、改上级、刷新和删除，引用本单新组织', async () => {
  const w = await deactivationWorld(db().db, 'fe4b');
  const { id } = w.view;
  const target = await w.position(w.a, '合成目标');
  const source = await w.position(w.b, '合成来源');
  const stop = await w.position(w.a, '合成停用');
  const org = await w.item(id, newOrg(w.a));
  const itemRef = org.items[0]!.id;
  const read = reader(w);
  const nodes = flatten((await read.preview(id)).roots);
  const endpoint = detailPath(id) + '/position-items';
  let revision = org.revision;
  async function send(method: string, url: string, body: object, itemId?: string) {
    const response = await w.call(method, url, { body, ifMatch: revision });
    expect(response.status, await response.clone().text()).toBe(itemId ? 200 : 201);
    const data = (await response.json()) as { items: { id: string; parentPositionId?: string | null }[] };
    const action = method === 'DELETE' ? 'delete' : method === 'PATCH' ? 'edit' : 'rebase';
    expect(orgReceipt(data, id, revision, itemId, itemId ? action : undefined)).toEqual({ id });
    expect(response.headers.get('etag')).toBe('"' + ++revision + '"');
    return data.items[0]!;
  }
  const add = (kind: number, values: Record<string, unknown>) =>
    send('POST', endpoint, positionBody(values, nodes, kind));
  const created = await add(1, { name: '合成新职位', orgId: itemRef, postId: w.post.id });
  const changed = await add(2, { targetPositionId: target.id, parentPositionId: source.id });
  const stopBody = positionBody({ targetPositionId: stop.id }, nodes, 3);
  const invalid = await w.call('POST', endpoint, { ifMatch: revision, body: { ...stopBody, name: '不应提交' } });
  expect(invalid.status, await invalid.clone().text()).toBe(400);
  const stopped = await send('POST', endpoint, stopBody);
  const copied = await add(4, { sourcePositionId: source.id, orgId: w.a });
  const rows = await read.itemsRes(id, 'position');
  expect(await rows.json()).toMatchObject({
    items: [
      { id: created.id, orgId: { itemRef } },
      { id: changed.id, parentPositionId: source.id },
      { id: stopped.id, adjustType: 3 },
      { id: copied.id, name: '合成来源', postId: w.post.id, orgId: w.a },
    ],
  });
  const clear = positionBody({ parentPositionId: 'none' }, nodes);
  expect(clear).toEqual({ parentPositionId: null });
  expect(await send('PATCH', endpoint + '/' + changed.id, clear, changed.id)).toMatchObject({ parentPositionId: null });
  for (const item of [changed, stopped, copied])
    await send('POST', detailPath(id) + '/items/position/' + item.id + '/rebase', {}, item.id);
  await send('DELETE', endpoint + '/' + created.id, {}, created.id);
  expect((await w.positionRows()).map((item) => item.id)).toEqual([changed.id, stopped.id, copied.id]);
});
