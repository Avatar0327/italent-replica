/**
 * BE-11e-2 审批编辑职位批量授权（DEC-1152 / DEC-1159）：
 * ① 职位明细整批先做纯载荷校验，再统一折叠“不存在 / 范围外”，最后才判写权，范围外真实行与陌生 ID 的整份响应逐字相同；
 * ② 职位的新侧按本次候选的组织行判可达（同批把锚点组织改到无职位权限的 B，不得仍按旧上级通过）。
 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { oaNodes } from './AC-OA-approval-support.js';
import { estWorld } from './AC-OA-11e-support.js';
import { BASE, only } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

async function positionWorld(label: string) {
  const nodes = oaNodes([{ editableFields: ['positionItems.name', 'orgItems.parentOrgId'] }]);
  const w = await estWorld(testDb().db, label, {}, { nodes });
  const orgOf = async (parent: string) =>
    (await w.item(w.view.id, newOrg(parent, { code: `POS-${randomUUID()}` }))).items[0]!.id;
  const addPosition = async (to: { orgId: string } | { orgItemId: string }) => {
    const res = await w.call('POST', `${BASE}/${w.view.id}/position-items`, {
      ifMatch: (await w.stored(w.view.id))!.revision,
      body: { adjustType: 1, name: '合成职位', postId: w.post.id, ...to },
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { items: { id: string }[] }).items[0]!.id;
  };
  const names = () =>
    w.inTenant(async (tx) =>
      resultRows<{ id: string; name: string; org_id: string | null; org_item_id: string | null }>(
        await tx.execute(sql`SELECT id, name, org_id, org_item_id FROM org_adjustment_position_items
          WHERE adjustment_id = ${w.view.id} ORDER BY seq`),
      ),
    );
  const orgParents = () =>
    w.inTenant(async (tx) =>
      resultRows<{ id: string; parent_org_id: string | null }>(
        await tx.execute(sql`SELECT id, parent_org_id FROM org_adjustment_org_items
          WHERE adjustment_id = ${w.view.id} ORDER BY seq`),
      ),
    );
  const edit = async (fields: Record<string, unknown>) => {
    const res = await w.act(w.view.id, w.hrbp, 'edit', { fields });
    // 逐字比较响应原文，仅把每次不同的 UUID 换成占位（状态码、错误码、字段文案全保留）
    return { status: res.status, text: (await res.text()).replace(UUID, '<id>') };
  };
  return { w, orgOf, addPosition, names, orgParents, edit };
}

it.each([
  ['B 无职位权限 → 整批拒绝，组织与职位都不变', false],
  ['B 有职位权限 → 整批成功，组织与职位一起落库', true],
])('DEC-1159 同批改锚点组织上级并改职位名：%s', async (_title, allowed) => {
  const { w, orgOf, addPosition, names, orgParents, edit } = await positionWorld(`e2-new-side-${allowed}`);
  const x = await orgOf(w.a);
  const positionId = await addPosition({ orgItemId: x });
  await w.submitted(w.view.id);
  w.access.position = allowed ? only(w.a, w.b, w.view.approvalSubjectOrgId) : only(w.a, w.view.approvalSubjectOrgId);
  const before = { names: await names(), parents: await orgParents() };
  const res = await edit({
    'orgItems.parentOrgId': [{ itemId: x, value: w.b }],
    'positionItems.name': [{ itemId: positionId, value: 'E2-改名' }],
  });
  if (allowed) {
    expect(res.status, res.text).toBe(200);
    expect((await names()).find((row) => row.id === positionId)?.name).toBe('E2-改名');
    expect((await orgParents()).find((row) => row.id === x)?.parent_org_id).toBe(w.b);
    return;
  }
  expect(res.status, res.text).toBe(400);
  expect({ names: await names(), parents: await orgParents() }).toEqual(before);
});

/** 批里一行可达职位 + 第二行（范围外真实行 / 陌生 ID）：返回响应原文。 */
async function pairedBatch(label: string, second: 'hidden' | 'stranger', denyWrite: boolean) {
  const { w, orgOf, addPosition, edit } = await positionWorld(label);
  const reachable = await addPosition({ orgId: w.a });
  const hiddenOrg = await orgOf(w.b);
  const hidden = await addPosition({ orgItemId: hiddenOrg });
  await w.submitted(w.view.id);
  w.access.position = only(w.a, w.view.approvalSubjectOrgId);
  if (denyWrite) w.access.deniedFields.add('startDate');
  return edit({
    'positionItems.name': [
      { itemId: reachable, value: 'E2-甲' },
      { itemId: second === 'hidden' ? hidden : randomUUID(), value: 'E2-乙' },
    ],
  });
}

it.each([true, false])('DEC-1152 批里第二行：范围外真实行与陌生 ID 的整份响应相同（无写权=%s）', async (denyWrite) => {
  const hidden = await pairedBatch(`e2-fold-hidden-${denyWrite}`, 'hidden', denyWrite);
  const stranger = await pairedBatch(`e2-fold-stranger-${denyWrite}`, 'stranger', denyWrite);
  expect(hidden.status, hidden.text).toBe(400);
  expect(hidden).toEqual(stranger);
});

it('DEC-1152 对照：批里全是可达职位且有写权 → 200；无写权 → 403', async () => {
  for (const denyWrite of [false, true]) {
    const { w, addPosition, edit } = await positionWorld(`e2-control-${denyWrite}`);
    const first = await addPosition({ orgId: w.a });
    await w.submitted(w.view.id);
    w.access.position = only(w.a, w.view.approvalSubjectOrgId);
    if (denyWrite) w.access.deniedFields.add('startDate');
    const res = await edit({ 'positionItems.name': [{ itemId: first, value: 'E2-对照' }] });
    expect(res.status, res.text).toBe(denyWrite ? 403 : 200);
  }
});

it('DEC-1152 纯载荷校验先于行查找：首行陌生 ID 与首行真实行，第二行载荷非法 → 同一响应', async () => {
  const run = async (label: string, firstReal: boolean) => {
    const { w, addPosition, edit } = await positionWorld(label);
    const real = await addPosition({ orgId: w.a });
    await w.submitted(w.view.id);
    return edit({
      'positionItems.name': [
        { itemId: firstReal ? real : randomUUID(), value: 'E2-甲' },
        { itemId: randomUUID(), value: 123 },
      ],
    });
  };
  const [stranger, real] = [await run('e2-payload-stranger', false), await run('e2-payload-real', true)];
  expect(stranger.status, stranger.text).toBe(400);
  expect(stranger).toEqual(real);
});
