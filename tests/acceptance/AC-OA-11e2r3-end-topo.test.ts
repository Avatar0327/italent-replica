/**
 * BE-11e-2 第 3 轮 P2-9 / P3（§5.7 / §8.4 步骤④）：整支编制按组内真实父子关系自底向上结束。
 * - 父子 ID 确定性：同级建两个部门后把 UUID 大的挪到 UUID 小的下面，按 UUID 排序必然父在前；
 * - 第 64 层以下的父子：深度封顶后两者同深度，排序不得退回 UUID；
 * - endCapacity 结束日 as-of 两种对照：之后另有 ended 版本不算已结束；结束日当天已结束、之后又有新版本时幂等跳过。
 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { endCapacity } from '../../apps/api/src/modules/establishment/capacity-service.js';
import { estWorld, type EstWorld } from './AC-OA-11e-support.js';
import { E } from './AC-OA-exec-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();

/** 在 under 下建一对父子：先同级建两个部门，再把 UUID 大的挪到 UUID 小的下面（E 之前生效），父 UUID 必小于子。 */
async function orderedPair(w: EstWorld, under: string, label: string) {
  const ids = [await w.orgOn(`${label}甲`, under, '2020-01-01'), await w.orgOn(`${label}乙`, under, '2020-01-01')];
  const [parent, child] = ids.sort() as [string, string];
  const moved = await w.patchOrg(child, {
    effectiveDate: '2026-01-01',
    addEmployment: false,
    parents: { admin: { parentId: parent } },
  });
  expect(moved.status, await moved.clone().text()).toBe(200);
  return { parent, child };
}

/** 本单写下的编制结束审计，按写入顺序列出编制对象 ID：同一组事务内按插入语句的命令号 cmin 排（ctid 受空闲空间影响，不是插入序）。 */
async function endOrder(w: EstWorld) {
  const rows = await w.inTenant(async (tx) =>
    resultRows<{ object_id: string }>(
      await tx.execute(sql`SELECT object_id FROM audit_events
        WHERE action = 'establishment.capacity.end' ORDER BY cmin::text::bigint`),
    ),
  );
  return rows.map((row) => row.object_id);
}

async function stopAndRun(w: EstWorld, orgId: string) {
  expect((await w.addItem(w.view.id, w.stop(orgId))).status).toBe(201);
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
}

it('P3 浅层父子（父 UUID 小于子）：先写子的结束审计，再写父的', async () => {
  const w = await estWorld(testDb().db, 'e2r3-topo-shallow');
  const { parent, child } = await orderedPair(w, w.src, '浅层');
  const parentCap = await w.capacity(parent, 3, { inclusiveCapacity: 5 });
  const childCap = await w.capacity(child, 2);
  await stopAndRun(w, parent);
  expect(await endOrder(w)).toEqual([childCap.id, parentCap.id]);
});

it('P2-9 第 64 层以下的父子同被算成封顶深度：仍按真实父子先结束子，再结束父', async () => {
  const w = await estWorld(testDb().db, 'e2r3-topo-deep');
  let deepest = w.src;
  for (let level = 0; level < 64; level += 1) deepest = await w.orgOn(`深链${level}`, deepest, '2020-01-01');
  const { parent, child } = await orderedPair(w, deepest, '深层');
  const parentCap = await w.capacity(parent, 3, { inclusiveCapacity: 5 });
  const childCap = await w.capacity(child, 2);
  await stopAndRun(w, parent);
  expect(await endOrder(w)).toEqual([childCap.id, parentCap.id]);
});

/** 直接调结束写口：系统身份，revision 取对象当前值。 */
async function endAt(w: EstWorld, objectId: string, date: string) {
  return w.inTenant(async (tx) => {
    const [object] = resultRows<{ revision: number }>(
      await tx.execute(sql`SELECT revision FROM establishment_objects WHERE id = ${objectId}::uuid`),
    );
    const ctx = {
      tenantId: w.tenant.id,
      userId: null,
      timezone: 'Asia/Shanghai',
      now: new Date('2026-11-01T02:00:00.000Z'),
      commandId: `e2r3-end-${objectId}`,
      expectedRevision: object!.revision,
    };
    return endCapacity(tx, ctx, objectId, date).then(
      (saved) => ({ saved }),
      (error: { code?: string }) => ({ error: error.code }),
    );
  });
}

/** 在 V1 之后按（起始日, ended）追加版本，版本号顺延。 */
async function appendVersions(w: EstWorld, objectId: string, versions: readonly (readonly [string, boolean])[]) {
  for (const [index, [start, ended]] of versions.entries())
    await w.inTenant((tx) =>
      tx.execute(sql`INSERT INTO establishment_versions(tenant_id, object_id, version_no, start_date, local_capacity,
          inclusive_capacity, ended)
        SELECT tenant_id, object_id, ${index + 2}, ${start}::date, local_capacity, inclusive_capacity, ${ended}
        FROM establishment_versions WHERE object_id = ${objectId}::uuid AND version_no = 1`),
    );
}

it('P3 endCapacity as-of 对照一：结束日之后另有 ended 版本、结束日当天未结束 → 不当作已结束，报 E3', async () => {
  const w = await estWorld(testDb().db, 'e2r3-end-asof-later');
  const { id } = await w.capacity(w.sub, 2);
  await appendVersions(w, id, [['2026-12-01', true]]);
  expect(await endAt(w, id, E)).toEqual({ error: 'EST_FUTURE_VERSION_EXISTS' });
});

it('P3 endCapacity as-of 对照二：结束日当天已结束、之后又有未结束的新版本 → 幂等跳过，不写新版本', async () => {
  const w = await estWorld(testDb().db, 'e2r3-end-asof-ended');
  const { id } = await w.capacity(w.sub, 2);
  await appendVersions(w, id, [
    ['2026-10-01', true],
    ['2026-12-01', false],
  ]);
  expect(await endAt(w, id, E)).toEqual({ saved: null });
  expect((await w.versions([w.sub])).length).toBe(3);
});
