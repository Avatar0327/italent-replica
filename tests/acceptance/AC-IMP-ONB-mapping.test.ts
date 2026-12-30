import { randomUUID } from 'node:crypto';
import { type Db, exportTenantBackup, pgErrorCode, sql, withTenant } from '@italent/db';
import { createTestDb, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { newUser, provisioned, seedOperator } from './support/platform-api.js';
import { cmd, seedTenantWithMember, tenantApi } from './support/tenant-api.js';
import { restoreTenant } from './support/tenant-restore.js';

const database = useTestDb();
const table = 'employee_import_mappings';

function query(db: Db, tenantId: string) {
  return (statement: ReturnType<typeof sql>) =>
    withTenant(db, tenantId, async (tx) => {
      const result = await tx.execute(statement);
      return Array.isArray(result) ? Array.from(result) : (result as { rows: unknown[] }).rows;
    });
}

async function ready(db: Db, tenantId: string) {
  const run = query(db, tenantId);
  expect(await run(sql`SELECT to_regclass(${table})::text AS name`)).toEqual([{ name: table }]);
}

async function seed(db: Db, tenantId: string, user: string) {
  const batch = randomUUID();
  const employee = randomUUID();
  const run = query(db, tenantId);
  await run(sql`INSERT INTO exit_import_batches (tenant_id,id,kind,command_id,submitted_by,file_name,total)
    VALUES (${tenantId},${batch},'onboard',${batch},${user},'test.xlsx',1)`);
  const addEmployee = (id: string) =>
    run(sql`INSERT INTO employment_employees (tenant_id,id,code,name)
    VALUES (${tenantId},${id},${id},'合成人员')`);
  await addEmployee(employee);
  const map = (code: string, id = employee, source = batch) =>
    run(sql`INSERT INTO employee_import_mappings (tenant_id,source_code,employee_id,batch_id)
      VALUES (${tenantId},${code},${id},${source})`);
  return { tenantId, run, batch, employee, addEmployee, map };
}

async function fixture(db: Db) {
  const { tenant, user } = await seedTenantWithMember(db, 'mapping');
  return seed(db, tenant.id, user.id);
}

async function refused(operation: Promise<unknown>, code: string) {
  expect(await operation.then(() => 'accepted', pgErrorCode)).toBe(code);
}

const read = sql`SELECT tenant_id,source_code,employee_id,batch_id,created_at::text
  FROM employee_import_mappings ORDER BY source_code`;

it('AC-IMP-ONB V8 T-02/T-09 强制隔离，两个复合外键均拒绝跨租户，同码独立且保留大小写', async () => {
  const { db } = database();
  const a = await fixture(db);
  const b = await fixture(db);
  await ready(db, a.tenantId);
  expect(
    await a.run(sql`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid=${table}::regclass`),
  ).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  await refused(a.map('X', b.employee), '23503');
  await refused(a.map('X', a.employee, b.batch), '23503');
  await a.map('Src-A');
  expect(await b.run(read)).toEqual([]);
  await b.map('Src-A');
  const other = randomUUID();
  await a.addEmployee(other);
  await refused(a.map('Src-A', other), '23505');
  await refused(a.map('different'), '23505');
  await a.map('src-a', other);
  expect(await a.run(read)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ source_code: 'Src-A', employee_id: a.employee }),
      expect.objectContaining({ source_code: 'src-a', employee_id: other }),
    ]),
  );
  expect(await b.run(read)).toEqual([expect.objectContaining({ employee_id: b.employee })]);
});

it('AC-IMP-ONB V8 应用账号不可改删，属主也不能物理删除有映射的员工', async () => {
  const { db } = database();
  const a = await fixture(db);
  await ready(db, a.tenantId);
  await a.map('A');
  await refused(a.run(sql`UPDATE employee_import_mappings SET source_code='B'`), '42501');
  await refused(a.run(sql`DELETE FROM employee_import_mappings`), '42501');
  await refused(
    withTenant(db, a.tenantId, async (tx) => {
      await tx.execute(sql`RESET ROLE`);
      await tx.execute(sql`DELETE FROM employment_employees WHERE tenant_id=${a.tenantId} AND id=${a.employee}`);
    }),
    // 0013 的 BEFORE DELETE 语句触发器先于行级外键执行。V9 另核员工复合外键的删除动作。
    '55000',
  );
  expect(await a.run(read)).toHaveLength(1);
});

async function definition(run: ReturnType<typeof query>) {
  return {
    columns: await run(sql`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema='public' AND table_name=${table} ORDER BY ordinal_position`),
    constraints: await run(sql`SELECT conname,pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid=${table}::regclass ORDER BY conname`),
    flags: await run(sql`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid=${table}::regclass`),
    policies: await run(sql`SELECT policyname,cmd,roles::text,qual,with_check FROM pg_policies
      WHERE tablename=${table} ORDER BY policyname`),
    grants: await run(sql`SELECT privilege_type FROM information_schema.role_table_grants
      WHERE table_name=${table} AND grantee='app_user' ORDER BY privilege_type`),
  };
}

it('AC-IMP-ONB V9 同一迁移升级与全新库的列、约束、策略和授权一致，不碰已有员工和批次', async () => {
  const fresh = await fixture(database().db);
  await ready(database().db, fresh.tenantId);
  const expected = await definition(fresh.run);
  expect(expected.grants).toEqual([{ privilege_type: 'INSERT' }, { privilege_type: 'SELECT' }]);
  expect(expected.policies.length).toBeGreaterThan(0);
  expect(expected.constraints).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        pg_get_constraintdef: expect.stringContaining(
          'FOREIGN KEY (tenant_id, employee_id) REFERENCES employment_employees(tenant_id, id) ON DELETE RESTRICT',
        ),
      }),
    ]),
  );
  const old = await createTestDb({ migrateBefore: '_f645_employee_import_mappings' });
  try {
    const a = await fixture(old.db);
    expect(await a.run(sql`SELECT to_regclass(${table}) AS name`)).toEqual([{ name: null }]);
    const data = () =>
      a.run(sql`SELECT to_jsonb(e) AS employee,to_jsonb(b) AS batch
      FROM employment_employees e JOIN exit_import_batches b USING (tenant_id)`);
    const before = await data();
    expect(before).toHaveLength(1);
    await old.migrate();
    expect(await definition(a.run)).toEqual(expected);
    expect(await data()).toEqual(before);
    expect(await a.run(read)).toEqual([]);
    await a.map('old');
  } finally {
    await old.close();
  }
});

it('AC-IMP-ONB V10 整租户备份恢复保留映射、首次批次和创建时刻', { timeout: 90_000 }, async () => {
  const { db } = database();
  const operator = await seedOperator(db);
  const admin = await newUser(db, 'mapping-admin');
  const { tenant } = await provisioned(tenantApi(db, { authorize: undefined }), operator, {
    firstAdminUserId: admin.id,
    exceptionAdminUserId: admin.id,
  });
  const a = await seed(db, tenant.id, admin.id);
  await ready(db, tenant.id);
  await a.map('Source-A');
  const before = await a.run(read);
  expect(before).toEqual([expect.objectContaining({ employee_id: a.employee, batch_id: a.batch })]);
  const backup = await exportTenantBackup(db, { tenantId: tenant.id, codeVersion: 'mapping' }, cmd(operator.id));
  expect(backup.tables[table]).toHaveLength(1);
  const isolated = await createTestDb();
  try {
    const report = await restoreTenant(
      isolated.db,
      {
        backup,
        live: db,
        attachments: { sha256: async () => null },
      },
      cmd(operator.id),
    );
    expect(report.ok).toBe(true);
    expect(await query(isolated.db, tenant.id)(read)).toEqual(before);
  } finally {
    await isolated.close();
  }
});
