/**
 * BE-11e-2 第 2 轮 P2-1（§5.7 / §6.3 “带编”）：带编执行按生效日 E 选编制对象，写权校验也必须按同一批对象与字段计划，
 * 不能按请求当天（方案在请求日停用、E 前恢复启用时，请求日什么都不判，执行组却以系统身份写 localCapacity）。权限仍按请求时判。
 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { sql, withTenant } from '@italent/db';
import { transferWorld } from './AC-OA-11cb-support.js';

const testDb = useTestDb();

/** 方案 v2（9-01）停用、v3（10-20）恢复：请求日 10-01 方案停用，生效日 11-01 启用。 */
async function disabledOnRequestDay(label: string) {
  const w = await transferWorld(testDb().db, label);
  const parentId = await w.org('ZZ_编制上级', w.tenant.id);
  const targetId = await w.org('ZZ_编制目标', parentId);
  const post = async (path: string, body: object) => {
    const res = await w.call('POST', `/api/tenant/${path}`, { ifMatch: 0, body });
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json()) as { id: string };
  };
  const scheme = await post('establishment/schemes', {
    name: 'ZZ_编制方案',
    periodType: 'annual',
    maintenanceMode: 'both',
    startDate: '2026-01-01',
  });
  const make = (orgId: string, localCapacity: number, inclusiveCapacity: number) =>
    post('establishment/capacities', {
      orgId,
      schemeId: scheme.id,
      periodStart: '2026-01-01',
      effectiveDate: '2026-01-01',
      localCapacity,
      inclusiveCapacity,
      strictControl: false,
    });
  await make(w.a, 1, 2);
  await make(parentId, 2, 12);
  await make(targetId, 0, 10);
  await withTenant(w.db, w.tenant.id, async (tx) => {
    for (const [no, enabled, start] of [
      [2, false, '2026-09-01'],
      [3, true, '2026-10-20'],
    ] as const)
      await tx.execute(sql`INSERT INTO establishment_scheme_versions
        (tenant_id, scheme_id, version_no, code, name, cycle, maintenance_mode, start_month, subdivision,
         unmatched_policy, enabled, start_date)
        SELECT tenant_id, scheme_id, ${no}, code, name, cycle, maintenance_mode, start_month, subdivision,
          unmatched_policy, ${enabled}, ${start}::date
        FROM establishment_scheme_versions WHERE tenant_id=${w.tenant.id} AND scheme_id=${scheme.id} AND version_no=1`);
  });
  const mover = await w.staff(w.a);
  const view = await w.created(w.headBody({ adjustmentRange: [w.a, targetId] }));
  await w.transfer(view.id, w.transferBody(mover, { orgId: targetId }, { withEstablishment: true }));
  return { w, view };
}

it('P2-1 方案请求日停用、E 前恢复：E 要写 localCapacity，缺字段权整单拒绝；有权成功', async () => {
  const denied = await disabledOnRequestDay('e2r2-carried-auth-denied');
  denied.w.access.deniedFields.add('localCapacity');
  const res = await denied.w.submit(denied.view.id);
  expect(res.status, await res.clone().text()).toBe(403);
  const granted = await disabledOnRequestDay('e2r2-carried-auth-granted');
  const ok = await granted.w.submit(granted.view.id);
  expect(ok.status, await ok.clone().text()).toBe(200);
});
