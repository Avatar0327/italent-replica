/** DEC-913：片②实库已有两代根，补迁移回填租户指向的不可变块。 */
import { sql, withTenant } from '@italent/db';
import { useTestDb, withCurrentWriteColumns } from '@italent/testkit';
import { expect, it } from 'vitest';
import { employmentSession } from './AC-EMP-support.js';

const database = useTestDb({ migrateBefore: '_f648_tenant_read_pages' });

it('AC-360-F648：片②发布的根迁移后可读，后续发布同步更新私有读页', async () => {
  const handle = database();
  const db = handle.db;
  const s = await withCurrentWriteColumns(db, () => employmentSession(db, 'f648-read-pages-upgrade'));
  const tenant = s.tenant.id;
  const manager = await withCurrentWriteColumns(db, async () => {
    const home = await s.org('任职组织', { establishedOn: '2025-01-01' });
    const employee = await s.employee('负责人');
    await s.business(
      employee.id,
      { kind: 'hire', mode: 'direct', effectiveDate: '2025-01-01', fields: { departmentId: home.id } },
      employee.revision,
    );
    await s.org('已有负责组织', { establishedOn: '2025-01-01', personInChargeId: employee.id });
    return employee.id;
  });
  const readTable = () =>
    db.execute(sql`SELECT to_regclass(${`f648_relation.p_${tenant.replaceAll('-', '')}`})::text IS NOT NULL AS exists`);
  const rows = (raw: unknown) => (Array.isArray(raw) ? raw : (raw as { rows: unknown[] }).rows);
  expect(rows(await readTable())).toEqual([{ exists: false }]);
  await handle.migrate();
  expect(rows(await readTable())).toEqual([{ exists: true }]);

  const readCounts = () =>
    withTenant(db, tenant, (tx) =>
      tx.execute(sql`SELECT f648_relation_counts(${tenant}, ${manager}, '2026-10-01') AS counts`),
    );
  expect(rows(await readCounts())).toEqual([{ counts: { organizations: 1, reports: 0 } }]);
  await s.org('新提交负责组织', { establishedOn: '2026-01-01', personInChargeId: manager });
  expect(rows(await readCounts())).toEqual([{ counts: { organizations: 2, reports: 0 } }]);
});
