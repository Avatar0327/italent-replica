/**
 * BE-11e-2 第 3 轮 P2-8（§5.7 / §5.8 E3）：提交、同意、执行共用“实际生效的组织树 + 实际执行分支”确定写入对象。
 * - 同单先换上级再带编调动：调出侧无编制回退到祖先时，按换上级之后的树找祖先（执行时换上级已先落地）；
 * - 同日入职就地改：走原地改分支，不写编制，两侧对象都不进计划；
 * - 带编同意 / 执行的 E3 用例；普通增减编执行在组首写前调用共用检查。
 */
import { sql } from '@italent/db';
import { findCurrentRecord } from '../../apps/api/src/modules/employment/read-model.js';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { EST, estWorld } from './AC-OA-11e-support.js';
import { E } from './AC-OA-exec-support.js';
import { transferWorld, type TransferWorld } from './AC-OA-11cb-support.js';
import { expectError } from './AC-OA-head-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const FUTURE = '2026-12-01';
type Caller = { call: (m: string, p: string, o?: object) => Promise<Response> };

/** 给编制对象在生效日之后追加一版（外部在审批期间改了编制）。 */
async function addLater(w: Caller, id: string) {
  const detail = (await (await w.call('GET', `${EST}/capacities/${id}?asOf=2026-11-01`)).json()) as {
    revision: number;
    localCapacity: number;
    inclusiveCapacity: number;
  };
  const res = await w.call('PATCH', `${EST}/capacities/${id}`, {
    ifMatch: detail.revision,
    body: { effectiveDate: FUTURE, localCapacity: detail.localCapacity, inclusiveCapacity: detail.inclusiveCapacity },
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

async function schemeOf(w: TransferWorld) {
  const post = async (path: string, body: object) => {
    const res = await w.call('POST', `/api/tenant/${path}`, { ifMatch: 0, body });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const scheme = await post('establishment/schemes', {
    name: 'ZZ_编制方案',
    periodType: 'annual',
    maintenanceMode: 'both',
    startDate: '2026-01-01',
  });
  return (orgId: string, localCapacity: number, inclusiveCapacity: number) =>
    post('establishment/capacities', {
      orgId,
      schemeId: scheme,
      periodStart: '2026-01-01',
      effectiveDate: '2026-01-01',
      localCapacity,
      inclusiveCapacity,
      strictControl: false,
    });
}

/**
 * 换上级世界：无编制的来源部门 source 现挂在 oldParent 下，本单把它换到 newParent 下，再把一人带编调到 target。
 * 三个有编制的组织：oldParent、newParent、target。
 */
async function reparentWorld(label: string) {
  const w = await transferWorld(testDb().db, label);
  const make = await schemeOf(w);
  const oldParentId = await w.org('ZZ_原上级', w.tenant.id);
  const newParentId = await w.org('ZZ_新上级', w.tenant.id);
  const targetId = await w.org('ZZ_调入部门', w.tenant.id);
  const sourceId = await w.org('ZZ_无编制来源', oldParentId);
  const objects = {
    oldParent: await make(oldParentId, 2, 12),
    newParent: await make(newParentId, 2, 12),
    target: await make(targetId, 0, 10),
  };
  const mover = await w.staff(sourceId);
  const view = await w.created(w.headBody({ adjustmentRange: [sourceId, oldParentId, newParentId, targetId] }));
  const moved = await w.item(view.id, {
    entry: 'detail.change',
    adjustType: 2,
    targetOrgId: sourceId,
    parent: { orgId: newParentId },
    addEmployment: false,
  });
  expect(moved.items.length).toBeGreaterThan(0);
  await w.transfer(view.id, w.transferBody(mover, { orgId: targetId }, { withEstablishment: true }));
  return { w, view, objects, sourceId };
}

it('P2-8 同单先换上级再带编调动（提交）：原上级有后续版本不拦，新上级有后续版本才 409', async () => {
  const old = await reparentWorld('e2r3-tree-old-later');
  await addLater(old.w, old.objects.oldParent);
  const ok = await old.w.submit(old.view.id);
  expect(ok.status, await ok.clone().text()).toBe(200);
  const fresh = await reparentWorld('e2r3-tree-new-later');
  await addLater(fresh.w, fresh.objects.newParent);
  await expectError(await fresh.w.submit(fresh.view.id), 409, 'EST_FUTURE_VERSION_EXISTS');
});

async function approveAll(w: TransferWorld, id: string) {
  await w.submitted(id);
  await w.acted(id, w.hrbp, 'approve');
  await w.acted(id, w.head, 'approve');
}

async function transferOutcome(w: TransferWorld, id: string) {
  const [row] = await w.transferRows(id);
  return { result: row!.execution_result, reason: row!.execution_reason, business: row!.created_business_id };
}

it('P2-8 同单先换上级再带编调动（执行）：审批后原上级出现后续版本仍执行成功；新上级出现后续版本整组失败', async () => {
  const old = await reparentWorld('e2r3-tree-run-old');
  await approveAll(old.w, old.view.id);
  await addLater(old.w, old.objects.oldParent);
  expect((await old.w.run()).completed).toEqual([old.view.id]);
  expect(await transferOutcome(old.w, old.view.id)).toMatchObject({ result: 1 });
  const fresh = await reparentWorld('e2r3-tree-run-new');
  await approveAll(fresh.w, fresh.view.id);
  await addLater(fresh.w, fresh.objects.newParent);
  expect((await fresh.w.run()).completed).toEqual([fresh.view.id]);
  expect(await transferOutcome(fresh.w, fresh.view.id)).toEqual({
    result: 2,
    reason: 'EST_FUTURE_VERSION_EXISTS',
    business: null,
  });
});

/** 带编调动世界：来源 source、目标 target 各有编制；mover 可选在生效日当天入职（同日入职走原地改，不写编制）。 */
async function carriedWorld(label: string, sameDay: boolean) {
  const w = await transferWorld(testDb().db, label);
  const make = await schemeOf(w);
  const sourceId = await w.org('ZZ_调出部门', w.tenant.id);
  const targetId = await w.org('ZZ_调入部门', w.tenant.id);
  const objects = { source: await make(sourceId, 3, 13), target: await make(targetId, 0, 10) };
  const mover = sameDay ? await w.staffHiredOnEffectiveDate(sourceId) : await w.staff(sourceId);
  const view = await w.created(w.headBody({ adjustmentRange: [sourceId, targetId] }));
  await w.transfer(view.id, w.transferBody(mover, { orgId: targetId }, { withEstablishment: true }));
  return { w, view, objects, mover, targetId };
}

it('P2-8 同日入职就地改不写编制：两侧对象有后续版本仍可提交；对照非同日入职提交 409', async () => {
  const same = await carriedWorld('e2r3-same-day-submit', true);
  await addLater(same.w, same.objects.source);
  await addLater(same.w, same.objects.target);
  const ok = await same.w.submit(same.view.id);
  expect(ok.status, await ok.clone().text()).toBe(200);
  const plain = await carriedWorld('e2r3-same-day-contrast', false);
  await addLater(plain.w, plain.objects.target);
  await expectError(await plain.w.submit(plain.view.id), 409, 'EST_FUTURE_VERSION_EXISTS');
});

it('P2-8 同日入职就地改（执行）：审批后两侧出现后续版本仍执行成功，原地改到目标部门', async () => {
  const same = await carriedWorld('e2r3-same-day-run', true);
  await approveAll(same.w, same.view.id);
  await addLater(same.w, same.objects.source);
  await addLater(same.w, same.objects.target);
  expect((await same.w.run()).completed).toEqual([same.view.id]);
  expect(await transferOutcome(same.w, same.view.id)).toMatchObject({ result: 1 });
  const record = await same.w.inTenant((tx) => findCurrentRecord(tx, same.w.tenant.id, same.mover, E));
  expect(record).toMatchObject({ kind: 'hire', fields: { departmentId: same.targetId } });
});

it('P2-8 带编同意 E3：提交后调入侧出现后续版本 → 同意 409；执行 E3：审批后出现 → 整组失败、不写任职', async () => {
  const consent = await carriedWorld('e2r3-carried-consent', false);
  await consent.w.submitted(consent.view.id);
  await addLater(consent.w, consent.objects.target);
  await expectError(await consent.w.act(consent.view.id, consent.w.hrbp, 'approve'), 409, 'EST_FUTURE_VERSION_EXISTS');
  const run = await carriedWorld('e2r3-carried-run', false);
  await approveAll(run.w, run.view.id);
  await addLater(run.w, run.objects.source);
  expect((await run.w.run()).completed).toEqual([run.view.id]);
  expect(await transferOutcome(run.w, run.view.id)).toEqual({
    result: 2,
    reason: 'EST_FUTURE_VERSION_EXISTS',
    business: null,
  });
});

it('P2-8 普通增减编执行：审批后对象出现后续版本 → 组首写前共用检查拒绝（EST_FUTURE_VERSION_EXISTS），不写版本', async () => {
  const w = await estWorld(testDb().db, 'e2r3-adjust-run-later');
  const { id } = await w.capacity(w.a, 5);
  const row = await w.estAdd({ operation: 2, orgId: w.a, delta: 1 });
  await w.approve();
  await addLater(w, id);
  const versions = () =>
    w.inTenant(async (tx) =>
      resultRows<{ start_date: string }>(
        await tx.execute(sql`SELECT start_date::text FROM establishment_versions
          WHERE object_id = ${id}::uuid ORDER BY start_date, version_no`),
      ),
    );
  const marks = await versions();
  expect((await w.run()).completed).toEqual([w.view.id]);
  const [outcome] = await w.inTenant(async (tx) =>
    resultRows<{ execution_result: number; execution_reason: string | null }>(
      await tx.execute(sql`SELECT execution_result, execution_reason FROM org_adjustment_establishment_items
        WHERE id = ${row}::uuid`),
    ),
  );
  expect(outcome).toEqual({ execution_result: 2, execution_reason: 'EST_FUTURE_VERSION_EXISTS' });
  expect(await versions()).toEqual(marks);
});
