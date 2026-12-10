/**
 * BE-11e-2 第 2 轮 P2-5（DEC-1149③、DEC-1016）：删本单新增组织行时，“免写权级联删除”只限看不见的**编制**引用；
 * 职位引用即使在申请单里看不见（职位分区被遮蔽），级联删除前仍按职位对象的写授权判，回执与没有引用时同形。
 * “明细是否展示”（披露）与“底层校验 / 写授权”是两件事，不能用前者代替后者。
 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { ORG_ADJUSTMENT_SECTION_FIELDS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld } from './AC-OA-11e-support.js';
import { BASE, expectError } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();

/** 同单新增组织 + 锚在它上面的职位行 / 编制行（按需）；返回世界与组织行 ID，尚未删除。 */
async function world(label: string, refs: { position: boolean; establishment: boolean }) {
  const w = await estWorld(testDb().db, label);
  const orgItemId = (await w.item(w.view.id, newOrg(w.a, { code: `CAS-${randomUUID()}` }))).items[0]!.id;
  if (refs.position) {
    const res = await w.call('POST', `${BASE}/${w.view.id}/position-items`, {
      ifMatch: (await w.stored(w.view.id))!.revision,
      body: { adjustType: 1, name: '合成职位', postId: w.post.id, orgItemId },
    });
    expect(res.status, await res.clone().text()).toBe(201);
  }
  if (refs.establishment) await w.estAdd({ operation: 1, orgItemId, delta: 3 });
  return { w, orgItemId };
}

type World = Awaited<ReturnType<typeof world>>;

const count = (x: World, table: 'org_adjustment_position_items' | 'org_adjustment_establishment_items') =>
  x.w.inTenant(
    async (tx) =>
      resultRows<{ n: number }>(
        await tx.execute(sql`SELECT count(*)::int AS n FROM ${sql.raw(table)} WHERE adjustment_id = ${x.w.view.id}`),
      )[0]!.n,
  );

const hidePositions = (w: World['w']) => {
  for (const field of ORG_ADJUSTMENT_SECTION_FIELDS.positionItems) w.access.hiddenFields.add(field);
};

it('P2-5 隐藏的职位引用 + 无职位写权：删组织行被拒（403），组织行与职位行都保留', async () => {
  const x = await world('e2r2-cas-pos-denied', { position: true, establishment: false });
  hidePositions(x.w);
  x.w.access.deniedFields.add('startDate');
  await expectError(await x.w.deleteItem(x.w.view.id, x.orgItemId), 403, 'FORBIDDEN');
  expect(await count(x, 'org_adjustment_position_items')).toBe(1);
});

it('P2-5（第 3 轮）无职位写权时有无隐藏职位引用回执同形：都是 403，原始正文逐字节相同（不借删组织行探测隐藏引用）', async () => {
  const withRef = await world('e2r2-cas-pos-same-ref', { position: true, establishment: false });
  const without = await world('e2r2-cas-pos-same-none', { position: false, establishment: false });
  const texts = [];
  for (const x of [withRef, without]) {
    hidePositions(x.w);
    x.w.access.deniedFields.add('startDate');
    const res = await x.w.deleteItem(x.w.view.id, x.orgItemId);
    expect(res.status, await res.clone().text()).toBe(403);
    texts.push(await res.text());
  }
  expect(texts[1]).toBe(texts[0]);
  expect(await count(withRef, 'org_adjustment_position_items')).toBe(1);
});

it('P2-5 隐藏的职位引用 + 有职位写权：级联删除成功（200），职位行随之删除', async () => {
  const x = await world('e2r2-cas-pos-granted', { position: true, establishment: false });
  hidePositions(x.w);
  const res = await x.w.deleteItem(x.w.view.id, x.orgItemId);
  expect(res.status, await res.clone().text()).toBe(200);
  expect(await count(x, 'org_adjustment_position_items')).toBe(0);
});

it('P2-5 对照（DEC-1149③）：隐藏的编制引用即使无编制写权也免写权级联删除（200）', async () => {
  const x = await world('e2r2-cas-est', { position: false, establishment: true });
  // 第 3 轮：“隐藏”按申请单明细可见性判（编制分区字段全遮蔽），不再用撤底层编制读权模拟
  for (const field of ORG_ADJUSTMENT_SECTION_FIELDS.establishmentItems) x.w.access.hiddenFields.add(field);
  x.w.access.deniedFields.add('localCapacity');
  const res = await x.w.deleteItem(x.w.view.id, x.orgItemId);
  expect(res.status, await res.clone().text()).toBe(200);
  expect(await count(x, 'org_adjustment_establishment_items')).toBe(0);
});
