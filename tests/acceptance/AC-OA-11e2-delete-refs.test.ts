/**
 * BE-11e-2 ④（DEC-1149）：删本单新增组织行时，职位引用与编制引用同一口径——看得见的引用 409 带行 ID 与分区，
 * 看不见的随组织行级联删除并留审计；隐藏职位引用的有无不改变出口（不再抢在可见调动引用之前拒绝）。
 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { ORG_ADJUSTMENT_SECTION_FIELDS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld } from './AC-OA-11e-support.js';
import { BASE, bodyOf, expectError } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const POSITION_FIELDS = ORG_ADJUSTMENT_SECTION_FIELDS.positionItems;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** 同单新增组织 + 可选的职位引用（锚在该行上）+ 可选的调动引用；职位分区可整体遮蔽。 */
async function world(label: string, refs: { position: boolean; transfer: boolean; hidePosition: boolean }) {
  const transferRow = randomUUID();
  const w = await estWorld(testDb().db, label);
  const orgItemId = (await w.item(w.view.id, newOrg(w.a, { code: `DEL-${randomUUID()}` }))).items[0]!.id;
  let positionRow: string | null = null;
  if (refs.position) {
    const res = await w.call('POST', `${BASE}/${w.view.id}/position-items`, {
      ifMatch: (await w.stored(w.view.id))!.revision,
      body: { adjustType: 1, name: '合成职位', postId: w.post.id, orgItemId },
    });
    expect(res.status, await res.clone().text()).toBe(201);
    positionRow = ((await res.json()) as { items: { id: string }[] }).items[0]!.id;
  }
  if (refs.transfer)
    await w.seed(w.view.id, await w.staff(w.a), { id: transferRow, departmentId: null, departmentItemId: orgItemId });
  if (refs.hidePosition) for (const field of POSITION_FIELDS) w.access.hiddenFields.add(field);
  const res = await w.deleteItem(w.view.id, orgItemId);
  return { w, orgItemId, positionRow, transferRow, res };
}

type World = Awaited<ReturnType<typeof world>>;

const positionIds = (x: World) =>
  x.w.inTenant(async (tx) =>
    resultRows<{ id: string }>(
      await tx.execute(sql`SELECT id FROM org_adjustment_position_items WHERE adjustment_id = ${x.w.view.id}`),
    ),
  );

/** 响应的状态码与整段文本；点名的 ID 换成名字，其余 UUID 按出现顺序编号，修订号归零。 */
async function outcome(x: World) {
  const seen = new Map<string, string>();
  const named = Object.entries({ view: x.w.view.id, org: x.orgItemId, transfer: x.transferRow }).reduce(
    (text, [name, id]) => text.replaceAll(id, `<${name}>`),
    await x.res.clone().text(),
  );
  const text = named
    .replace(UUID, (id) => seen.get(id) ?? (seen.set(id, `<id${seen.size + 1}>`), seen.get(id)!))
    .replace(/"revision":\d+/g, '"revision":0');
  return { status: x.res.status, text };
}

it('④ 职位引用本人看得见 → 409 带行 ID 与分区 position', async () => {
  const shown = await world('e2-del-pos-shown', { position: true, transfer: false, hidePosition: false });
  await expectError(shown.res, 409, 'CONFLICT', 'ORG_ADJUSTMENT_ITEM_REFERENCED');
  expect((await bodyOf(shown.res)).error?.details).toMatchObject({ itemId: shown.positionRow, section: 'position' });
  expect(await positionIds(shown)).toEqual([{ id: shown.positionRow }]);
});

it('④ 职位引用本人看不见：与没有引用同出口（均 200），隐藏的职位行随组织行级联删除并留审计', async () => {
  const hidden = await world('e2-del-pos-hidden', { position: true, transfer: false, hidePosition: true });
  const none = await world('e2-del-pos-none', { position: false, transfer: false, hidePosition: true });
  expect(hidden.res.status, await hidden.res.clone().text()).toBe(200);
  expect(await outcome(hidden)).toEqual(await outcome(none));
  expect(await positionIds(hidden)).toEqual([]);
  const audits = await hidden.w.inTenant(async (tx) =>
    resultRows<{ action: string; after: unknown }>(
      await tx.execute(sql`SELECT action, "after" FROM audit_events
        WHERE object_type = 'org-adjustment-item' AND object_id = ${hidden.positionRow} AND action LIKE '%.delete'`),
    ),
  );
  expect(audits).toEqual([{ action: 'org-adjustment.item.delete', after: null }]);
});

it('④ 另有可见调动引用时，隐藏职位引用不改变 409 回执（行 ID 与分区）', async () => {
  const withRef = await world('e2-del-pos-transfer', { position: true, transfer: true, hidePosition: true });
  const without = await world('e2-del-transfer-only', { position: false, transfer: true, hidePosition: true });
  await expectError(withRef.res, 409, 'CONFLICT', 'ORG_ADJUSTMENT_ITEM_REFERENCED');
  expect((await bodyOf(withRef.res)).error?.details).toMatchObject({
    itemId: withRef.transferRow,
    section: 'transfer',
  });
  expect(await outcome(withRef)).toEqual(await outcome(without));
  expect(await positionIds(withRef)).toHaveLength(1);
});
