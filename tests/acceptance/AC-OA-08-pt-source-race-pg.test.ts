/** DEC-1441②：A 的原兼职范围授权通过后，另一连接 B 提交部门快照和新 revision，再放行 A。 */
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { editPartTime } from '../../apps/api/src/modules/employment/part-time/service.js';
import * as validation from '../../apps/api/src/modules/employment/part-time/validation.js';
import { onlyPeople } from './AC-OA-head-support.js';
import { ptCrudWorld, type PtCrudWorld } from './AC-OA-pt-crud-support.js';

const testDb = useTestDb();

async function interleave(w: PtCrudWorld, partTimeRecordId: string, apply: () => ReturnType<PtCrudWorld['apply']>) {
  const check = validation.requirePartTimeRecordScope;
  let committed = false;
  const probe = vi.spyOn(validation, 'requirePartTimeRecordScope').mockImplementationOnce(async (...args) => {
    await check(...args);
    expect(args[2].id).toBe(partTimeRecordId);
    expect(args[3]).toBe(w.a);
    const ctx = {
      tenantId: w.tenant.id,
      userId: w.hr.id,
      timezone: 'Asia/Shanghai',
      now: w.clock(),
      commandId: randomUUID(),
      expectedRevision: 1,
    };
    const changed = await w.inTenant((tx) => editPartTime(tx, ctx, partTimeRecordId, { departmentId: w.b }));
    committed = changed.changed && changed.revision === 2;
  });
  try {
    const receipt = await apply();
    expect(committed, JSON.stringify(receipt)).toBe(true);
    expect(JSON.stringify(receipt)).not.toContain(w.b);
    return receipt;
  } finally {
    probe.mockRestore();
  }
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('AC-OA-08 / 42 原兼职部门授权后并发变更（真 PG）', () => {
  it('结束行按授权时范围建行，回执与落库基线都用原版本；独立新请求重判后拒绝', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-race-end');
    const id = await w.draft([w.a]);
    const partTimeRecordId = await w.record(w.a);
    const input = { operation: 2, employeeId: w.employeeId, partTimeRecordId };
    w.access.employment = onlyPeople(w.a, w.employeeId);
    const receipt = await interleave(w, partTimeRecordId, () => w.apply(id, 'add', input));
    expect(receipt).toMatchObject({ status: 201, body: { change: { after: { baseRecordRevision: 1 } } } });
    expect(await w.rows(id)).toMatchObject([{ partTimeRecordId, baseRecordRevision: 1 }]);
    expect((await w.apply(id, 'add', input)).status).toBe(404);
  });

  it('转移行 PATCH 两侧复用原兼职版本，旧侧授权后并发改部门不影响新侧', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-race-patch');
    const id = await w.draft([w.a]);
    const partTimeRecordId = await w.record(w.a);
    const row = await w.added(id, { operation: 3, employeeId: w.employeeId, partTimeRecordId, departmentId: w.a });
    w.access.employment = onlyPeople(w.a, w.employeeId);
    const receipt = await interleave(w, partTimeRecordId, () => w.apply(id, 'patch', { positionId: null }, row.id));
    expect(receipt).toMatchObject({ status: 200, body: { change: { after: { id: row.id, baseRecordRevision: 1 } } } });
  });

  it('原部门有任职权限但不在调整范围内，400 只指向授权时的原部门', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-race-out');
    const id = await w.draft([w.subject]);
    const partTimeRecordId = await w.record(w.a);
    w.access.employment = onlyPeople(w.a, w.employeeId);
    const input = { operation: 2, employeeId: w.employeeId, partTimeRecordId };
    const receipt = await interleave(w, partTimeRecordId, () => w.apply(id, 'add', input));
    expect(receipt).toMatchObject({
      status: 400,
      error: { details: { reason: 'ORG_ADJUSTMENT_OUT_OF_RANGE', section: 'partTime', orgId: w.a } },
    });
    expect(await w.rows(id)).toEqual([]);
  });
});
