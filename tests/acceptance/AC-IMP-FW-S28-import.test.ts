import './support/exit-gate-enforced.js';
import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { lockTenantInitGateShared } from '../../apps/api/src/tenant-init-gate.js';
import { createEmployee } from '../../apps/api/src/modules/employment/employees.js';
import { drainImports } from '../../apps/api/src/modules/employment/exit-import-worker.js';
import { ImportKindRegistry } from '../../apps/api/src/modules/employment/import-kind.js';
import { importWorld } from './AC-DM-30-support.js';
import { exclusive, underGate } from './AC-IMP-FW-gate-support.js';

const database = useTestDb();

it('S-28 建档仅断言本租户 gate，无锁时即使调用方捕获错误也零写入，共享与排他均可建', async () => {
  const { db } = database();
  const w = await importWorld(db, 'gate-assert');
  const { tenantId, session } = w;
  const before = await w.employeeCount();
  for (const lock of ['none', 'foreign', 'shared', 'exclusive']) {
    await withTenant(db, tenantId, async (tx) => {
      if (lock === 'shared') await lockTenantInitGateShared(tx, tenantId);
      if (lock === 'exclusive') await tx.execute(exclusive(tenantId));
      if (lock === 'foreign') await tx.execute(exclusive(randomUUID()));
      const ctx = {
        tenantId,
        userId: session.user.id,
        timezone: session.tenant.timezone,
        now: new Date(),
        commandId: randomUUID(),
        expectedRevision: 0,
      };
      const result = createEmployee(tx, ctx, { code: null, name: '合成甲' });
      if (lock === 'none' || lock === 'foreign') await expect(result).rejects.toThrow('tenant_init_gate');
      else await expect(result).resolves.toMatchObject({ name: '合成甲' });
    });
    if (lock === 'none' || lock === 'foreign') expect(await w.employeeCount()).toBe(before);
  }
  expect(await w.employeeCount()).toBe(before + 2);
});

it('S-28 离职导入逐行事务首句取共享 gate，排他释放后完成建档', async () => {
  const { db } = database();
  const w = await importWorld(db, 'gate-exit');
  const d = await w.dept('合成部门');
  const id = await underGate(db, w.tenantId, 'create', () => w.imported([w.row(1, d.code)]));
  expect(await w.rowsOfBatch(id)).toMatchObject([{ status: 'succeeded', employee_id: expect.any(String) }]);
});

it.each(['onboard', 'tenant', 'assignment'] as const)('S-28 %s 只有可能建档的写单元首句取共享 gate', async (kind) => {
  const { db } = database();
  const w = await importWorld(db, 'gate-' + kind);
  const id = randomUUID();
  const registry = new ImportKindRegistry();
  registry.register({
    kind,
    columns: [],
    parseRow: (row) => row,
    precheckUnit: async () => {},
    writeUnit: async () => {},
    authorize: async () => true,
    reasonText: (reason) => reason,
    purge: async () => {},
  });
  await w.q(sql`INSERT INTO exit_import_batches (tenant_id,id,command_id,submitted_by,file_name,kind,total)
    VALUES (${w.tenantId},${id},${id},${w.session.user.id},'test.xlsx',${kind},1)`);
  await w.q(sql`INSERT INTO import_row_results (tenant_id,batch_id,sheet,row_no) VALUES (${w.tenantId},${id},'A',1)`);
  await underGate(db, w.tenantId, kind === 'assignment' ? 'link' : 'create', () =>
    drainImports(db, w.tenantId, registry),
  );
  expect(await w.batchOf(id)).toMatchObject({ status: 'completed', created_count: 1 });
});
