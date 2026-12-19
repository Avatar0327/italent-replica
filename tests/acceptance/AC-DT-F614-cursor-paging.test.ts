import './support/exit-gate-enforced.js';
import { lockTenantInitGateShared } from '../../apps/api/src/tenant-init-gate.js';
import { randomUUID } from 'node:crypto';
import {
  dutyTransferRecords,
  employmentBusinessObjects,
  employmentCycles,
  employmentEmployees,
  employmentPayloadVersions,
  employmentRecords,
  employmentStateEvents,
  employmentTimeline,
  exitRequests,
  sql,
  transferLinkageDuties,
  transferLinkageVersions,
  withTenant,
  type Db,
} from '@italent/db';
import { DUTY_TRANSFER_STATUS, EMPLOYEE_STATUS, ENTRY_STATUS } from '@italent/domain';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import { runDueMenuDutyTransfers } from '../../apps/api/src/modules/duty-transfer/scheduler.js';
import { runDueExitDutyTransfers } from '../../apps/api/src/modules/employment/exit-duty-due.js';
import { currentDuties } from '../../apps/api/src/modules/duty-transfer/duties.js';
import { findCurrentRecord } from '../../apps/api/src/modules/employment/read-model.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { createOrganization } from '../../apps/api/src/modules/org/write-service.js';
import * as transferLocks from '../../apps/api/src/modules/employment/transfer-locks.js';
import { seedTenantWithMember } from './support/tenant-api.js';

type PeopleWorld = Awaited<ReturnType<typeof pagingWorld>>;

const database = useTestDb();
const DUE = '2026-10-12';
const NOW = new Date(`${DUE}T02:00:00Z`);
// 4 + 4 + 1：末单必须跨过两个满页执行。
const PAGE_SIZE = 4;
const TOTAL = 2 * PAGE_SIZE + 1;
const BUSY = 2;
const result = (completed: number, skippedLocked = 0) => ({ completed, failed: 0, skippedLocked, errors: [] });

/** 调度直接从已批准单据开始，只需租户、操作人和一个在用部门。 */
async function pagingWorld(db: Db, label: string) {
  const { tenant, user } = await seedTenantWithMember(db, label);
  const department = await withTenant(db, tenant.id, async (tx) => {
    await lockTenantInitGateShared(tx, tenant.id);
    return createOrganization(
      tx,
      {
        tenantId: tenant.id,
        userId: user.id,
        rootName: tenant.name,
        timezone: tenant.timezone,
        now: NOW,
        commandId: randomUUID(),
        expectedRevision: 0,
      },
      { name: '合成转交部门', establishedOn: '2026-01-01', parents: { admin: { parentId: tenant.id } } },
    );
  });
  const sqlRows = <T>(statement: ReturnType<typeof sql>) =>
    withTenant(db, tenant.id, async (tx) => rowsOf<T>(await tx.execute(statement)));
  const managerOf = (employeeId: string) =>
    withTenant(
      db,
      tenant.id,
      async (tx) => (await findCurrentRecord(tx, tenant.id, employeeId, DUE))?.fields.directManagerId ?? null,
    );
  return { tenant, user, departmentId: department.id, sqlRows, managerOf };
}

/** 批量建入职版本链与下属关系，调度使用真实读模型、执行器和台账。 */
async function people(db: Db, world: PeopleWorld) {
  const tenantId = world.tenant.id;
  const entryDate = '2026-09-01';
  const person = (name: string, directManagerId: string | null) => ({
    employeeId: randomUUID(),
    staffId: randomUUID(),
    businessId: randomUUID(),
    payloadVersionId: randomUUID(),
    name,
    directManagerId,
  });
  const pairs = Array.from({ length: TOTAL }, (_, i) => {
    const holder = person(`合成转交人${i}`, null);
    return { holder, subordinate: person(`合成下属${i}`, holder.employeeId) };
  });
  const receiver = person('合成接收人', null);
  const rows = [receiver, ...pairs.flatMap(({ holder, subordinate }) => [holder, subordinate])];
  const employment = (row: (typeof rows)[number]) => ({
    tenantId,
    employeeId: row.employeeId,
    kind: 'hire',
    departmentId: world.departmentId,
    directManagerId: row.directManagerId,
    employeeStatus: EMPLOYEE_STATUS.probation,
    entryStatus: ENTRY_STATUS.normal,
    employType: 'internal',
  });
  await withTenant(db, tenantId, async (tx) => {
    await tx
      .insert(employmentEmployees)
      .values(rows.map(({ employeeId, name }) => ({ id: employeeId, tenantId, name })));
    await tx.insert(employmentCycles).values(
      rows.map(({ employeeId, staffId }) => ({
        id: staffId,
        tenantId,
        employeeId,
        entryDate,
        entryType: 'hire',
        employType: 'internal',
      })),
    );
    await tx
      .insert(employmentBusinessObjects)
      .values(rows.map(({ employeeId, businessId }) => ({ id: businessId, tenantId, employeeId })));
    await tx.insert(employmentPayloadVersions).values(
      rows.map((row) => ({
        ...employment(row),
        id: row.payloadVersionId,
        businessId: row.businessId,
        selectedStaffId: row.staffId,
        versionNo: 1,
        mode: 'direct',
        effectiveDate: entryDate,
        plannedEffectiveDate: entryDate,
        formId: 'standard',
      })),
    );
    await tx.insert(employmentStateEvents).values(
      rows.map(({ employeeId, businessId, payloadVersionId }) => ({
        tenantId,
        employeeId,
        businessId,
        payloadVersionId,
        state: 'effective',
        eventNo: 1,
        commandId: randomUUID(),
      })),
    );
    await tx.insert(employmentRecords).values(
      rows.map((row) => ({
        ...employment(row),
        id: row.businessId,
        payloadVersionId: row.payloadVersionId,
        staffId: row.staffId,
        entryDate,
        startDate: entryDate,
      })),
    );
    await tx.insert(employmentTimeline).values(
      rows.map(({ employeeId, businessId, staffId }) => ({
        tenantId,
        employeeId,
        recordId: businessId,
        staffId,
        startDate: entryDate,
        validDuring: `[${entryDate},)`,
      })),
    );
  });
  return pairs.map(({ holder, subordinate }) => ({
    employeeId: holder.employeeId,
    staffId: holder.staffId,
    subordinateId: subordinate.employeeId,
    receiverId: receiver.employeeId,
  }));
}

async function seedMenu(db: Db, world: PeopleWorld) {
  const { tenant, user } = world;
  const targets = (await people(db, world)).map((person) => ({ ...person, id: randomUUID() }));
  await withTenant(db, tenant.id, (tx) =>
    tx.insert(dutyTransferRecords).values(
      targets.map(({ id, employeeId, subordinateId, receiverId }) => ({
        id,
        tenantId: tenant.id,
        employeeId,
        subordinateId,
        receiverId,
        dutyType: 2,
        relation: 'direct',
        dutyDetails: '合成下属',
        transferDate: DUE,
        status: DUTY_TRANSFER_STATUS.unfinished,
        batchId: randomUUID(),
        operatorId: user.id,
      })),
    ),
  );
  return targets.sort((a, b) => a.employeeId.localeCompare(b.employeeId));
}

async function seedExits(db: Db, world: PeopleWorld) {
  const { tenant, user } = world;
  const tenantId = tenant.id;
  const targets = (await people(db, world)).map((person) => ({
    ...person,
    id: randomUUID(),
    payloadVersionId: randomUUID(),
    versionId: randomUUID(),
  }));
  const effectiveDate = '2026-10-21';
  await withTenant(db, tenantId, async (tx) => {
    await tx
      .insert(employmentBusinessObjects)
      .values(targets.map(({ id, employeeId }) => ({ id, tenantId, employeeId })));
    await tx.insert(employmentPayloadVersions).values(
      targets.map(({ id, employeeId, staffId, payloadVersionId }) => ({
        id: payloadVersionId,
        tenantId,
        employeeId,
        businessId: id,
        selectedStaffId: staffId,
        versionNo: 1,
        kind: 'leave',
        mode: 'direct',
        effectiveDate,
        plannedEffectiveDate: effectiveDate,
        lastWorkDate: '2026-10-20',
        employeeStatus: EMPLOYEE_STATUS.left,
        formId: 'standard',
        employType: 'internal',
      })),
    );
    await tx.insert(employmentStateEvents).values(
      targets.map(({ id, employeeId, payloadVersionId }) => ({
        tenantId,
        employeeId,
        businessId: id,
        payloadVersionId,
        state: 'approved',
        eventNo: 1,
        commandId: randomUUID(),
      })),
    );
    await tx.insert(exitRequests).values(
      targets.map(({ id, employeeId, staffId }) => ({
        tenantId,
        businessId: id,
        employeeId,
        staffId,
        mode: 'direct',
        initiator: 'hr',
        initiatorUserId: user.id,
        dutyTransferTiming: 'specified_date',
        dutyTransferDate: DUE,
      })),
    );
    await tx.insert(transferLinkageVersions).values(
      targets.map(({ id, employeeId, versionId }) => ({
        id: versionId,
        tenantId,
        employeeId,
        businessId: id,
        versionNo: 1,
        commandId: randomUUID(),
      })),
    );
    await tx.insert(transferLinkageDuties).values(
      targets.map(({ versionId, subordinateId, receiverId }) => ({
        tenantId,
        versionId,
        subordinateId,
        receiverId,
        itemType: 'duty_subordinate',
        lineNo: 1,
        relation: 'direct',
      })),
    );
  });
  return targets.sort((a, b) => a.id.localeCompare(b.id));
}

async function withBusyEmployees<T>(db: Db, tenantId: string, ids: readonly string[], run: () => Promise<T>) {
  if (testDbMode() === 'pg') {
    return withTenant(db, tenantId, async (tx) => {
      await tx.execute(sql`SELECT id FROM employment_employees WHERE tenant_id=${tenantId}
        AND id IN (${sql.join(
          ids.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}) ORDER BY id FOR NO KEY UPDATE`);
      return run();
    });
  }
  // PGlite 只有一个连接，注入取锁结果；真 PG 路径用独立事务持有实际员工行锁。
  const lock = transferLocks.lockTransferParticipants;
  const spy = vi.spyOn(transferLocks, 'lockTransferParticipants').mockImplementation(async (...args) => {
    const [, ctx, employeeId, , options] = args;
    if (ctx.tenantId === tenantId && ids.includes(employeeId) && options?.skipLocked) return 'busy';
    return lock(...args);
  });
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

it('AC-DT-F614 菜单转交跨三页，忙锁留到下一轮，每条只结算一次', async () => {
  const db = database().db;
  const world = await pagingWorld(db, 'f614-menu');
  const { tenant } = world;
  const targets = await seedMenu(db, world);
  const busy = [targets[0]!, targets[PAGE_SIZE - 1]!];
  const busyIds = busy.map(({ employeeId }) => employeeId);
  const scheduler = () => runDueMenuDutyTransfers(db, tenant, NOW, randomUUID(), PAGE_SIZE);
  const ledger = () =>
    world.sqlRows<{ id: string; status: number; attempts: number }>(sql`
      SELECT id, status, attempt_count AS attempts FROM duty_transfer_records WHERE tenant_id=${tenant.id}`);

  const first = await withBusyEmployees(db, tenant.id, busyIds, scheduler);
  expect(first, '同一轮须处理全部未锁的职责转交').toEqual(result(TOTAL - BUSY, BUSY));
  const entries = new Map((await ledger()).map((row) => [row.id, row]));
  expect(entries.size).toBe(TOTAL);
  for (const { id, employeeId } of targets) {
    const locked = busyIds.includes(employeeId);
    expect(entries.get(id)).toEqual({ id, status: locked ? 0 : 1, attempts: locked ? 0 : 1 });
  }
  const last = targets.at(-1)!;
  expect(await world.managerOf(last.subordinateId)).toBe(last.receiverId);
  expect(await world.managerOf(busy[0]!.subordinateId)).toBe(busy[0]!.employeeId);

  expect(await scheduler()).toEqual(result(BUSY));
  expect(await world.managerOf(busy[0]!.subordinateId)).toBe(busy[0]!.receiverId);
  expect(await scheduler()).toEqual(result(0));
  expect(await ledger()).toEqual(expect.arrayContaining(targets.map(({ id }) => ({ id, status: 1, attempts: 1 }))));
}, 120_000);

it('AC-DT-F614 离职指定日期转交跨三页，忙锁留到下一轮，每单只落一条联动', async () => {
  const db = database().db;
  const world = await pagingWorld(db, 'f614-exit');
  const { tenant } = world;
  const targets = await seedExits(db, world);
  const busy = [targets[0]!, targets[PAGE_SIZE - 1]!];
  const busyIds = busy.map(({ employeeId }) => employeeId);
  const scheduler = () => runDueExitDutyTransfers(db, tenant, NOW, randomUUID(), PAGE_SIZE);
  const runs = () =>
    world.sqlRows<{ id: string; items: number; attempts: number }>(sql`
      SELECT r.business_id AS id, count(i.id)::int AS items, min(i.attempt_count)::int AS attempts
      FROM transfer_linkage_runs r LEFT JOIN transfer_linkage_items i
        ON i.tenant_id=r.tenant_id AND i.business_id=r.business_id
      WHERE r.tenant_id=${tenant.id}
      GROUP BY r.business_id ORDER BY r.business_id
    `);
  const executed = ({ id }: { id: string }) => ({ id, items: 1, attempts: 1 });

  const first = await withBusyEmployees(db, tenant.id, busyIds, scheduler);
  expect(first, '同一轮须处理全部未锁的离职单').toEqual(result(TOTAL - BUSY, BUSY));
  expect(await runs()).toEqual(targets.filter(({ employeeId }) => !busyIds.includes(employeeId)).map(executed));
  const last = targets.at(-1)!;
  expect(await world.managerOf(last.subordinateId)).toBe(last.receiverId);
  expect(await world.managerOf(busy[0]!.subordinateId)).toBe(busy[0]!.employeeId);

  expect(await scheduler()).toEqual(result(BUSY));
  expect(await world.managerOf(busy[0]!.subordinateId)).toBe(busy[0]!.receiverId);
  expect(await scheduler()).toEqual(result(0));
  expect(await runs()).toEqual(targets.map(executed));
  // 离职联动改在任职快照上，候选不能只看基础记录的旧经理。
  const duties = await withTenant(db, tenant.id, (tx) => currentDuties(tx, tenant.id, last.receiverId, DUE));
  expect(duties.map(({ subordinateId }) => subordinateId).sort()).toEqual(
    targets.map(({ subordinateId }) => subordinateId).sort(),
  );
}, 120_000);
