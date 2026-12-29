/** AC-OA-08 / 27，DEC-1585①：兼职原值跟随建行和刷新时判过权的版本。 */
import { randomUUID } from 'node:crypto';
import { sql, type Tx } from '@italent/db';
import { addDays } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import { editPartTime } from '../../apps/api/src/modules/employment/part-time/service.js';
import { createJobObject } from '../../apps/api/src/modules/job/write-service.js';
import { runOrgAdjustmentTenant } from '../../apps/api/src/modules/org-adjustment/execution-runner.js';
import { partTimeExecutor } from '../../apps/api/src/modules/org-adjustment/executors/part-time.js';
import * as access from '../../apps/api/src/modules/org-adjustment/part-time-access.js';
import { orgAdjustmentSnapshot } from '../../apps/api/src/modules/org-adjustment/snapshot.js';
import type { InstanceView } from './AC-APV-support.js';
import { OA_CONDITIONS, oaNodes } from './AC-OA-approval-support.js';
import { ALL, BASE } from './AC-OA-head-support.js';
import { ptCrudWorld } from './AC-OA-pt-crud-support.js';
import { approvalFixture, reader } from './AC-OA-read-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { failure, insertPartTimeRecord } from './AC-PT-support.js';

const database = useTestDb();
const dept = 'partTimeItems.departmentId';
const pos = 'partTimeItems.positionId';
const end = 'partTimeItems.endDate';
const approval = '/api/tenant/approval';
const cell = (itemId: string, value: string | null) => ({ itemId, value });
const privateKeys = /"base(DepartmentId|PositionId|EndDate)"/;

interface Source {
  departmentId: string;
  positionId: string;
  endDate: string | null;
}

function baseline(source: Source, revision: number) {
  return {
    baseRecordRevision: revision,
    baseDepartmentId: source.departmentId,
    basePositionId: source.positionId,
    baseEndDate: source.endDate,
  };
}

async function scene() {
  const w = await ptCrudWorld(database().db, 'pt-basis');
  const id = await w.draft();
  const tenantId = w.tenant.id;
  const employeeId = w.employeeId;
  const date = w.head().effectiveDate;
  const other = await w.member('合成兼职经办人');
  const context = (expectedRevision: number) => ({
    tenantId,
    userId: other,
    timezone: w.tenant.timezone,
    now: w.clock(),
    expectedRevision,
    commandId: randomUUID(),
  });
  const startDate = addDays(date, -100);
  const job = async (kind: 'posts' | 'positions', extra = {}) =>
    (await w.inTenant((tx) => createJobObject(tx, context(0), kind, { name: randomUUID(), startDate, ...extra }))).id;
  const postId = await job('posts');
  const source = async (departmentId: string, days: number | null): Promise<Source> => ({
    departmentId,
    positionId: await job('positions', { orgId: departmentId, postId }),
    endDate: days === null ? null : addDays(date, days),
  });
  const first = await source(w.a, null);
  const second = await source(w.b, 30);
  const target = await source(await w.org('合成转移目标', w.a), 60);
  const record = (values: Source) =>
    w.inTenant((tx) => insertPartTimeRecord(tx, { tenantId, employeeId, startDate: addDays(date, -50), ...values }));
  const stop = await w.added(id, { operation: 2, employeeId, partTimeRecordId: await record(first) });
  const move = await w.added(id, {
    operation: 3,
    employeeId,
    partTimeRecordId: await record(second),
    departmentId: target.departmentId,
    positionId: target.positionId,
  });
  const originals = (a: Source, b: Source) => ({
    [dept]: [cell(move.id, b.departmentId)],
    [pos]: [cell(move.id, b.positionId)],
    [end]: [cell(stop.id, a.endDate), cell(move.id, b.endDate)],
  });
  const snapshot = () => w.inTenant((tx) => orgAdjustmentSnapshot(tx, tenantId, id));
  const change = (row: typeof move, values: Source, revision = 1, distinctFrom?: number) =>
    w.inTenant(async (tx) => {
      if (distinctFrom !== undefined) expect(await pid(tx)).not.toBe(distinctFrom);
      const result = await editPartTime(tx, context(revision), row.partTimeRecordId!, values);
      expect(result).toMatchObject({ changed: true, revision: revision + 1 });
    });
  return { w, id, date, first, second, target, stop, move, change, originals, snapshot };
}

it.each(['整单', '单行'])('DEC-1585 原兼职三字段被改后仍给建行原值，%s刷新后才更新，同键重放不重写', async (mode) => {
  const { w, id, first, second, target, stop, move, change, originals, snapshot } = await scene();
  await change(stop, second);
  await change(move, target);
  // 若 PATCH 顺手重取基线，这里会把空原结束日改成另一经办人刚写的日期。
  const endDate = addDays(w.head().effectiveDate, -2);
  expect((await w.apply(id, 'patch', { endDate }, stop.id)).status).toBe(200);
  expect.soft((await snapshot()).originals).toEqual(originals(first, second));
  expect.soft(await w.rows(id)).toMatchObject([baseline(first, 1), baseline(second, 1)]);
  const all = mode === '整单';
  const path = all ? '/rebase' : `/items/partTime/${move.id}/rebase`;
  const before = await w.state(id);
  const key = randomUUID();
  const send = () =>
    w.call('POST', BASE + '/' + id + path, { ifMatch: before.revision, idempotencyKey: key, body: {} });
  const reply = await w.json(await send());
  expect(reply).not.toHaveProperty('partTime');
  const current = await w.state(id);
  expect(current.audits).toBe(before.audits + (all ? 2 : 1));
  expect.soft(current.rows).toMatchObject([all ? baseline(second, 2) : baseline(first, 1), baseline(target, 2)]);
  expect.soft((await snapshot()).originals).toEqual(originals(all ? second : first, target));
  await change(move, second, 2);
  expect(await w.json(await send())).toEqual(reply);
  expect(await w.state(id)).toEqual(current);
  const summary = await w.json(await w.call('GET', `/api/tenant/commands/${key}/result`));
  expect(summary).toMatchObject({ commandId: key, status: 'succeeded' });
  const detail = await reader(w).detail(id);
  const items = await w.json(await reader(w).itemsRes(id, 'partTime'));
  const logs = await w.inTenant(async (tx) =>
    resultRows(
      await tx.execute(sql`
    SELECT before, after FROM audit_events WHERE object_id IN (${move.id},${stop.id})`),
    ),
  );
  expect(logs.length).toBeGreaterThan(0);
  expect(JSON.stringify([reply, summary, detail, items, logs])).not.toMatch(privateKeys);
});

it('AC-OA-27 审批逐列收回查看权时同步隐藏新旧值，其他列不受影响', async () => {
  const { w, id, move, second, target, change, snapshot } = await scene();
  const viewer = await w.member('合成审批人');
  const fields = [dept, pos, end];
  const instance = await approvalFixture(w, id, viewer, fields);
  const read = async () =>
    (await w.json<InstanceView>(await w.call('GET', `${approval}/instances/${instance}`, {}, viewer))).form;
  const before = await snapshot();
  await change(move, target);
  const full = await read();
  expect(full.originals?.[dept]).toEqual([cell(move.id, second.departmentId)]);
  for (const field of fields) {
    w.access.hiddenByUser.set(viewer, new Set([field]));
    const form = await read();
    for (const side of ['values', 'originals'] as const) {
      expect(Object.hasOwn(form[side] ?? {}, field)).toBe(false);
      for (const visible of fields.filter((code) => code !== field)) {
        expect(form[side]?.[visible]).toBeDefined();
        expect(form[side]?.[visible]).toEqual(before[side]![visible]);
      }
    }
  }
});

it('AC-OA-08 新增无原值，三列逐一填入都违反 CHECK', async () => {
  const w = await ptCrudWorld(database().db, 'pt-empty-base');
  const id = await w.draft();
  const row = await w.added(id, { operation: 1, employeeId: w.employeeId, departmentId: w.b });
  expect(await w.rows(id)).toMatchObject([{ baseDepartmentId: null, basePositionId: null, baseEndDate: null }]);
  for (const column of ['base_department_id', 'base_position_id', 'base_end_date']) {
    const value = column === 'base_end_date' ? w.head().effectiveDate : randomUUID();
    const error = await w
      .inTenant((tx) =>
        tx.execute(sql`
      UPDATE org_adjustment_part_time_items SET ${sql.identifier(column)}=${value} WHERE id=${row.id}`),
      )
      .catch(failure);
    expect(error).toMatch(/^23514 org_adjustment_part_time_originals\b/);
  }
});

it('DEC-1472 PATCH、审批编辑保留三列，两节点通过并实际执行后仍能读取原值', async () => {
  const { w, id, date, stop, first, second, originals, snapshot } = await scene();
  const actor = await w.person('合成审批人', w.subject);
  const head = await w.person('合成负责人', w.subject);
  await w.setOrgRoles(w.subject, { hrbp: actor.employeeId, head: head.employeeId });
  const nodes = oaNodes([{ editableFields: [end] }]);
  await w.publishedProcess({ approvalType: 'org_adjustment', conditions: OA_CONDITIONS, nodes });
  const patched = addDays(date, -2);
  expect((await w.apply(id, 'patch', { endDate: patched }, stop.id)).status).toBe(200);
  const check = async (endDate: string) =>
    expect.soft(await w.rows(id)).toMatchObject([{ ...baseline(first, 1), endDate }, baseline(second, 1)]);
  await check(patched);
  const ifMatch = (await w.state(id)).revision;
  await w.json(await w.call('POST', `${BASE}/${id}/submit`, { ifMatch, body: {} }));
  const list = await w.json<{ items: { id: string }[] }>(
    await w.call('GET', `${approval}/instances?role=initiated&businessId=${id}`),
  );
  const act = async (userId: string, action: string, body: object) => {
    const view = await w.json<InstanceView>(
      await w.call('GET', `${approval}/instances/${list.items[0]!.id}`, {}, userId),
    );
    const task = w.pending(view)[0]!;
    return w.json<InstanceView>(
      await w.call('POST', `${approval}/tasks/${task.id}/${action}`, { ifMatch: view.revision, body }, userId),
    );
  };
  const edited = addDays(date, -3);
  const reply = await act(actor.userId, 'edit', { fields: { [end]: [cell(stop.id, edited)] } });
  expect(JSON.stringify(reply)).not.toMatch(privateKeys);
  await check(edited);
  await act(actor.userId, 'approve', { comment: '合成通过' });
  await act(head.userId, 'approve', { comment: '合成通过' });
  w.setNow(`${date}T04:00:00Z`);
  const scopeOf = async () => ALL;
  const executors = { part_time: partTimeExecutor(scopeOf) };
  const result = await runOrgAdjustmentTenant(w.db, w.tenant, w.clock, { scopeOf, executors });
  expect(result.completed).toEqual([id]);
  expect(await w.rows(id)).toMatchObject([{ executionResult: 1 }, { executionResult: 1 }]);
  expect((await snapshot()).originals).toEqual(originals(first, second));
});

const pid = async (tx: Tx) =>
  resultRows<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid;

it.skipIf(!process.env.TEST_DATABASE_URL).each(['整单', '单行'])(
  'DEC-1585 PG 双连接：%s刷新判权后原兼职另行提交，落库基线四列仍同版',
  async (mode) => {
    const { w, id, second, target, move, change } = await scene();
    await change(move, target);
    const judge = access.authorizePartTime;
    let committed = false;
    const probe = vi.spyOn(access, 'authorizePartTime').mockImplementation(async (...args) => {
      const result = await judge(...args);
      if (result.source?.id !== move.partTimeRecordId) return result;
      // DEC-1495 整单另有只读预检。仅在写事务本次授权读取后插入另一连接的提交。
      const settings = await args[0].execute(sql`SHOW transaction_read_only`);
      if (resultRows<{ transaction_read_only: string }>(settings)[0]!.transaction_read_only === 'on') return result;
      expect(result.source).toMatchObject({ ...target, base: { revision: 2 } });
      const writer = await pid(args[0]);
      await change(move, second, 2, writer);
      committed = true;
      return result;
    });
    try {
      const response = mode === '整单' ? await w.rebaseAll(id) : await w.rebaseItem(id, move.id, undefined, 'partTime');
      expect(response.status, await response.clone().text()).toBe(200);
      expect(committed).toBe(true);
      expect((await w.rows(id))[1]).toMatchObject(baseline(target, 2));
    } finally {
      probe.mockRestore();
    }
  },
);
