import { withLoginEmail } from './AC-EMP-support.js';
import { runEmploymentActivations } from '@italent/api';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { findCurrentRecord } from '../../apps/api/src/modules/employment/read-model.js';
import { transferWorld, type TransferWorld } from './AC-OA-11cb-support.js';
import { E } from './AC-OA-exec-support.js';
import { BASE, expectError, only, onlyPeople } from './AC-OA-head-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { cmd } from './support/tenant-api.js';

const testDb = useTestDb();
const TODAY = '2026-10-01T12:00:00Z';
const DUE = `${E}T12:00:00Z`;

async function approve(w: TransferWorld, employeeId: string, linkage?: Record<string, unknown>, departmentId = w.b) {
  const view = await w.created(w.headBody({ adjustmentRange: [w.a, w.b] }));
  const response = await w.addTransfer(view.id, w.transferBody(employeeId, { orgId: departmentId }, { linkage }));
  expect(response.status, await response.clone().text()).toBe(201);
  const { items } = (await response.json()) as { items: { id: string }[] };
  await w.submitted(view.id);
  await w.acted(view.id, w.hrbp, 'approve');
  await w.acted(view.id, w.head, 'approve');
  return { id: view.id, itemId: items[0]!.id };
}

const schedule = async (w: TransferWorld, at: string) =>
  (
    await runEmploymentActivations(testDb().db, cmd(), { tenantId: w.tenant.id }, { clock: () => new Date(at) })
  ).runs.flatMap((run) => ({ activated: run.activated, failed: run.failed }));

const current = (w: TransferWorld, id: string, date = E) =>
  w.inTenant((tx) => findCurrentRecord(tx, w.tenant.id, id, date));

async function consequences(w: TransferWorld, id: string) {
  return w.inTenant(
    async (tx) =>
      resultRows<Record<string, unknown>>(
        await tx.execute(sql`SELECT
        (SELECT count(*)::int FROM transfer_linkage_runs WHERE business_id=${id}) AS runs,
        (SELECT count(*)::int FROM transfer_on_trials WHERE business_id=${id}) AS trials,
        (SELECT count(*)::int FROM transfer_linkage_items WHERE business_id=${id}) AS items,
        (SELECT count(*)::int FROM employment_outbox WHERE business_id=${id}
          AND event_type='transfer.linkage.salary_reminder') AS reminders,
        (SELECT count(*)::int FROM employment_outbox WHERE business_id=${id}
          AND event_type='employment.org-adjustment.linkage.pending') AS pending,
        (SELECT count(*)::int FROM employment_payload_versions WHERE business_id=${id}
          AND is_record_snapshot) AS snapshots`),
      )[0]!,
  );
}

async function details(w: TransferWorld, id: string) {
  const response = await w.call('GET', `${BASE}/${id}/items/transfer`);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as { items: Record<string, unknown>[] };
}

it.each([
  ['立即', DUE, 0],
  ['未来到期', TODAY, 1],
])('AC-OA-21 %s执行：共用入职业务与快照身份，合同、试岗和调薪只执行一次', async (_label, executionTime, pending) => {
  const w = await transferWorld(testDb().db, `f601-schedule-${pending}`);
  const mover = await w.staffHiredOnEffectiveDate(w.a);
  const ordinaryHire = await w.staffHiredOnEffectiveDate(w.a);
  const hire = (await current(w, mover))!;
  const ordinary = (await current(w, ordinaryHire))!;
  const contractId = await w.contractOf(mover);
  const adjustment = await approve(w, mover, {
    adjustSalary: true,
    onTrial: { months: 3 },
    contract: { targetId: contractId, fields: { endDate: '2029-01-01' } },
  });
  w.setNow(executionTime);
  if (pending) {
    await expect(
      w.run({
        hooks: {
          afterGroup: () => {
            throw new Error('合成中断：组已提交，申请单未收尾');
          },
        },
      }),
    ).rejects.toThrow('组已提交，申请单未收尾');
    w.advance();
  }
  expect((await w.run()).completed).toEqual([adjustment.id]);

  const [row] = await w.transferRows(adjustment.id);
  expect(row).toMatchObject({ exec_phase: 2, execution_result: 1, created_business_id: null });
  expect(await w.records(mover)).toHaveLength(1);
  expect(await current(w, mover)).toMatchObject({ id: hire.id, kind: 'hire', fields: { departmentId: w.b } });
  const persisted = await w.inTenant(async (tx) =>
    resultRows<Record<string, unknown>>(
      await tx.execute(sql`SELECT t.in_place_business_id, t.linkage_version_id, l.command_id,
          p.department_id AS original_department, l.employee_id,
          (SELECT count(*)::int FROM transfer_requests WHERE business_id=${hire.id}) AS transfer_requests,
          (SELECT count(*)::int FROM audit_events WHERE action='org-adjustment.item.in-place'
            AND after->>'trigger'=${`org-adjustment:${adjustment.id}`}
            AND after->>'itemId'=${adjustment.itemId}) AS audits
          FROM org_adjustment_transfer_items t
          JOIN transfer_linkage_versions l ON l.tenant_id=t.tenant_id AND l.id=t.linkage_version_id
          JOIN employment_payload_versions p ON p.tenant_id=t.tenant_id AND p.business_id=t.in_place_business_id
            AND NOT p.is_record_snapshot WHERE t.id=${adjustment.itemId}`),
    ),
  );
  expect(persisted).toEqual([
    expect.objectContaining({
      in_place_business_id: hire.id,
      linkage_version_id: expect.any(String),
      command_id: `org-adjustment:${adjustment.id}:${adjustment.itemId}`,
      original_department: w.a,
      employee_id: mover,
      transfer_requests: 0,
      audits: 1,
    }),
  ]);
  if (pending) {
    expect(await current(w, mover, TODAY.slice(0, 10))).toBeNull();
    expect(await consequences(w, hire.id)).toEqual({
      runs: 0,
      trials: 0,
      items: 0,
      reminders: 0,
      pending: 1,
      snapshots: 1,
    });
    expect(await w.contractChanges(mover)).toEqual([]);
    expect((await details(w, adjustment.id)).items[0]).toMatchObject({
      sameDay: true,
      executionResult: 1,
      linkageStatus: { status: 'pending' },
    });
    expect((await schedule(w, TODAY)).flatMap((run) => run.activated)).toEqual([]);
  }

  const due = await schedule(w, DUE);
  expect(due.flatMap((run) => run.activated)).toEqual(pending ? [hire.id] : []);
  expect(due.flatMap((run) => run.failed)).toEqual([]);
  expect(await consequences(w, ordinary.id)).toMatchObject({ runs: 0, pending: 0 });
  expect((await schedule(w, DUE)).flatMap((run) => run.activated)).toEqual([]);
  expect(await consequences(w, hire.id)).toEqual({
    runs: 1,
    trials: 1,
    items: 0,
    reminders: 1,
    pending,
    snapshots: 1,
  });
  expect(await w.contractChanges(mover)).toEqual([{ before: contractId, after: expect.any(String) }]);
  const [visible] = (await details(w, adjustment.id)).items;
  expect(visible).toMatchObject({ executionResult: 1, linkageStatus: { status: 'executed', failedItemCount: 0 } });
  expect(visible).not.toHaveProperty('inPlaceBusinessId');
  expect(visible).not.toHaveProperty('linkageVersionId');
  w.setNow(DUE);
  await expectError(
    await w.call('DELETE', `/api/tenant/employment/businesses/${hire.id}`, {
      ifMatch: (await current(w, mover))!.revision,
    }),
    409,
    'CONFLICT',
    'EMPLOYMENT_LINKED_CHANGES_EXIST',
  );
  w.access.employment = onlyPeople(w.a, ordinaryHire);
  const hidden = await w.call('GET', `${BASE}/${adjustment.id}/items/transfer`);
  expect(await hidden.text()).not.toContain('linkageStatus');
});

it('AC-OA-21 同一入职已有补齐计划：第二单组失败，保留原快照、计划和事件', async () => {
  const w = await transferWorld(testDb().db, 'f601-conflict');
  const mover = await w.staffHiredOnEffectiveDate(w.a);
  const original = (await current(w, mover))!;
  const first = await approve(w, mover, { adjustSalary: true });
  await w.run();
  const rows = await w.transferRows(first.id);
  expect(rows, JSON.stringify(rows)).toMatchObject([{ execution_result: 1 }]);

  w.advance(60_000);
  const second = await approve(w, mover, { onTrial: { months: 2 } }, w.a);
  await w.run();
  expect(await w.transferRows(second.id)).toMatchObject([
    { exec_phase: 2, execution_result: 2, execution_reason: 'SAME_DAY_LINKAGE_CONFLICT', created_business_id: null },
  ]);
  expect(await current(w, mover)).toMatchObject({ id: original.id, fields: { departmentId: w.b } });
  expect(await consequences(w, original.id)).toMatchObject({ snapshots: 1, pending: 1, runs: 0 });
});

it('AC-OA-21 两次无补齐项就地改：保留未提交的经理，前值来自各自上一个快照', async () => {
  const w = await transferWorld(testDb().db, 'f601-snapshots');
  const manager = await w.staff(w.a);
  const person = await w.employee('ZZ_同日带经理');
  const hired = await w.call('POST', `/api/tenant/employment/employees/${person.id}/businesses`, {
    ifMatch: person.revision,
    body: withLoginEmail(person.id, {
      kind: 'hire',
      mode: 'direct',
      effectiveDate: E,
      fields: { employType: 'internal', departmentId: w.a, directManagerId: manager },
    }),
  });
  expect(hired.status, await hired.clone().text()).toBe(201);
  w.access.deniedFields.add('directManagerId');
  w.access.deniedFields.add('transferItems.directManagerId');
  const first = await approve(w, person.id);
  expect((await w.run()).completed).toEqual([first.id]);

  w.advance();
  const second = await approve(w, person.id, undefined, w.a);
  expect((await details(w, second.id)).items[0]).toMatchObject({ sameDay: true, originalDepartmentId: w.b });
  expect((await w.run()).completed).toEqual([second.id]);
  expect(await current(w, person.id)).toMatchObject({ fields: { departmentId: w.a, directManagerId: manager } });
  expect((await details(w, first.id)).items[0]).toMatchObject({ originalDepartmentId: w.a, executionResult: 1 });
  const [next] = (await details(w, second.id)).items;
  expect(next).toMatchObject({ originalDepartmentId: w.b, executionResult: 1 });
  expect(next).not.toHaveProperty('linkageStatus');
  w.access.employment = only(w.a);
  expect((await details(w, second.id)).items).toEqual([]);
});

async function employeeRevision(w: TransferWorld, employeeId: string) {
  return w.inTenant(
    async (tx) =>
      resultRows<{ revision: number }>(
        await tx.execute(sql`SELECT revision FROM employment_employees WHERE id=${employeeId}`),
      )[0]!.revision,
  );
}

it('AC-OA-21 执行时现行任职改为调动：失败 BASELINE_CHANGED，不改写入职或再生成调动', async () => {
  const w = await transferWorld(testDb().db, 'f601-baseline');
  const mover = await w.staffHiredOnEffectiveDate(w.a);
  const hire = (await current(w, mover))!;
  const adjustment = await approve(w, mover, { adjustSalary: true });
  const changed = await w.call('POST', `/api/tenant/employment/employees/${mover}/businesses`, {
    ifMatch: await employeeRevision(w, mover),
    body: { kind: 'transfer', mode: 'direct', effectiveDate: E, fields: { departmentId: w.a, place: 'ZZ_外部调动' } },
  });
  expect(changed.status, await changed.clone().text()).toBe(201);
  await w.run();
  expect(await w.transferRows(adjustment.id)).toMatchObject([
    { exec_phase: 2, execution_result: 2, execution_reason: 'BASELINE_CHANGED', created_business_id: null },
  ]);
  expect(await consequences(w, hire.id)).toMatchObject({ snapshots: 0, pending: 0, runs: 0 });
  expect(await w.records(mover)).toHaveLength(2);
  expect(await current(w, mover)).toMatchObject({ kind: 'transfer', fields: { departmentId: w.a } });
});

it.each(['定时', 'HR 重试', '子项重试'])('AC-OA-17/21 下属 UUID < 本人：%s后职责转交并可安全重跑', async (mode) => {
  const failFirst = mode === 'HR 重试';
  const failItem = mode === '子项重试';
  const w = await transferWorld(testDb().db, 'f601-duty');
  const people = [await w.employee('ZZ_甲'), await w.employee('ZZ_乙')].sort((a, b) => a.id.localeCompare(b.id));
  const [subordinate, mover] = people as [(typeof people)[number], (typeof people)[number]];
  const receiver = await w.staff(w.b);
  await w.hire(subordinate.id, { departmentId: w.a });
  const createHire = await w.call('POST', `/api/tenant/employment/employees/${mover.id}/businesses`, {
    ifMatch: mover.revision,
    body: withLoginEmail(mover.id, {
      kind: 'hire',
      mode: 'direct',
      effectiveDate: E,
      fields: { employType: 'internal', departmentId: w.a },
    }),
  });
  expect(createHire.status, await createHire.clone().text()).toBe(201);
  const hire = (await current(w, mover.id))!;
  const subordinateRevision = await employeeRevision(w, subordinate.id);
  w.setNow(DUE);
  const changed = await w.call('POST', `/api/tenant/employment/employees/${subordinate.id}/businesses`, {
    ifMatch: subordinateRevision,
    body: {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: E,
      fields: { departmentId: w.a, directManagerId: mover.id },
    },
  });
  expect(changed.status, await changed.clone().text()).toBe(201);
  const before = (await current(w, subordinate.id))!;
  expect(before).toMatchObject({ kind: 'transfer', fields: { directManagerId: mover.id } });
  w.setNow(TODAY);
  const contractId = await w.contractOf(mover.id);
  const adjustment = await approve(w, mover.id, {
    contract: { targetId: contractId, fields: { endDate: '2029-01-01' } },
    dutyTransfer: { subordinates: [{ employeeId: subordinate.id, receiverId: receiver, relation: 'direct' }] },
  });
  await w.run();
  const rows = await w.transferRows(adjustment.id);
  expect(rows, JSON.stringify(rows)).toMatchObject([{ execution_result: 1 }]);
  expect(await consequences(w, hire.id)).toMatchObject({ runs: 0, items: 0 });

  const setContractDeleted = (deleted: boolean) =>
    w.inTenant((tx) => tx.execute(sql`UPDATE contract_records SET deleted=${deleted} WHERE id=${contractId}`));
  const subordinateManager = async (directManagerId: string | null) => {
    const record = (await current(w, subordinate.id))!;
    const res = await w.call('PATCH', `/api/tenant/employment/records/${record.id}`, {
      ifMatch: record.revision,
      body: { fields: { directManagerId } },
    });
    expect(res.status, await res.clone().text()).toBe(200);
  };
  if (failFirst) await setContractDeleted(true);
  if (failItem) {
    w.setNow(DUE);
    await subordinateManager(null);
  }
  const due = await schedule(w, DUE);
  if (failFirst) {
    expect(due.flatMap((run) => run.failed)).toEqual([hire.id]);
    expect(await consequences(w, hire.id)).toMatchObject({ runs: 0, items: 0, snapshots: 1 });
    expect(await current(w, subordinate.id)).toMatchObject({ fields: { directManagerId: mover.id } });
    expect((await details(w, adjustment.id)).items[0]).toMatchObject({
      executionResult: 1,
      linkageStatus: { status: 'failed', reason: 'RULE_REJECTED' },
    });
    w.setNow('2026-11-02T12:00:00Z');
    const todos = await w.call('GET', '/api/tenant/employment/activation-todos');
    expect(todos.status, await todos.clone().text()).toBe(200);
    expect(await todos.json()).toMatchObject({ items: [expect.objectContaining({ id: hire.id })] });
    await setContractDeleted(false);
    const revision = (await current(w, mover.id))!.revision;
    const retry = await w.call('POST', `/api/tenant/employment/businesses/${hire.id}/activation/retry`, {
      ifMatch: revision,
      body: {},
    });
    expect(retry.status, await retry.clone().text()).toBe(200);
    expect(await retry.json()).toMatchObject({ activation: { status: 'effective' } });
  } else {
    expect(due.flatMap((run) => run.activated)).toEqual([hire.id]);
  }
  if (failItem) {
    expect((await details(w, adjustment.id)).items[0]).toMatchObject({
      executionResult: 1,
      linkageStatus: { status: 'executed', failedItemCount: 1 },
    });
    await subordinateManager(mover.id);
    const retryItem = await w.inTenant(
      async (tx) =>
        resultRows<{ id: string; revision: number }>(
          await tx.execute(sql`SELECT id,revision FROM transfer_linkage_items WHERE business_id=${hire.id}`),
        )[0]!,
    );
    const retry = await w.call('POST', `/api/tenant/employment/transfers/linkage-items/${retryItem.id}/retry`, {
      ifMatch: retryItem.revision,
      body: {},
    });
    expect(retry.status, await retry.clone().text()).toBe(200);
    expect(await retry.json()).toMatchObject({ status: 'succeeded' });
    const [attempted] = await w.inTenant(async (tx) =>
      resultRows<{ attempt_count: number }>(
        await tx.execute(sql`SELECT attempt_count FROM transfer_linkage_items WHERE id=${retryItem.id}`),
      ),
    );
    expect(attempted?.attempt_count).toBe(2);
    expect((await details(w, adjustment.id)).items[0]).toMatchObject({
      executionResult: 1,
      linkageStatus: { status: 'executed', failedItemCount: 0 },
    });
  }
  const executedOn = failFirst ? '2026-11-02' : E;
  const transferred = await current(w, subordinate.id, executedOn);
  expect(transferred).toMatchObject({ id: before.id, fields: { directManagerId: receiver } });
  const items = () =>
    w.inTenant(async (tx) =>
      resultRows<Record<string, unknown>>(
        await tx.execute(
          sql`SELECT status, effective_date::text FROM transfer_linkage_items WHERE business_id=${hire.id}`,
        ),
      ),
    );
  expect(await items()).toEqual([{ status: 'succeeded', effective_date: executedOn }]);
  expect(await current(w, mover.id)).toMatchObject({ id: hire.id, effectiveDate: E });
  expect((await schedule(w, '2026-11-02T12:00:00Z')).flatMap((run) => run.activated)).toEqual([]);
  expect(await current(w, subordinate.id, executedOn)).toEqual(transferred);
  expect(await items()).toHaveLength(1);
  expect(await consequences(w, hire.id)).toMatchObject({ runs: 1, items: 1, snapshots: 1 });
});
