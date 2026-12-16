/** BE-11e2-1a，R2-T08 §2.3 / §2.5 / §2.6。只验证持久化，结束日由后续写入口计算。 */
import { randomUUID } from 'node:crypto';
import { orgAdjustmentOrgItems, orgAdjustmentPositionItems, orgAdjustments, sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { resultRows } from './AC-ORG-people-support.js';
import { partTimeWorld } from './AC-PT-support.js';

const testDb = useTestDb();

async function fixture(label: string) {
  const w = await partTimeWorld(testDb().db, label);
  const { tenantId, employeeId } = w;
  const departmentId = w.partTimeOrg.id;
  const header = () => ({
    tenantId,
    id: randomUUID(),
    code: randomUUID(),
    subject: '兼职调整',
    effectiveDate: '2026-11-01',
    approvalSubjectOrgId: departmentId,
    createdBy: w.user.id,
  });
  const first = header();
  const second = header();
  const adjustmentId = first.id;
  const item = { tenantId, adjustmentId, seq: 1, adjustType: 1 };
  const department = randomUUID();
  const position = randomUUID();
  await withTenant(w.db, tenantId, async (tx) => {
    await tx.insert(orgAdjustments).values([first, second]);
    await tx.insert(orgAdjustmentOrgItems).values({ ...item, id: department });
    await tx.insert(orgAdjustmentPositionItems).values({ ...item, id: position, orgItemId: department });
  });
  const base = { tenant_id: tenantId, adjustment_id: adjustmentId, employee_id: employeeId, seq: 1, operation: 1 };
  const insert = (fields: Record<string, unknown>, tenant = tenantId) => {
    const row = { ...base, ...fields };
    const keys = sql.join(
      Object.keys(row).map((key) => sql.identifier(key)),
      sql`, `,
    );
    const values = sql.join(
      Object.values(row).map((value) => sql`${value}`),
      sql`, `,
    );
    return w.attempt(
      (tx) => tx.execute(sql`INSERT INTO org_adjustment_part_time_items (${keys}) VALUES (${values})`),
      tenant,
    );
  };
  const read = (tenant = tenantId) =>
    withTenant(w.db, tenant, async (tx) =>
      resultRows(
        await tx.execute(sql`SELECT operation, end_date::text, base_record_revision, exec_phase,
      execution_result, execution_reason, execution_message, created_record_id
      FROM org_adjustment_part_time_items WHERE adjustment_id = ${adjustmentId} ORDER BY seq`),
      ),
    );
  const add = { department_id: departmentId };
  const refs = { department_item_id: department, position_item_id: position, generated_by_item_id: department };
  return { w, insert, read, add, refs, otherId: second.id };
}

it('AC-OA-08：新增无基线，结束、转移存兼职记录及业务头版本，结束日与执行结果可读回', async () => {
  const { w, insert, add, refs, read } = await fixture('oa-pt-rows');
  const record = await w.seedPartTime();
  const end = { operation: 2, part_time_record_id: record, base_record_revision: 1, end_date: '2026-10-31' };
  const created = await w.seedPartTime({ startDate: '2026-11-01' });
  expect(await insert({ ...add, created_record_id: created, exec_phase: 2, execution_result: 1 })).toBeUndefined();
  expect(await insert({ ...end, seq: 2 })).toBeUndefined();
  expect(
    await insert({ ...end, ...refs, operation: 3, seq: 3, part_time_record_id: await w.seedPartTime() }),
  ).toBeUndefined();
  expect(await read()).toMatchObject([
    { operation: 1, base_record_revision: null, exec_phase: 2, execution_result: 1, created_record_id: created },
    {
      operation: 2,
      end_date: '2026-10-31',
      exec_phase: 0,
      execution_result: null,
      execution_reason: null,
      execution_message: null,
    },
    { operation: 3, base_record_revision: 1, created_record_id: null },
  ]);
  expect(await insert(add)).toMatch(/^23505/);
});

it('AC-OA-08：拒绝非法枚举、缺失或混用的基线、目标引用冲突和错误的员工归属', async () => {
  const { w, insert, add, refs, otherId } = await fixture('oa-pt-check');
  const record = await w.seedPartTime();
  const end = { operation: 2, part_time_record_id: record, base_record_revision: 1 };
  expect(await insert({ ...end, ...add, operation: 4 })).toMatch(/^23514 org_adjustment_part_time_operation\b/);
  for (const row of [
    { operation: 1 },
    { ...end, operation: 3 },
    { ...add, seq: 0 },
    { ...add, execution_result: 3 },
    { ...add, exec_phase: 1 },
    { ...add, part_time_record_id: record },
    { ...add, base_record_revision: 1 },
    { ...add, operation: 3 },
    { ...end, part_time_record_id: null },
    { ...end, base_record_revision: null },
    { ...end, base_record_revision: 0 },
    { ...add, ...refs },
    { ...refs, position_id: randomUUID() },
  ])
    expect(await insert(row), JSON.stringify(row)).toMatch(/^23514/);
  const employee_id = (await w.employee('另一员工')).id;
  expect(await insert({ ...end, employee_id })).toMatch(/^23503/);
  expect(await insert({ ...add, employee_id, created_record_id: record })).toMatch(/^23503/);
  for (const row of [
    { department_item_id: refs.department_item_id },
    { ...add, position_item_id: refs.position_item_id },
    { ...add, generated_by_item_id: refs.generated_by_item_id },
  ])
    expect(await insert({ ...row, adjustment_id: otherId })).toMatch(/^23503/);
});

it.each(['position_id', 'position_item_id', 'created_record_id'] as const)(
  'AC-OA-08：结束兼职不得写入 %s',
  async (field) => {
    const { w, insert, refs } = await fixture('oa-pt-end');
    const end = { operation: 2, part_time_record_id: await w.seedPartTime(), base_record_revision: 1 };
    const values = {
      position_id: randomUUID(),
      position_item_id: refs.position_item_id,
      created_record_id: await w.seedPartTime({ startDate: '2026-11-01' }),
    };
    await withTenant(w.db, w.tenantId, (tx) =>
      tx.execute(sql`INSERT INTO job_position_objects(id, tenant_id) VALUES (${values.position_id}, ${w.tenantId})`),
    );
    expect(await insert({ ...end, [field]: values[field] })).toMatch(/^23514 org_adjustment_part_time_end_only\b/);
  },
);

it('AC-OA-08：强制 RLS，其他租户看不到也不能代写，不接受外租户员工或部门', async () => {
  const { w, insert, add, read } = await fixture('oa-pt-scope');
  const other = await partTimeWorld(w.db, 'oa-pt-other');
  expect(
    resultRows(
      await w.db.execute(sql`SELECT relrowsecurity, relforcerowsecurity FROM pg_class
    WHERE oid = to_regclass('public.org_adjustment_part_time_items')`),
    ),
  ).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  expect(await insert(add)).toBeUndefined();
  expect(await read(other.tenantId)).toEqual([]);
  expect(await insert({ ...add, seq: 2 }, other.tenantId)).toMatch(/^42501/);
  expect(await insert({ ...add, seq: 2, employee_id: other.employeeId })).toMatch(/^23503/);
  expect(await insert({ seq: 2, department_id: other.partTimeOrg.id })).toMatch(/^23503/);
});
