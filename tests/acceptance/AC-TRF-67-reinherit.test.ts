/**
 * AC-TRF-67 DEC-975 阶段②重继承：HR 同值确认工作地后，前驱经不传播的编辑改值；迟到业务在新位置实际重继承时
 * 取最新前驱值，保留此前的确认历史（S3 的 carry-only 只管 #11 顺延，不管区间内有记录的重建）。
 */
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { resultRows } from './AC-ORG-people-support.js';
import { activationWorld } from './AC-TRF-activation-support.js';

const database = useTestDb();

it('AC-TRF-67 DEC-975：确认工作地后前驱改值，区间内有记录的迟到落地取最新前驱值，确认历史保留', async () => {
  const db = database().db;
  const w = await activationWorld(db, 'f036-s5p-67-reinherit');
  const { employee, hire } = await w.hired();
  const late = await w.session.business(
    employee.id,
    { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-05', fields: { departmentId: w.to.id } },
    hire.employeeRevision,
  );
  w.session.setNow('2026-10-02T03:45:00.000Z');
  const confirmed = await w.session.request('PATCH', `/records/${late.id}`, {
    ifMatch: late.revision,
    body: { fields: { place: '原地点' } },
  });
  expect(confirmed.status, await confirmed.clone().text()).toBe(200);
  const predecessor = await w.business(hire.id);
  const edited = await w.session.request('POST', '/records/batch-edit', {
    body: {
      items: [{ id: predecessor.id, revision: predecessor.revision }],
      patch: { fields: { place: '前驱新地点' } },
    },
  });
  expect(edited.status, await edited.clone().text()).toBe(200);
  // 区间内的独立业务：迟到落地不再因它转人工，而是重建。独立业务不重新折叠（§6.3），它的工作地是自己保存的值：
  // 保存时由 HR 显式填成前驱的新值，L 在新位置（排在它之后）继承的就是这条最新前驱的值。
  w.session.setNow('2026-10-06T01:00:00Z');
  await w.session.business(
    employee.id,
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-10-06',
      fields: { remarks: '区间内业务', place: '前驱新地点' },
    },
    (await w.session.getEmployee(employee.id)).revision,
  );

  expect(await w.runScheduler('2026-10-08T01:00:00Z')).toMatchObject({ failed: [], errors: [] });
  expect(await w.session.record(late.id, '2026-10-08')).toMatchObject({
    effectiveDate: '2026-10-08',
    fields: { departmentId: w.to.id, place: '前驱新地点' },
  });
  const origins = await withTenant(db, w.session.tenant.id, async (tx) =>
    resultRows<{ kind: string; value: unknown }>(
      await tx.execute(sql`SELECT origin_kind AS kind, value FROM employment_field_origins
        WHERE tenant_id=${w.session.tenant.id} AND business_id=${late.id} AND field_code='preset:place' ORDER BY seq`),
    ),
  );
  // 此前的确认历史仍在台账里；explicit 不因重继承多出工作地。
  expect(origins).toContainEqual({ kind: 'hr-record', value: '原地点' });
});
