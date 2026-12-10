/**
 * BE-11e-2 第 3 轮 P2-3：职位锚点批查与职位详情同一口径——先取生效日时点最新版本，再判断是否失效
 * （job/read-model.ts loadJobObject）。最新版已失效时视为不存在，不回退到更早仍覆盖生效日的旧版本（旧组织）。
 * 场景：职位从 b 调到 a（a 版带失效日），申请人只有 a 的职位范围；草稿生效日移到 a 版失效之后，
 * 删除 / 改原先基线在 a 的职位明细不能被旧 b 版的锚点误拒为 404。来源查询与上级查询都覆盖。
 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { createJobObject } from '../../apps/api/src/modules/job/write-service.js';
import { estWorld } from './AC-OA-11e-support.js';
import { BASE, expectError, only } from './AC-OA-head-support.js';

const testDb = useTestDb();
const LATER = '2026-12-01';

/** 职位 2020 起在 b，2026-10-15 调到 a 且 a 版 2026-11-15 失效；单上（E=2026-11-01）一行按 `body` 引用它。 */
type World = Awaited<ReturnType<typeof estWorld>>;

async function scene(label: string, body: (positionId: string, w: World) => Record<string, unknown>) {
  const w = await estWorld(testDb().db, label);
  const moved = await w.inTenant((tx) =>
    createJobObject(tx, w.jobContext(), 'positions', {
      name: '调动过的职位',
      orgId: w.b,
      postId: w.post.id,
      startDate: '2020-01-01',
    } as never),
  );
  await w.editPosition(moved.id, { orgId: w.a, stopDate: '2026-11-15' });
  const made = await w.call('POST', `${BASE}/${w.view.id}/position-items`, {
    ifMatch: (await w.stored(w.view.id))!.revision,
    body: body(moved.id, w),
  });
  expect(made.status, await made.clone().text()).toBe(201);
  const rowId = ((await made.json()) as { items: { id: string }[] }).items[0]!.id;
  const later = await w.patch(w.view.id, { effectiveDate: LATER }, (await w.stored(w.view.id))!.revision);
  expect(later.status, await later.clone().text()).toBe(200);
  return { w, rowId };
}

async function removeWith(w: World, rowId: string) {
  return w.call('DELETE', `${BASE}/${w.view.id}/position-items/${rowId}`, {
    ifMatch: (await w.stored(w.view.id))!.revision,
  });
}

it('P2-3 来源查询：生效日移到 a 版失效后，只有 a 职位范围的申请人删改职位明细 → 200，不回退到旧 b 版锚点', async () => {
  const { w, rowId } = await scene('e2r3-asof-source', (id) => ({ adjustType: 2, targetPositionId: id, name: '改名' }));
  w.access.position = only(w.a);
  const res = await removeWith(w, rowId);
  expect(res.status, await res.clone().text()).toBe(200);
});

it('P2-3 对照：只有 b 职位范围 → 404（锚点是基线所在的 a，不是旧 b 版）', async () => {
  const { w, rowId } = await scene('e2r3-asof-source-b', (id) => ({
    adjustType: 2,
    targetPositionId: id,
    name: '改名',
  }));
  w.access.position = only(w.b);
  await expectError(await removeWith(w, rowId), 404, 'NOT_FOUND');
});

it('P2-3 上级查询：新增职位的上级是该职位，生效日移到 a 版失效后只有 a 范围 → 删除 200', async () => {
  const { w, rowId } = await scene('e2r3-asof-parent', (id, w) => ({
    adjustType: 1,
    name: '下级职位',
    postId: w.post.id,
    orgId: w.a,
    parentPositionId: id,
  }));
  w.access.position = only(w.a);
  const res = await removeWith(w, rowId);
  expect(res.status, await res.clone().text()).toBe(200);
});
