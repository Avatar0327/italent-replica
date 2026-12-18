/**
 * BE-11e-2 第 2 轮 P2-7（§5.7 / §5.8 E3）：提交 / 同意 / 执行组首写前共用同一份“实际写入编制对象 + 写入日”计划，
 * 不止停用整支：普通增减编与带编调动（调出侧含祖先回退、调入侧）的对象在 E 之后另有版本时，提交即 409，不等执行写口才失败。
 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld, EST } from './AC-OA-11e-support.js';
import { transferWorld } from './AC-OA-11cb-support.js';
import { expectError } from './AC-OA-head-support.js';

const testDb = useTestDb();
const FUTURE = '2026-12-01';

/** 给编制对象在生效日之后追加一版（外部在审批期间改了编制）。 */
async function addLater(w: { call: (m: string, p: string, o?: object) => Promise<Response> }, id: string, bump = 1) {
  const detail = (await (await w.call('GET', `${EST}/capacities/${id}?asOf=2026-11-01`)).json()) as {
    revision: number;
    localCapacity: number;
    inclusiveCapacity: number;
  };
  const res = await w.call('PATCH', `${EST}/capacities/${id}`, {
    ifMatch: detail.revision,
    body: {
      effectiveDate: FUTURE,
      localCapacity: detail.localCapacity,
      inclusiveCapacity: detail.inclusiveCapacity + bump,
    },
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

it('P2-7 普通增减编：对象在 E 之后另有版本 → 提交 409 EST_FUTURE_VERSION_EXISTS；无后续版本的对照提交成功', async () => {
  const later = await estWorld(testDb().db, 'e2r2-plan-adjust-later');
  const { id } = await later.capacity(later.a, 5);
  await later.estAdd({ operation: 2, orgId: later.a, delta: 1 });
  await addLater(later, id);
  await expectError(await later.submit(later.view.id), 409, 'EST_FUTURE_VERSION_EXISTS');
  const clean = await estWorld(testDb().db, 'e2r2-plan-adjust-clean');
  await clean.capacity(clean.a, 5);
  await clean.estAdd({ operation: 2, orgId: clean.a, delta: 1 });
  const ok = await clean.submit(clean.view.id);
  expect(ok.status, await ok.clone().text()).toBe(200);
});

/** 带编调动世界：调出 w.a、调入 target，上级 parent 有编制；返回各对象 ID 与提交入口。 */
async function carriedWorld(label: string, own: { source: boolean }) {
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
  const source = own.source ? await make(w.a, 1, 2) : undefined;
  const parent = await make(parentId, 2, 12);
  const target = await make(targetId, 0, 10);
  // 无自有编制的来源部门挂在有编制的上级之下，调出侧要回退到这个祖先（DEC-295②）
  const sourceId = own.source ? w.a : await w.org('ZZ_无编制来源', parentId);
  const mover = await w.staff(sourceId);
  const view = await w.created(w.headBody({ adjustmentRange: [sourceId, targetId] }));
  await w.transfer(view.id, w.transferBody(mover, { orgId: targetId }, { withEstablishment: true }));
  return { w, view, source, parent, target };
}

it('P2-7 带编调入侧：目标部门编制在 E 之后另有版本 → 提交 409；对照无后续版本提交成功', async () => {
  const hit = await carriedWorld('e2r2-plan-carried-target', { source: true });
  await addLater(hit.w, hit.target.id, -1);
  await expectError(await hit.w.submit(hit.view.id), 409, 'EST_FUTURE_VERSION_EXISTS');
  const clean = await carriedWorld('e2r2-plan-carried-clean', { source: true });
  const ok = await clean.w.submit(clean.view.id);
  expect(ok.status, await ok.clone().text()).toBe(200);
});

it('P2-7 带编调出侧：来源部门无编制时回退到最近有编制的祖先，祖先编制有后续版本 → 提交 409', async () => {
  const hit = await carriedWorld('e2r2-plan-carried-ancestor', { source: false });
  await addLater(hit.w, hit.parent.id);
  await expectError(await hit.w.submit(hit.view.id), 409, 'EST_FUTURE_VERSION_EXISTS');
});
