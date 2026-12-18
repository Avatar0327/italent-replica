/** DEC-1040、R2-T08 §7.4 / §7.5：换负责人生成行随来源行原子执行，仅组织任职追加按页提交。 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { findCurrentRecord } from '../../apps/api/src/modules/employment/read-model.js';
import { lockEmploymentBusiness, readEmploymentEmployee } from '../../apps/api/src/modules/employment/record-store.js';
import {
  appendEmploymentState,
  createEmploymentBusiness,
} from '../../apps/api/src/modules/employment/write-service.js';
import { RUNNER_LEASE_MS } from '../../apps/api/src/modules/org-adjustment/runner-lease.js';
import { EMPTY_SCOPE, type ModuleScope } from '../../apps/api/src/modules/permission/scope-types.js';
import { setup } from './AC-OA-02-05-support.js';
import { E } from './AC-OA-exec-support.js';
import { rename } from './AC-OA-items-support.js';
import { withHeldLock } from './support/pg-interleave.js';
import { cmd } from './support/tenant-api.js';

const testDb = useTestDb();
const onlyEmployees = (...personIds: string[]): ModuleScope => ({
  ...EMPTY_SCOPE,
  hasDataPermission: true,
  terms: [{ dimension: 'reporting', orgIds: [], personIds }],
});

type World = Awaited<ReturnType<typeof setup>>;

async function approved(label: string, paginate = false, beforeItems?: (world: World) => Promise<void>) {
  const c = await setup(testDb().db, label);
  await beforeItems?.(c);
  const { w, unit, view, headChange } = c;
  const versionCount = await w.versionCount(unit);
  const before = await w.orgAt(unit);
  const pageOnly = paginate ? await w.staff(unit) : null;
  const patch = paginate ? { name: 'ZZ_组织调整后', addEmployment: true } : {};
  await w.item(view.id, headChange(patch));
  await w.submitted(view.id);
  await w.acted(view.id, w.hrbp, 'approve');
  await w.acted(view.id, w.head, 'approve');
  return { ...c, pageOnly, before, versionCount };
}

type Case = Awaited<ReturnType<typeof approved>>;
const people = (c: Case) => [c.sub1, c.sub2, c.newHead];
const source = async ({ w, view }: Case) => [...(await w.outcomes(view.id)).values()][0];
const generated = ({ w, view }: Case) => w.transferRows(view.id);
const manager = ({ w }: Case, employeeId: string) =>
  w.inTenant(async (tx) => (await findCurrentRecord(tx, w.tenant.id, employeeId, E))?.fields.directManagerId);
const added = async ({ w }: Case, employeeId: string) =>
  (await w.records(employeeId)).filter((row) => row.kind === 'org_adjustment');

async function expectWholeGroupFailed(c: Case, reason: string) {
  const { w, unit, view, oldHead, versionCount } = c;
  expect(await w.versionCount(unit), '组织版本须随生成行一起回滚').toBe(versionCount);
  expect(await w.orgAt(unit)).toEqual(c.before);
  expect(await source(c)).toMatchObject({ exec_phase: 2, execution_result: 2, execution_reason: reason });
  const rows = await generated(c);
  expect(rows).toHaveLength(3);
  for (const row of rows)
    expect(row).toMatchObject({
      exec_phase: 2,
      execution_result: 2,
      execution_reason: reason,
      created_business_id: null,
    });
  for (const id of people(c)) {
    expect(await manager(c, id)).toBe(id === c.newHead ? null : oldHead);
    expect((await w.records(id)).filter((row) => row.kind === 'transfer')).toHaveLength(0);
  }
  expect(await w.headRow(view.id)).toMatchObject({ success_count: 0, failure_count: 4, pauses: 0 });
}

it('AC-OA-02 一名生成行员工执行前失去任职范围：来源和所有生成行一起失败', async () => {
  const c = await approved('f613-scope');
  c.w.scopes.employment = onlyEmployees(c.sub2, c.newHead);

  await c.w.run();

  await expectWholeGroupFailed(c, 'APPLICANT_OUT_OF_SCOPE');
});

it('AC-OA-02 终审后一个生成行的员工 revision 变了：全组 BASELINE_CHANGED', async () => {
  const c = await approved('f613-stale');
  await c.w.inTenant((tx) =>
    tx.execute(sql`UPDATE employment_employees SET revision=revision+1
      WHERE tenant_id=${c.w.tenant.id} AND id=${c.sub2}::uuid`),
  );

  await c.w.run();

  await expectWholeGroupFailed(c, 'BASELINE_CHANGED');
});

it('AC-OA-02 终审后来源组织基线变化：同组生成行不写任职', async () => {
  const c = await approved('f613-stale-org');
  const res = await c.w.patchOrg(c.unit, { effectiveDate: '2026-10-01', shortName: 'ZZ_外部变更' });
  expect(res.status, await res.clone().text()).toBe(200);
  const versionCount = await c.w.versionCount(c.unit);
  const before = await c.w.orgAt(c.unit);

  await c.w.run();

  await expectWholeGroupFailed({ ...c, versionCount, before }, 'ORG_ADJUSTMENT_BASELINE_CHANGED');
});

it('AC-OA-02 同单改名新增任职与换负责人：到期后两种联动均成功且经理正确', async () => {
  const c = await approved('f613-rename', true);

  await c.w.run();

  expect((await generated(c)).map((row) => [row.execution_result, row.execution_reason])).toEqual([
    [1, null],
    [1, null],
    [1, null],
  ]);
  expect(await source(c)).toMatchObject({ exec_phase: 2, execution_result: 1, employment_done: 4 });
  expect(await c.w.headRow(c.view.id)).toMatchObject({ success_count: 4, failure_count: 0, pauses: 0 });
  expect(await c.w.versionCount(c.unit)).toBe(c.versionCount + 1);
  for (const id of people(c)) {
    expect(await manager(c, id)).toBe(id === c.newHead ? c.boss : c.newHead);
    expect(await added(c, id)).toHaveLength(1);
    expect((await c.w.records(id)).filter((row) => row.kind === 'transfer')).toHaveLength(1);
  }
});

it('AC-OA-02 T1 提交后接管：生成行已提交，T2 单人失败仅影响组织行的分页结果', async () => {
  const c = await approved('f613-resume', true);
  const { w, unit, view, pageOnly } = c;
  const holderToken = 'f613-resume';
  await expect(
    w.run({
      holderToken,
      hooks: {
        afterStep: () => {
          throw new Error('T1 已提交');
        },
      },
    }),
  ).rejects.toThrow('T1 已提交');

  const first = await source(c);
  expect(first).toMatchObject({ exec_phase: 1, employment_done: 0 });
  const committed = await generated(c);
  expect(committed.map((row) => [row.exec_phase, row.execution_result])).toEqual([
    [2, 1],
    [2, 1],
    [2, 1],
  ]);
  w.scopes.employment = onlyEmployees(...people(c));
  w.advance(RUNNER_LEASE_MS + 1);
  expect(await w.run({ holderToken: 'f613-resume-takeover' })).toMatchObject({ claimed: true, completed: [view.id] });

  expect(await generated(c)).toEqual(committed);
  expect(await source(c)).toMatchObject({
    exec_phase: 2,
    execution_result: 2,
    execution_reason: 'EMPLOYMENT_PARTIAL',
    executed_version_id: first!.executed_version_id,
    employment_done: 3,
    employment_failed: 1,
  });
  expect(await w.failures(view.id)).toEqual([
    { item_id: first!.id, employee_id: pageOnly, reason: 'APPLICANT_OUT_OF_SCOPE' },
  ]);
  expect(await w.headRow(view.id)).toMatchObject({ success_count: 3, failure_count: 1, pauses: 0 });
  expect(await w.versionCount(unit)).toBe(c.versionCount + 1);
  for (const id of people(c)) {
    expect(await manager(c, id)).toBe(id === c.newHead ? c.boss : c.newHead);
    expect(await added(c, id)).toHaveLength(1);
  }
});

it.runIf(Boolean(process.env.TEST_DATABASE_URL))(
  'AC-OA-02 生成行员工锁被占：来源行尚未写入，放锁后整组成功',
  async () => {
    const c = await approved('f613-lock');
    const { w, unit, view, sub2 } = c;
    const holderToken = 'f613-lock';
    await withHeldLock(
      {
        run: w.inTenant,
        take: (tx) =>
          tx.execute(sql`SELECT id FROM employment_employees WHERE tenant_id=${w.tenant.id} AND id=${sub2}::uuid
          FOR NO KEY UPDATE`),
      },
      async (lock) => {
        expect(await lock.track(w.run({ holderToken }))).toMatchObject({ stopped: 'busy', completed: [] });
        expect(await w.versionCount(unit), '生成行员工未拿到锁时，来源组织不得先写').toBe(c.versionCount);
        expect(await source(c)).toMatchObject({ exec_phase: 0, execution_result: null });
        for (const row of await generated(c))
          expect(row).toMatchObject({ exec_phase: 0, execution_result: null, created_business_id: null });
      },
    );

    expect(await w.run({ holderToken })).toMatchObject({ completed: [view.id] });
    expect(await w.headRow(view.id)).toMatchObject({ success_count: 4, failure_count: 0, pauses: 0 });
    expect(await manager(c, sub2)).toBe(c.newHead);
  },
);

it('AC-OA-02 生成调动端口拒绝：整组回滚，回执不披露员工在途调动', async () => {
  const c = await approved('f613-pending-transfer', false, async ({ w, unit, newHead }) => {
    // 此申请在生成前已批准，生成行基线仍有效；实际拒绝来自调动写入端口。
    const ctx = {
      tenantId: w.tenant.id,
      userId: w.hr.id,
      timezone: w.tenant.timezone,
      now: w.clock(),
      commandId: cmd().commandId,
      expectedRevision: 0,
    };
    await w.inTenant(async (tx) => {
      const employee = await readEmploymentEmployee(tx, ctx, newHead);
      const pending = await createEmploymentBusiness(tx, { ...ctx, expectedRevision: employee.revision }, newHead, {
        kind: 'transfer',
        mode: 'application',
        effectiveDate: '2026-12-01',
        fields: { departmentId: unit },
      });
      const business = await lockEmploymentBusiness(tx, { ...ctx, expectedRevision: pending.revision }, pending.id);
      await appendEmploymentState(tx, ctx, business, 'in_review');
      await appendEmploymentState(tx, ctx, business, 'approved');
    });
  });

  await c.w.run();

  expect(await source(c)).toMatchObject({
    execution_result: 2,
    execution_reason: 'CONFLICT',
    execution_message: '组织调整执行组未完成',
  });
  await expectWholeGroupFailed(c, 'CONFLICT');
});

it.each([false, true])('AC-OA-02 父组织分页推进子组基线，外部推进=%s', async (external) => {
  const c = await approved(`f613-cross-group-${external}`, false, async ({ w, view, top }) => {
    await w.item(view.id, rename(top, { addEmployment: true }));
  });
  const { w, view, top, unit, sub2 } = c;
  const [parent, child] = [...(await w.outcomes(view.id)).values()];
  const parentVersions = await w.versionCount(top);

  await w.run({
    hooks: {
      afterGroup: async ({ id }) => {
        if (external && id === parent!.id)
          await w.inTenant((tx) =>
            tx.execute(sql`UPDATE employment_employees SET revision=revision+1
            WHERE tenant_id=${w.tenant.id} AND id=${sub2}::uuid`),
          );
      },
    },
  });

  const outcomes = await w.outcomes(view.id);
  expect(outcomes.get(parent!.id)).toMatchObject({ execution_result: 1, employment_done: 3 });
  expect(await w.versionCount(top)).toBe(parentVersions + 1);
  const childResult = external ? 2 : 1;
  const reason = external ? 'BASELINE_CHANGED' : null;
  expect(outcomes.get(child!.id), '子组只能承认父组已提交的任职快照').toMatchObject({
    execution_result: childResult,
    execution_reason: reason,
  });
  expect(await w.versionCount(unit)).toBe(c.versionCount + (external ? 0 : 1));
  expect(await w.headRow(view.id)).toMatchObject({
    success_count: external ? 1 : 5,
    failure_count: external ? 4 : 0,
    pauses: 0,
  });
  for (const row of await generated(c)) {
    expect(row).toMatchObject({ execution_result: childResult, execution_reason: reason });
    expect(Boolean(row.created_business_id)).toBe(!external);
  }
  for (const id of people(c)) {
    const expectedManager = id === c.newHead ? (external ? null : c.boss) : external ? c.oldHead : c.newHead;
    expect(await manager(c, id)).toBe(expectedManager);
    expect(await added(c, id)).toHaveLength(1);
    expect((await w.records(id)).filter((row) => row.kind === 'transfer')).toHaveLength(external ? 0 : 1);
  }
});
