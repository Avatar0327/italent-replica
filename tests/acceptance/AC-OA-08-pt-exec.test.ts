/** AC-OA-08 / BE-11e2-3。申请、组织和任职使用审批夹具的固定时钟，明细从内部写入。 */
import { randomUUID } from 'node:crypto';
import {
  orgAdjustmentPartTimeItems as parts,
  orgAdjustmentPositionItems,
  orgAdjustmentTransferItems,
  sql,
} from '@italent/db';
import { addDays } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { loadPartTime } from '../../apps/api/src/modules/employment/part-time/read.js';
import {
  createPartTime,
  editPartTime,
  type CreatePartTimeInput,
} from '../../apps/api/src/modules/employment/part-time/service.js';
import * as store from '../../apps/api/src/modules/employment/part-time/store.js';
import { findCurrentRecord } from '../../apps/api/src/modules/employment/read-model.js';
import { createJobObject } from '../../apps/api/src/modules/job/write-service.js';
import { loadOrgSnapshot } from '../../apps/api/src/modules/org/read-model.js';
import * as items from '../../apps/api/src/modules/org-adjustment/part-time-items.js';
import {
  runOrgAdjustmentTenant,
  type RunnerOptions,
} from '../../apps/api/src/modules/org-adjustment/execution-runner.js';
import { transferExecutors, type ApplicantScopeOf } from '../../apps/api/src/modules/org-adjustment/executors/index.js';
import { scheduleOrgAdjustmentExecution } from '../../apps/api/src/modules/org-adjustment/schedule.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { APV_TODAY } from './AC-APV-support.js';
import * as jobs from '../../apps/api/src/modules/job/read-model.js';
import { grantJobUnit } from './support/job-unit.js';
import { employmentTypeId, installProbationSeeds } from './AC-EMP-support.js';
import { ALL, only, ORG } from './AC-OA-head-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { requestWorld } from './AC-PT-request-support.js';
import { executionAudits, seedAdjustment, seedItem, tableRows } from './support/org-adjustment-execution.js';
import { settledOrBlocked, withHeldLock } from './support/pg-interleave.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const E = APV_TODAY;
const cutoff = addDays(E, -1);
const until = addDays(E, 30);
const allowed: ApplicantScopeOf = async () => ALL;

async function fixture(label: string, effectiveDate = E) {
  const db = database().db;
  const w = await requestWorld(db, label);
  const tenantId = w.tenant.id;
  await installProbationSeeds(db, tenantId);
  const employeeId = w.worker.employeeId;
  const { id } = await seedAdjustment(db, tenantId, {
    createdBy: w.hr.id,
    subjectOrgId: w.primary,
    effectiveDate,
    approvedAt: w.clock().toISOString(),
  });
  const target = await w.org('合成目标部门');
  const keys = { tenantId, adjustmentId: id };
  const job = async (kind: Parameters<typeof createJobObject>[2], extra: Record<string, unknown> = {}) =>
    (
      await w.run((tx) =>
        createJobObject(tx, w.context(), kind, {
          name: kind + uniqueSuffix(),
          startDate: addDays(E, -90),
          ...extra,
        }),
      )
    ).id;
  const record = async (extra: Partial<CreatePartTimeInput> = {}) =>
    (
      await w.run((tx) =>
        createPartTime(tx, w.context(), {
          employeeId,
          serviceType: 'part_time',
          departmentId: w.side,
          startDate: addDays(E, -30),
          endDate: until,
          ...extra,
        }),
      )
    ).id;
  const read = (recordId: string) => w.run((tx) => loadPartTime(tx, w.context(), recordId));
  const rows = () => w.run((tx) => items.loadPartTimes(tx, tenantId, id));
  const row = (input: Omit<items.PartTimeAdd, 'employeeId'>, generatedByItemId: string | null = null) =>
    w.run(async (tx) => {
      const base = input.partTimeRecordId
        ? await items.partTimeBaseline(tx, tenantId, employeeId, input.partTimeRecordId, effectiveDate)
        : null;
      const previous = await items.loadPartTimes(tx, tenantId, id);
      const item = items.newPartTimeItem(tenantId, { id, effectiveDate }, previous, { ...input, employeeId }, base);
      await tx.insert(parts).values({ ...item, generatedByItemId });
      return item.id;
    });
  const move = (partTimeRecordId: string, positionId?: string) =>
    row({ operation: 3, partTimeRecordId, departmentId: target, positionId });
  const orgItem = (over: Record<string, unknown> = {}) =>
    seedItem(db, tenantId, id, { adjust_type: 1, parent_org_id: w.primary, seq: 1, level: 3, ...over });
  const schedule = () => w.run((tx) => scheduleOrgAdjustmentExecution(tx, { ...w.context(), now: w.clock() }, id));
  const holderToken = randomUUID();
  const execute = (options: RunnerOptions = {}) =>
    runOrgAdjustmentTenant(db, w.tenant, w.clock, { holderToken, scopeOf: allowed, ...options });
  async function executor(scopeOf = allowed) {
    const { partTimeExecutor } = await import('../../apps/api/src/modules/org-adjustment/executors/part-time.js');
    return partTimeExecutor(scopeOf);
  }
  const runItems = async (scopeOf = allowed, hooks?: RunnerOptions['hooks']) =>
    execute({ executors: { part_time: await executor(scopeOf) }, hooks });
  const mark = () =>
    w.run(async (tx) =>
      resultRows(
        await tx.execute(sql`SELECT
    (SELECT count(*) FROM employment_records WHERE service_type <> 'primary') AS records,
    (SELECT count(*) FROM employment_part_time_terms) AS terms,
    (SELECT count(*) FROM audit_events WHERE action LIKE '%part_time%') AS audits`),
      ),
    );
  return {
    ...w,
    id,
    employeeId,
    target,
    keys,
    job,
    record,
    read,
    rows,
    row,
    move,
    orgItem,
    schedule,
    execute,
    executor,
    runItems,
    mark,
  };
}
type World = Awaited<ReturnType<typeof fixture>>;
const success = { executionResult: 1, execPhase: 2, executionReason: null };
const failed = (executionReason: string) => ({
  executionResult: 2,
  execPhase: 2,
  executionReason,
  createdRecordId: null,
});

it('AC-OA-08 V10 排期计入原部门和目标，排除暂存来源；只注入兼职也执行，生产默认未接入', async () => {
  const f = await fixture('volume');
  const staged = await f.orgItem({ is_staged: true });
  await f.row({ operation: 1, departmentId: f.primary }, staged);
  const item = await f.move(await f.record());
  expect((await f.schedule()).dataVolume).toBe(1);
  const scope = await tableRows<{ group_item_id: string; org_id: string }>(
    f.db,
    f.tenant.id,
    'org_adjustment_scope_orgs',
    f.id,
  );
  expect(scope.map((s) => [s.group_item_id, s.org_id]).sort()).toEqual(
    [f.side, f.target].map((id) => [item, id]).sort(),
  );
  expect(transferExecutors(allowed)).not.toHaveProperty('part_time');
  expect((await f.runItems()).completed).toEqual([f.id]);
  expect(await f.rows()).toMatchObject([{ executionResult: null, createdRecordId: null }, success]);
  expect(await f.partTimeRecords()).toHaveLength(2);
});

it('AC-OA-08 V1/V2/V3b 迟到仍按 E 和手填结束日落地，取 E 的负责人，核对期限来源和各条审计', async () => {
  const f = await fixture('dates');
  const manager = f.approvers.pHead.employeeId;
  await f.json(
    await f.request(f.hr.id, 'PATCH', '/api/tenant/org/organizations/' + f.target, {
      ifMatch: 1,
      body: { effectiveDate: E, personInChargeId: manager },
    }),
  );
  const positionId = await f.job('positions', { orgId: f.target, postId: await f.job('posts') });
  const ended = await f.record();
  const moved = await f.record({ directManagerId: f.approvers.sHead.employeeId });
  await f.row({ operation: 1, departmentId: f.target, positionId, endDate: until });
  const endId = await f.row({ operation: 2, partTimeRecordId: ended, endDate: addDays(E, -3) });
  const moveId = await f.move(moved, positionId);
  await f.schedule();
  f.setNow(addDays(E, 5) + 'T01:00:00Z');
  const path = '/api/tenant/org/organizations/' + f.target;
  const current = await f.json<{ revision: number }>(await f.request(f.hr.id, 'GET', path));
  await f.json(
    await f.request(f.hr.id, 'PATCH', path, {
      ifMatch: current.revision,
      body: { effectiveDate: addDays(E, 2), personInChargeId: f.approvers.sHead.employeeId },
    }),
  );
  await f.runItems();
  const rows = await f.rows();
  expect(rows).toMatchObject([success, { ...success, createdRecordId: null }, success]);
  for (const i of [0, 2]) {
    const id = rows[i]!.createdRecordId!;
    expect(await f.read(id)).toMatchObject({
      serviceType: 'part_time',
      effectiveDate: E,
      endDate: until,
      fields: { departmentId: f.target, positionId, directManagerId: manager },
    });
    expect(await f.terms(id)).toMatchObject([{ source_id: null }]);
    expect(await f.auditActions(id)).toContain('employment.part_time.create');
  }
  for (const [record, item, date] of [
    [ended, endId, addDays(E, -3)],
    [moved, moveId, cutoff],
  ] as const) {
    expect(await f.read(record)).toMatchObject({
      effectiveDate: addDays(E, -30),
      endDate: date,
      fields: { departmentId: f.side, positionId: null },
    });
    expect((await f.terms(record)).at(-1)).toMatchObject({ source_id: item, source: 'transfer', end_date: date });
    expect(await f.auditActions(record)).toContain('employment.part_time.ended_by_transfer');
  }
  expect(await f.partTimeRecords()).toHaveLength(4);
});

it.each(['无职位', '无职务', '相同', '不同', '原职务为空'])(
  'AC-OA-08 V3 转移沿用最新快照和任职类型，职位 %s',
  async (mode) => {
    const f = await fixture('carry');
    await grantJobUnit((method, path, options) => f.request(f.hr.id, method, path, options), f.hr.id, f.tenant.id);
    const sequenceId = await f.job('sequences');
    const postId = mode === '原职务为空' ? null : await f.job('posts', { sequenceId });
    const levelId = await f.job('levels', { level: 3, levelTypeId: await f.job('level-types') });
    const switched = mode === '不同' || !postId;
    const nextSequence = switched ? await f.job('sequences') : sequenceId;
    const nextPost = switched ? await f.job('posts', { sequenceId: nextSequence }) : postId;
    const positionId = mode === '无职位' ? undefined : await f.job('positions', { orgId: f.target, postId: nextPost });
    const field = await f.json<{ id: string }>(
      await f.request(f.hr.id, 'POST', '/api/tenant/employment/custom-fields', {
        ifMatch: 0,
        body: { name: '合成字段', objectType: 'employment', valueType: 'text' },
      }),
      201,
    );
    const serviceType = switched ? 'expatriate' : 'secondment';
    const employmentType = await employmentTypeId(f.db, f.tenant.id, '职能后台');
    const customFields = { [field.id]: '合成值' };
    const departmentId = await f.org('合成原部门');
    const sub = await f.person('合成下属', departmentId);
    const original = await f.record({
      departmentId,
      serviceType,
      postId,
      levelId,
      sequenceId,
      employmentType,
      employmentForm: 'full_time',
      directManagerId: f.approvers.pHead.employeeId,
      customFields,
      isDepartmentHead: true,
      addedSubordinateIds: [sub.employeeId],
    });
    const dottedManagerId = f.approvers.sHrbp.employeeId;
    await f.run((tx) => editPartTime(tx, f.context(1), original, { dottedManagerId }));
    await f.move(original, positionId);
    await f.schedule();
    // 职位表 post_id 为 NOT NULL，单独模拟无职务的读取结果，不修改库约束。
    let simulated = false;
    const load = jobs.loadJobObject;
    const probe = vi.spyOn(jobs, 'loadJobObject').mockImplementation(async (...args) => {
      const job = await load(...args);
      if (mode === '无职务' && job && args[2] === 'positions' && args[3] === positionId) {
        const copy = { ...job };
        simulated = true;
        delete copy.postId;
        return copy;
      }
      return job;
    });
    try {
      await f.runItems();
    } finally {
      probe.mockRestore();
    }
    const rows = await f.rows();
    expect(rows).toMatchObject([success]);
    expect(simulated).toBe(mode === '无职务');
    expect(await f.read(rows[0]!.createdRecordId!)).toMatchObject({
      serviceType,
      customFields,
      endDate: until,
      fields: {
        employmentForm: 'full_time',
        employmentType,
        dottedManagerId,
        positionId: positionId ?? null,
        departmentId: f.target,
        directManagerId: null,
        isDepartmentHead: null,
        addedSubordinateIds: null,
        postId: nextPost,
        sequenceId: nextSequence,
        levelId: switched ? null : levelId,
      },
    });
    expect((await f.read(original))?.endDate).toBe(cutoff);
  },
);

it('AC-OA-08 V3b 同单先换负责人；本人和无负责人均留空', async () => {
  const f = await fixture('head');
  const head = (await f.person('合成新负责人', f.target)).employeeId;
  const [base] = await f.run((tx) => loadOrgSnapshot(tx, f.tenant.id, E, undefined, { id: f.target }));
  await f.orgItem({
    adjust_type: 2,
    target_org_id: f.target,
    parent_org_id: null,
    base_version_id: base!.versionId,
    base_org_revision: base!.revision,
    name: base!.name,
    person_in_charge_id: head,
  });
  await f.setOrgRoles(f.primary, { head: f.employeeId });
  for (const departmentId of [f.target, f.primary, f.staff]) await f.row({ operation: 1, departmentId });
  await f.schedule();
  await f.execute({ executors: { ...transferExecutors(allowed), part_time: await f.executor() } });
  const rows = await f.rows();
  expect(rows).toMatchObject([success, success, success]);
  const actual = [];
  for (const row of rows) actual.push((await f.read(row.createdRecordId!))?.fields.directManagerId);
  expect(actual).toEqual([head, null, null]);
});

it.each(['成功', '组织失败', '职位失败'])('AC-OA-08 V4 同单新增组织与职位 %s', async (scenario) => {
  const f = await fixture('refs');
  const head = f.approvers.pHead.employeeId;
  const departmentItemId = await f.orgItem({ person_in_charge_id: head });
  const positionItemId = randomUUID();
  const postId = await f.job('posts');
  await f.run((tx) =>
    tx.insert(orgAdjustmentPositionItems).values({
      ...f.keys,
      id: positionItemId,
      seq: 1,
      adjustType: 1,
      orgItemId: departmentItemId,
      name: '合成职位',
      postId,
    }),
  );
  const item = await f.row({ operation: 1, departmentItemId, positionItemId });
  await f.schedule();
  const scope = await tableRows<{ group_item_id: string; org_id: string }>(
    f.db,
    f.tenant.id,
    'org_adjustment_scope_orgs',
    f.id,
  );
  expect(scope.filter((s) => s.group_item_id === item).map((s) => s.org_id)).toEqual([f.primary]);
  const executors = transferExecutors(allowed);
  if (scenario === '组织失败') delete executors[1];
  if (scenario === '职位失败') delete executors.position;
  await f.execute({ executors: { ...executors, part_time: await f.executor() } });
  const rows = await f.rows();
  if (scenario !== '成功') {
    expect(rows).toMatchObject([failed('DEPENDENCY_FAILED')]);
    expect(await f.partTimeRecords()).toEqual([]);
    return;
  }
  expect(rows).toMatchObject([success]);
  const [org] = await tableRows<{ created_org_id: string }>(f.db, f.tenant.id, 'org_adjustment_org_items', f.id);
  const [pos] = await tableRows<{ created_position_id: string }>(
    f.db,
    f.tenant.id,
    'org_adjustment_position_items',
    f.id,
  );
  expect(pos!.created_position_id).toBeTruthy();
  expect(await f.read(rows[0]!.createdRecordId!)).toMatchObject({
    fields: { departmentId: org!.created_org_id, positionId: pos!.created_position_id, directManagerId: head },
  });
});

it.each(['员工', '原部门', '目标', '新增上级'])('AC-OA-08 V5 申请人已无%s范围，不落兼职与审计', async (scenario) => {
  const future = scenario === '新增上级';
  const f = await fixture('scope', future ? addDays(E, 1) : E);
  const record = await f.record();
  if (future) await f.row({ operation: 3, partTimeRecordId: record, departmentItemId: await f.orgItem() });
  else await f.move(record);
  const scope: ApplicantScopeOf = async (_tx, q) =>
    q.objectCode === ORG
      ? scenario === '员工'
        ? ALL
        : only(scenario === '原部门' ? f.target : f.side)
      : scenario === '员工'
        ? EMPTY_SCOPE
        : ALL;
  await f.schedule();
  const before = await f.mark();
  await f.execute({ executors: { ...transferExecutors(allowed), part_time: await f.executor(scope) } });
  expect(await f.rows()).toMatchObject([failed('APPLICANT_OUT_OF_SCOPE')]);
  expect(await f.mark()).toEqual(before);
  expect((await f.read(record))?.endDate).toBe(until);
});

it.each(['编辑', '提前结束', '错属'])('AC-OA-08 V6 原兼职%s，锁内拒绝基线变化', async (scenario) => {
  const f = await fixture('baseline');
  const record = await f.record();
  await f.move(record);
  await f.schedule();
  if (scenario !== '错属')
    await f.run((tx) =>
      editPartTime(
        tx,
        f.context(1),
        record,
        scenario === '编辑' ? { directManagerId: f.approvers.pHead.employeeId } : { endDate: cutoff },
      ),
    );
  const before = await f.mark();
  // 三列外键阻止实际改属，只在执行器的源记录读取边界模拟另一员工。
  const read = items.partTimeSources;
  const probe = vi.spyOn(items, 'partTimeSources').mockImplementation(async (...args) => {
    const result = await read(...args);
    if (scenario === '错属' && result.has(record))
      result.set(record, { ...result.get(record)!, employeeId: f.approvers.pHead.employeeId });
    return result;
  });
  try {
    await f.runItems();
  } finally {
    probe.mockRestore();
  }
  expect(await f.rows()).toMatchObject([failed('BASELINE_CHANGED')]);
  expect(await f.mark()).toEqual(before);
});

it('AC-OA-08 V7 沿用人员类别已停用，新增失败回滚原期限、在审申请、审批任务与审计', async () => {
  const f = await fixture('rollback');
  const employmentType = await employmentTypeId(f.db, f.tenant.id, '职能后台');
  const record = await f.record({ employmentType });
  const request = await f.extend(record, addDays(until, 30));
  await f.send(request.id, 1);
  await f.move(record);
  await f.schedule();
  await f.run((tx) => tx.execute(sql`UPDATE employment_types SET enabled=false WHERE id=${employmentType}`));
  const before = await f.mark();
  const pending = f.pending(await f.instance(request.id));
  const delivery = () =>
    f.run(async (tx) => ({
      notices: resultRows(
        await tx.execute(sql`SELECT * FROM approval_notifications
        WHERE tenant_id=${f.tenant.id} ORDER BY id`),
      ),
      outbox: resultRows(
        await tx.execute(sql`SELECT * FROM employment_outbox
        WHERE tenant_id=${f.tenant.id} AND
          (event_type LIKE 'employment.part_time.%' OR event_type = 'part_time.request.voided_by_transfer')
        ORDER BY id`),
      ),
    }));
  const sent = await delivery();
  await f.runItems();
  expect(await f.rows()).toMatchObject([
    { ...failed('EMPLOYMENT_TYPE_DISABLED'), executionMessage: '人员类别不存在或已停用' },
  ]);
  expect(await f.terms(record)).toMatchObject([{ end_date: until }]);
  expect((await f.load(request.id)).state).toBe('in_review');
  expect(f.pending(await f.instance(request.id))).toEqual(pending);
  expect(await delivery()).toEqual(sent);
  expect(await f.mark()).toEqual(before);
});

it('AC-OA-08 V7 已停用的用工形式不能作为新选项，保留原期限', async () => {
  const f = await fixture('form');
  const record = await f.record({ employmentForm: 'full_time' });
  await f.move(record);
  await f.schedule();
  await f.run((tx) => tx.execute(sql`UPDATE employment_forms SET enabled=false WHERE code='full_time'`));
  const before = await f.mark();
  await f.runItems();
  expect(await f.rows()).toMatchObject([
    { ...failed('EMPLOYMENT_FORM_DISABLED'), executionMessage: '用工形式不存在或已停用' },
  ]);
  expect(await f.terms(record)).toMatchObject([{ end_date: until }]);
  expect(await f.mark()).toEqual(before);
});

it('AC-OA-08 V8 中断后只续未完成组，同单重跑不重复新增', async () => {
  const f = await fixture('resume');
  await f.row({ operation: 1, departmentId: f.target });
  await f.row({ operation: 1, departmentId: f.side });
  await f.schedule();
  await expect(
    f.runItems(allowed, {
      afterGroup() {
        throw new Error('模拟组后中断');
      },
    }),
  ).rejects.toThrow('模拟组后中断');
  const [first] = await f.rows();
  expect(first).toMatchObject(success);
  expect(await f.partTimeRecords()).toHaveLength(1);
  expect((await f.runItems()).completed).toEqual([f.id]);
  expect((await f.runItems()).completed).toEqual([]);
  expect(await f.rows()).toMatchObject([{ ...success, createdRecordId: first!.createdRecordId }, success]);
  expect(await f.partTimeRecords()).toHaveLength(2);
});

it('AC-OA-08 V9 同员工先调动，再兼职，失败组不影响后续行', async () => {
  const f = await fixture('order');
  const transfer = randomUUID();
  await f.run(async (tx) => {
    const current = await findCurrentRecord(tx, f.tenant.id, f.employeeId, E);
    const [base] = resultRows<{ revision: number }>(
      await tx.execute(sql`SELECT revision FROM employment_employees WHERE id=${f.employeeId}`),
    );
    await tx.insert(orgAdjustmentTransferItems).values({
      ...f.keys,
      id: transfer,
      seq: 1,
      employeeId: f.employeeId,
      baseRecordId: current!.id,
      baseEmployeeRevision: base!.revision,
      departmentId: f.staff,
      transferTypeCode: 'cross_department',
      formId: 'TenantBase.CrossDepartmentTransferMultiFormView',
    });
  });
  const bad = await f.row({
    operation: 1,
    departmentId: f.target,
    positionId: await f.job('positions', { orgId: f.side, postId: await f.job('posts') }),
  });
  const good = await f.row({ operation: 1, departmentId: f.side });
  await f.schedule();
  const order: string[] = [];
  await f.execute({
    executors: { ...transferExecutors(allowed), part_time: await f.executor() },
    hooks: {
      afterGroup(group) {
        order.push(group.id);
      },
    },
  });
  expect(order).toEqual([transfer, bad, good]);
  expect((await f.run((tx) => findCurrentRecord(tx, f.tenant.id, f.employeeId, E)))?.fields.departmentId).toBe(f.staff);
  expect(await f.rows()).toMatchObject([{ executionResult: 2, executionMessage: '职位必须属于任职部门' }, success]);
  expect(await f.partTimeRecords()).toHaveLength(1);
});

async function raceWorld(label: string) {
  const f = await fixture(label);
  const record = await f.record();
  await f.move(record);
  await f.schedule();
  return { f, record };
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('AC-OA-08 V11 真 PG 双连接交错', () => {
  it('a 别人持员工锁，执行立即让出，放锁后同一持有者续跑', async () => {
    const { f, record } = await raceWorld('busy');
    const before = await f.mark();
    await withHeldLock(
      {
        run: f.run,
        take: (tx) =>
          tx.execute(sql`SELECT id FROM employment_employees
      WHERE id=${f.employeeId} FOR NO KEY UPDATE`),
      },
      async (lock) => {
        const attempt = lock.track(f.runItems());
        expect(await settledOrBlocked(f.db, attempt, 1)).toBe('settled');
        expect((await attempt).stopped).toBe('busy');
        expect(await f.rows()).toMatchObject([{ execPhase: 0, executionResult: null, createdRecordId: null }]);
        expect(await f.terms(record)).toHaveLength(1);
        expect(await f.mark()).toEqual(before);
        expect(await tableRows(f.db, f.tenant.id, 'org_adjustment_group_attempts', f.id)).toEqual([]);
      },
    );
    await f.runItems();
    expect(await f.rows()).toMatchObject([success]);
    expect(await f.partTimeRecords()).toHaveLength(2);
  });

  for (const kind of ['edit', 'extend', 'end'] as const) {
    it.each([true, false])(`b/c ${kind} 与转移交错，转移先到 %s`, async (adjustmentFirst) => {
      const { f, record } = await raceWorld('race-' + kind);
      const nextEnd = kind === 'end' ? addDays(E, 3) : addDays(until, 5);
      const request = kind === 'edit' ? null : await f[kind](record, nextEnd);
      let other: () => Promise<number> = async () => {
        try {
          await f.run((tx) => editPartTime(tx, f.context(1), record, { endDate: nextEnd }));
          return 200;
        } catch (error) {
          expect(error).toMatchObject({ code: 'REVISION_CONFLICT' });
          return 409;
        }
      };
      if (request && kind !== 'edit') {
        await f.send(request.id, 1);
        await f.approveInOrder(request.id, f.order[kind], 3);
        const view = await f.instance(request.id);
        const task = f.pending(view)[0]!;
        other = async () =>
          (await f.taskAction(task.assigneeUserId, task.id, 'approve', view.revision, { comment: '合成同意' })).status;
      }
      if (adjustmentFirst) {
        const execute = await f.executor();
        let later: Promise<number> | undefined;
        let state: string | undefined;
        try {
          await f.execute({
            executors: {
              part_time: async (tx, input) => {
                const result = await execute(tx, input);
                later = other();
                state = await settledOrBlocked(f.db, later, 1);
                return result;
              },
            },
          });
        } finally {
          await later;
        }
        expect(state).toBe('blocked');
        expect(await later).toBe(409);
        expect(await f.rows()).toMatchObject([success]);
        if (request) expect((await f.states(request.id)).at(-1)).toMatchObject({ state: 'voided', reason: 'transfer' });
      } else {
        // 先完成执行开始事务，避免把审批持有的组织锁与下一刻取员工锁混在一起。
        await f.execute({ executors: { part_time: async () => 'busy' } });
        const append = store.appendPartTimeTerm;
        let busy: Awaited<ReturnType<World['runItems']>> | undefined;
        const gate = vi.spyOn(store, 'appendPartTimeTerm').mockImplementationOnce(async (...args) => {
          const result = await append(...args);
          busy = await f.runItems();
          return result;
        });
        try {
          expect(await other()).toBe(200);
        } finally {
          gate.mockRestore();
        }
        expect(busy).toMatchObject({ stopped: 'busy' });
        expect(await f.rows()).toMatchObject([{ executionResult: null, execPhase: 0 }]);
        await f.runItems();
        expect(await f.rows()).toMatchObject([failed('BASELINE_CHANGED')]);
        if (request) expect((await f.load(request.id)).state).toBe('effective');
      }
      expect(await f.terms(record)).toMatchObject([
        { end_date: until },
        { end_date: adjustmentFirst ? cutoff : nextEnd },
      ]);
      expect(await f.partTimeRecords()).toHaveLength(adjustmentFirst ? 2 : 1);
      const stats = resultRows<{ deadlocks: number }>(
        await f.db.execute(sql`SELECT deadlocks::int FROM pg_stat_database
        WHERE datname=current_database()`),
      );
      expect(stats[0]!.deadlocks).toBe(0);
    });
  }
});

it.each(['新增', '转移', '未引用'])('AC-OA-08 R1 职位搬迁核对同单兼职引用：%s', async (scenario) => {
  const f = await fixture('move-position');
  const positionId = await f.job('positions', { orgId: f.target, postId: await f.job('posts') });
  const position = () => f.run((tx) => jobs.loadJobObject(tx, f.tenant.id, 'positions', positionId, E));
  const base = await position();
  const referenced = scenario !== '未引用';
  if (scenario === '转移') await f.move(await f.record(), positionId);
  else await f.row({ operation: 1, departmentId: f.target, positionId: referenced ? positionId : undefined });
  await f.run((tx) =>
    tx.insert(orgAdjustmentPositionItems).values({
      ...f.keys,
      seq: 1,
      adjustType: 2,
      targetPositionId: positionId,
      baseVersionId: base!.versionId,
      orgId: f.staff,
    }),
  );
  await f.schedule();
  await f.execute({ executors: { ...transferExecutors(allowed), part_time: await f.executor() } });
  const rows = await f.rows();
  expect(rows).toMatchObject([success]);
  expect(await f.read(rows[0]!.createdRecordId!)).toMatchObject({
    fields: { departmentId: f.target, positionId: referenced ? positionId : null },
  });
  const results = await tableRows(f.db, f.tenant.id, 'org_adjustment_position_items', f.id);
  expect(results).toMatchObject([
    {
      execution_result: referenced ? 2 : 1,
      execution_reason: referenced ? 'ORG_ADJUSTMENT_POSITION_STILL_REFERENCED' : null,
    },
  ]);
  expect((await position())?.orgId).toBe(referenced ? f.target : f.staff);
});

it.each(['expatriate', 'secondment'] as const)('AC-OA-08 R1 当天执行次日生效的 %s 转移', async (serviceType) => {
  const tomorrow = addDays(E, 1);
  const f = await fixture('early', tomorrow);
  const original = await f.record({ serviceType });
  await f.move(original);
  await f.schedule();
  await f.runItems();
  const rows = await f.rows();
  expect(rows).toMatchObject([success]);
  expect(await f.read(original)).toMatchObject({ serviceType, endDate: E, fields: { departmentId: f.side } });
  expect(await f.read(rows[0]!.createdRecordId!)).toMatchObject({
    serviceType,
    effectiveDate: tomorrow,
    endDate: until,
    fields: { departmentId: f.target },
  });
});

it.each(['另一条借调', '在审新增借调申请'])('AC-OA-08 R1 提前转移外派仍受%s阻挡', async (conflict) => {
  const f = await fixture('exclusive', addDays(E, 1));
  // 先造冲突方，再用可信夹具放入待转移记录，避免普通新增提前拒绝造数。
  if (conflict === '另一条借调') await f.record({ serviceType: 'secondment' });
  else {
    const request = await f.create({ serviceType: 'secondment', startDate: E });
    await f.send(request.id, 1);
    expect((await f.load(request.id)).state).toBe('in_review');
  }
  const original = await f.seedRecord({ serviceType: 'expatriate', startDate: cutoff, endDate: until });
  await f.move(original);
  await f.schedule();
  const before = await f.mark();
  await f.runItems();
  expect(await f.rows()).toMatchObject([failed('PART_TIME_EXCLUSIVE_TYPE_EXISTS')]);
  expect(await f.terms(original)).toMatchObject([{ end_date: until }]);
  expect(await f.mark()).toEqual(before);
});

it.each(['BASELINE_CHANGED', 'SCOPE_CHANGED'])('AC-OA-08 R1 排期后原兼职换部门：%s', async (reason) => {
  const f = await fixture('scope');
  const original = await f.record();
  await f.move(original);
  await f.schedule();
  if (reason === 'BASELINE_CHANGED') {
    await f.run((tx) => editPartTime(tx, f.context(1, f.approvers.pHead.userId), original, { departmentId: f.staff }));
  } else {
    // 只追加部门快照，保留业务头 revision，单独验证超出获批范围的分支。
    await f.moveSnapshot(original, f.staff);
  }
  const current = await f.read(original);
  expect(current).toMatchObject({
    revision: reason === 'BASELINE_CHANGED' ? 2 : 1,
    fields: { departmentId: f.staff },
  });
  const before = await f.mark();
  await f.runItems();
  expect(await f.rows()).toMatchObject([failed(reason)]);
  const audits = await executionAudits(f.db, f.tenant.id, f.id);
  expect(audits.find((entry) => entry.action === 'org-adjustment.execution.started')?.after.pausedOrgIds).toEqual([]);
  expect(await f.read(original)).toEqual(current);
  expect(await f.mark()).toEqual(before);
});

it.each(['基线变化', '人员类别停用', '暂存来源'] as const)(
  'AC-OA-08 R2 兼职未写出时不阻止职位搬迁：%s',
  async (scenario) => {
    const f = await fixture('move-unused');
    const positionId = await f.job('positions', { orgId: f.target, postId: await f.job('posts') });
    const position = () => f.run((tx) => jobs.loadJobObject(tx, f.tenant.id, 'positions', positionId, E));
    const base = await position();
    const employmentType = await employmentTypeId(f.db, f.tenant.id, '职能后台');
    const original = await f.record({ employmentType });
    const source = scenario === '暂存来源' ? await f.orgItem({ is_staged: true }) : null;
    await f.row({ operation: 3, partTimeRecordId: original, departmentId: f.target, positionId }, source);
    await f.run((tx) =>
      tx.insert(orgAdjustmentPositionItems).values({
        ...f.keys,
        seq: 1,
        adjustType: 2,
        targetPositionId: positionId,
        baseVersionId: base!.versionId,
        orgId: f.staff,
      }),
    );
    await f.schedule();
    if (scenario === '基线变化') {
      await f.run((tx) =>
        editPartTime(tx, f.context(1, f.approvers.pHead.userId), original, {
          directManagerId: f.approvers.sHead.employeeId,
        }),
      );
    }
    if (scenario === '人员类别停用') {
      await f.run((tx) => tx.execute(sql`UPDATE employment_types SET enabled=false WHERE id=${employmentType}`));
    }
    await f.execute({ executors: { ...transferExecutors(allowed), part_time: await f.executor() } });
    const expected = {
      基线变化: failed('BASELINE_CHANGED'),
      人员类别停用: failed('EMPLOYMENT_TYPE_DISABLED'),
      暂存来源: { executionResult: null, createdRecordId: null },
    };
    expect(await f.rows()).toMatchObject([{ positionId, ...expected[scenario] }]);
    expect(await f.partTimeRecords()).toHaveLength(1);
    expect(await f.terms(original)).toMatchObject([{ end_date: until }]);
    const results = await tableRows(f.db, f.tenant.id, 'org_adjustment_position_items', f.id);
    expect(results).toMatchObject([{ execution_result: 1, execution_reason: null }]);
    expect((await position())?.orgId).toBe(f.staff);
  },
);
