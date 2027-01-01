/** F-805：调动明细的职责转交只传组织角色、不传下属时按空列表处理，照常保存（原先判权读原始请求，返回 500）。 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { NOT_HELD, rejected, setup, type F804 } from './AC-OA-F804-support.js';
import { BASE } from './AC-OA-head-support.js';

const db = useTestDb();

/** 请求里没有 subordinates 这个键。 */
const rolesOnly = (f: F804, orgId = f.headed) => ({
  dutyTransfer: { orgRoles: [{ orgId, role: 'person_in_charge', receiverId: f.receiver }] },
});

async function shownDuty(f: F804) {
  const res = await f.w.call('GET', `${BASE}/${f.id}/items/transfer`);
  expect(res.status, await res.clone().text()).toBe(200);
  const { items } = (await res.json()) as { items: { dutyTransfer: unknown }[] };
  expect(items).toHaveLength(1);
  return items[0]!.dutyTransfer;
}

it.each(['新建', '修改'])('AC-OA-F805 %s：职责转交只传组织角色，保存成功并读回角色', async (action) => {
  const f = await setup(db().db, `f805-${action}`);
  const linkage = rolesOnly(f);
  const itemId = action === '修改' ? await f.save({}) : undefined;

  const res = itemId
    ? await f.w.patchTransfer(f.id, itemId, { linkage })
    : await f.w.addTransfer(f.id, f.body(linkage));

  expect(res.status, await res.clone().text()).toBe(itemId ? 200 : 201);
  expect(await shownDuty(f)).toEqual({ subordinates: [], orgRoles: linkage.dutyTransfer.orgRoles });
});

it.each(['新建', '修改'])('AC-OA-F805 %s：只传组织角色仍走原有校验，不是该组织负责人时 400 零写入', async (action) => {
  const f = await setup(db().db, `f805-bad-${action}`);
  const linkage = rolesOnly(f, await f.headedOrg(f.other));
  const itemId = action === '修改' ? await f.save({}) : undefined;

  const error = await rejected(f, 400, () =>
    itemId ? f.w.patchTransfer(f.id, itemId, { linkage }) : f.w.addTransfer(f.id, f.body(linkage)),
  );

  expect(error).toMatchObject({ code: 'VALIDATION_FAILED', details: { reason: NOT_HELD.reason } });
});
