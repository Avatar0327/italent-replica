import { runEmploymentActivations } from '@italent/api';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { findCurrentRecord } from '../../apps/api/src/modules/employment/read-model.js';
import { transferWorld } from './AC-OA-11cb-support.js';
import { E } from './AC-OA-exec-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { cmd } from './support/tenant-api.js';

const database = useTestDb();
const ON_DATE = `${E}T12:00:00Z`;

async function fixture(label: string, targetCapacity: number) {
  const { db } = database();
  const w = await transferWorld(db, label);
  const post = async (path: string, body: object) => {
    const response = await w.call('POST', `/api/tenant/establishment/${path}`, { ifMatch: 0, body });
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as { id: string };
  };
  const scheme = await post('schemes', {
    name: '合成严格控编方案',
    periodType: 'annual',
    maintenanceMode: 'both',
    startDate: '2026-01-01',
    occupancyRanges: [{ employmentType: 'internal' }],
  });
  for (const [orgId, capacity] of [
    [w.a, 5],
    [w.b, targetCapacity],
  ] as const)
    await post('capacities', {
      orgId,
      schemeId: scheme.id,
      periodStart: '2026-01-01',
      effectiveDate: '2026-01-01',
      localCapacity: capacity,
      inclusiveCapacity: capacity,
      strictControl: true,
    });

  const mover = await w.staffHiredOnEffectiveDate(w.a);
  await w.staffHiredOnEffectiveDate(w.b);
  const record = () => w.inTenant((tx) => findCurrentRecord(tx, w.tenant.id, mover, E));
  const initial = (await record())!;
  const view = await w.created(w.headBody({ adjustmentRange: [w.a, w.b] }));
  await w.transfer(
    view.id,
    w.transferBody(
      mover,
      { orgId: w.b },
      {
        withEstablishment: true,
        linkage: { adjustSalary: true },
      },
    ),
  );
  await w.submitted(view.id);
  await w.acted(view.id, w.hrbp, 'approve');
  await w.acted(view.id, w.head, 'approve');

  const capacities = () =>
    w.inTenant(async (tx) =>
      resultRows(
        await tx.execute(sql`SELECT o.org_id, v.id, v.version_no, v.local_capacity, v.inclusive_capacity
      FROM establishment_objects o JOIN establishment_versions v ON v.tenant_id=o.tenant_id AND v.object_id=o.id
      WHERE o.scheme_id=${scheme.id} ORDER BY o.org_id, v.version_no`),
      ),
    );
  const allocations = () =>
    w.inTenant(async (tx) =>
      resultRows(await tx.execute(sql`SELECT * FROM transfer_establishment_allocations ORDER BY id`)),
    );
  const snapshots = () =>
    w.inTenant(async (tx) =>
      resultRows(
        await tx.execute(sql`SELECT id, department_id FROM employment_payload_versions WHERE business_id=${initial.id}
      AND is_record_snapshot ORDER BY version_no`),
      ),
    );
  const linkage = () =>
    w.inTenant(async (tx) =>
      resultRows(await tx.execute(sql`SELECT id FROM transfer_linkage_versions WHERE business_id=${initial.id}`)),
    );
  return { w, view, initial, record, capacities, allocations, snapshots, linkage };
}

it.each(['即时', '未来'])('AC-OA-21 %s同日就地改勾带编：两侧容量版本与分配原样', async (mode) => {
  const f = await fixture('f601-capacity', 5);
  const before = await f.capacities();
  const allocations = await f.allocations();
  expect(before).toHaveLength(2);
  expect(allocations).toEqual([]);
  if (mode === '即时') f.w.setNow(ON_DATE);
  expect((await f.w.run()).completed).toEqual([f.view.id]);
  expect(await f.w.transferRows(f.view.id)).toMatchObject([{ execution_result: 1, created_business_id: null }]);
  expect(await f.record()).toMatchObject({ id: f.initial.id, kind: 'hire', fields: { departmentId: f.w.b } });
  expect(await f.snapshots()).toEqual([{ id: expect.any(String), department_id: f.w.b }]);
  expect(await f.capacities(), '同日带编只读占编，两侧容量版本应保持不变').toEqual(before);
  expect(await f.allocations()).toEqual(allocations);

  if (mode === '未来') {
    const run = await runEmploymentActivations(
      database().db,
      cmd(),
      { tenantId: f.w.tenant.id },
      {
        clock: () => new Date(ON_DATE),
      },
    );
    expect(run.runs[0]).toMatchObject({ activated: [f.initial.id], failed: [], errors: [] });
    expect(await f.capacities()).toEqual(before);
    expect(await f.allocations()).toEqual(allocations);
  }
});

it('AC-OA-21 同日带编不能用加编抵消目标超编，整组失败且不写快照或计划', async () => {
  const f = await fixture('f601-capacity-full', 1);
  const before = await f.capacities();
  const allocations = await f.allocations();
  expect((await f.w.run()).completed).toEqual([f.view.id]);
  expect(await f.w.transferRows(f.view.id)).toMatchObject([
    { execution_result: 2, execution_reason: 'ESTABLISHMENT_EXCEEDED', created_business_id: null },
  ]);
  expect(await f.record()).toEqual(f.initial);
  expect(await f.snapshots()).toEqual([]);
  expect(await f.linkage()).toEqual([]);
  expect(await f.capacities()).toEqual(before);
  expect(await f.allocations()).toEqual(allocations);
});
