/** AC-OA-42：申请单锁不覆盖原兼职，通过独立 PG 连接在范围复核与错误折叠间改回原部门。 */
import { randomUUID } from 'node:crypto';
import { sql, type Tx } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { editPartTime } from '../../apps/api/src/modules/employment/part-time/service.js';
import * as items from '../../apps/api/src/modules/org-adjustment/part-time-items.js';
import { expectError, only } from './AC-OA-head-support.js';
import { ptCrudWorld } from './AC-OA-pt-crud-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const out = 'ORG_ADJUSTMENT_OUT_OF_RANGE';
const pid = async (tx: Tx) =>
  resultRows<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid;

describe.skipIf(!process.env.TEST_DATABASE_URL)('AC-OA-42 原部门在折叠前从范围外改回范围内', () => {
  it.each(['check', 'patch'])('%s 按行提示，不暴露范围外的原部门', async (route) => {
    const w = await ptCrudWorld(testDb().db, 'pt-fold-race');
    const id = await w.draft([w.a]);
    const record = await w.record(w.a);
    const row = await w.added(id, { employeeId: w.employeeId, operation: 2, partTimeRecordId: record });
    const before = await w.state(id);
    const actor = await w.member('合成兼职维护员');
    const move = (departmentId: string, expectedRevision: number) =>
      w.inTenant(async (tx) => {
        const ctx = {
          tenantId: w.tenant.id,
          userId: actor,
          timezone: 'Asia/Shanghai',
          now: w.clock(),
          commandId: randomUUID(),
          expectedRevision,
        };
        const edited = await editPartTime(tx, ctx, record, { departmentId });
        expect(edited).toMatchObject({ changed: true, revision: expectedRevision + 1 });
        return pid(tx);
      });
    await move(w.b, 1);
    w.access.org = only(w.a, w.subject);
    const read = items.partTimeSources;
    let committed = false;
    const probe = vi.spyOn(items, 'partTimeSources').mockImplementationOnce(async (...args) => {
      const first = await read(...args);
      expect(first.get(record)?.departmentId).toBe(w.b);
      const reader = await pid(args[0]);
      expect(await move(w.a, 2)).not.toBe(reader);
      committed = true;
      return first;
    });
    try {
      const response =
        route === 'check' ? await w.check(id) : await w.patch(id, { adjustmentRange: [w.a] }, before.revision);
      expect(committed, await response.clone().text()).toBe(true);
      const issue = { section: 'partTime', itemId: row.id, reason: out };
      if (route === 'check') {
        expect(response.status).toBe(200);
        expect(await response.clone().json()).toMatchObject({
          valid: false,
          errors: expect.arrayContaining([expect.objectContaining(issue)]),
        });
      } else {
        await expectError(response, 400, 'VALIDATION_FAILED', out);
        expect(await response.clone().json()).toMatchObject({ error: { details: { items: [issue] } } });
      }
      const text = await response.text();
      expect(text).not.toContain(w.b);
      expect(text).not.toContain('"orgId"');
      expect(await w.state(id)).toEqual(before);
    } finally {
      probe.mockRestore();
    }
  });
});
