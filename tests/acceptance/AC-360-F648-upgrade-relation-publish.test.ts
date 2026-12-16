/** DEC-913：片①已存根与源事实分开造数，实际补迁移后重建并接上差量发布。 */
import { sql, withTenant } from '@italent/db';
import { useTestDb, withCurrentWriteColumns } from '@italent/testkit';
import { expect, it } from 'vitest';
import { employmentSession } from './AC-EMP-support.js';

const database = useTestDb({ migrateBefore: '_f648_relation_publish' });

it('AC-360-F648-publish-upgrade：以源事实替换片①旧头，后续提交继续发布', async () => {
  const handle = database();
  const db = handle.db;
  const s = await withCurrentWriteColumns(db, () => employmentSession(db, 'f648-publish-upgrade'));
  const tenant = s.tenant.id;
  const manager = await withCurrentWriteColumns(db, async () => {
    const home = await s.org('任职组织', { establishedOn: '2025-01-01' });
    const employee = await s.employee('负责人');
    await s.business(
      employee.id,
      {
        kind: 'hire',
        mode: 'direct',
        effectiveDate: '2025-01-01',
        fields: { departmentId: home.id },
      },
      employee.revision,
    );
    await s.org('已读入旧根', { establishedOn: '2025-01-01', personInChargeId: employee.id });
    return employee.id;
  });
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.tenant_id', ${tenant}, true)`);
    await tx.execute(sql`SELECT f648_relation.rebuild(${tenant})`);
  });

  const assertCount = async (organizations: number) => {
    const result = await withTenant(db, tenant, (tx) =>
      tx.execute(sql`
      SELECT f648_relation_counts(${tenant}, ${manager}, '2026-10-01') AS counts
    `),
    );
    expect(Array.isArray(result) ? result : (result as { rows: unknown[] }).rows).toEqual([
      { counts: { organizations, reports: 0 } },
    ]);
  };
  await withCurrentWriteColumns(db, () =>
    s.org('源已提交而旧根未更新', { establishedOn: '2025-01-01', personInChargeId: manager }),
  );
  await assertCount(1);
  await handle.migrate();
  await assertCount(2);
  await s.org('升级后的差量', { establishedOn: '2025-01-01', personInChargeId: manager });
  await assertCount(3);
});
