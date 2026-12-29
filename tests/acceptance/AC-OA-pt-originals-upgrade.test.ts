/** DEC-913 / DEC-1585①：用上一版结构插入草稿，只升级到本片，迁移重排后仍按标签定位。 */
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrationsFolder, sql, withTenant, type DbHandle } from '@italent/db';
import { createTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { EMP_TODAY } from './AC-EMP-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { partTimeWorld } from './AC-PT-support.js';

const suffix = '_be11e2_part_time_originals';
const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8')) as {
  entries: { tag: string }[];
};

async function upgrade(handle: DbHandle, entry: { tag: string }) {
  const folder = mkdtempSync(join(tmpdir(), 'oa-pt-upgrade-'));
  try {
    mkdirSync(join(folder, 'meta'));
    writeFileSync(join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: [entry] }));
    const file = entry.tag + '.sql';
    copyFileSync(join(migrationsFolder, file), join(folder, file));
    await handle.migrate(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

it('AC-OA-08 升级保留旧草稿，不回填结束和转移的原值，新增行受 CHECK 保护', async () => {
  const entries = journal.entries.filter(({ tag }) => tag.endsWith(suffix));
  expect(entries).toHaveLength(1);
  const handle = await createTestDb({ migrateBefore: suffix });
  try {
    const w = await partTimeWorld(handle.db, 'oa-pt-upgrade');
    const { tenantId, employeeId } = w;
    const org = w.partTimeOrg.id;
    const stop = await w.seedPartTime();
    const move = await w.seedPartTime();
    const id = randomUUID();
    const read = () =>
      withTenant(handle.db, tenantId, async (tx) =>
        resultRows<Record<string, unknown>>(
          await tx.execute(sql`SELECT * FROM org_adjustment_part_time_items WHERE adjustment_id=${id} ORDER BY seq`),
        ),
      );
    await withTenant(handle.db, tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO org_adjustments
        (id, tenant_id, code, subject, effective_date, approval_subject_org_id, created_by)
        VALUES (${id},${tenantId},${randomUUID()},'合成草稿',${EMP_TODAY},${org},${w.user.id})`);
      await tx.execute(sql`INSERT INTO org_adjustment_part_time_items
        (tenant_id, adjustment_id, employee_id, seq, operation, department_id, part_time_record_id,
         base_record_revision)
        VALUES (${tenantId},${id},${employeeId},1,1,${org},NULL,NULL),
               (${tenantId},${id},${employeeId},2,2,NULL,${stop},1),
               (${tenantId},${id},${employeeId},3,3,${org},${move},1)`);
    });
    const before = await read();
    expect(before).toHaveLength(3);
    const empty = { base_department_id: null, base_position_id: null, base_end_date: null };
    for (const key of Object.keys(empty)) expect(before[0]).not.toHaveProperty(key);
    await upgrade(handle, entries[0]!);
    expect(await read()).toEqual(before.map((row) => ({ ...row, ...empty })));
    const error = await w.attempt((tx) =>
      tx.execute(sql`UPDATE org_adjustment_part_time_items
      SET base_department_id=${org} WHERE adjustment_id=${id} AND operation=1`),
    );
    expect(error).toMatch(/^23514 org_adjustment_part_time_originals\b/);
  } finally {
    await handle.close();
  }
});
