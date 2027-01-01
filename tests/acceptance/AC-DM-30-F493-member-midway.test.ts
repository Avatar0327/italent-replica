/**
 * F-645 S1b-5b 对照：离职导入做到一半，提交人被移出租户，结果与接入人员导入前一样。
 * 离职导入只在领批时复核一次（AC-DM-30-F493-16③），中途不再复核；失权停批只用于新框架的人员导入。
 */
import './support/exit-gate-enforced.js';
import { useTestDb } from '@italent/testkit';
import { afterEach, expect, it } from 'vitest';
import { installExitImportTestHooks } from '../../apps/api/src/modules/employment/exit-import-worker.js';
import { importWorld } from './AC-DM-30-support.js';

const database = useTestDb();
afterEach(() => installExitImportTestHooks(database().db, {}));

it('AC-IMP-ONB 5b C4 对照：离职导入做完第 1 行后提交人被移出租户，其余行照常写完，批次 completed', async () => {
  const { db } = database();
  const x = await importWorld(db, '5b-mid');
  const d = await x.dept('中途撤成员部门');
  const removed: unknown[] = [];
  const doneBefore: unknown[] = [];
  installExitImportTestHooks(db, {
    beforeRow: async (rowNo) => {
      if (rowNo !== 2) return;
      doneBefore.push(await x.employeeCount());
      removed.push(
        ...(await x.q(x.sql`UPDATE tenant_memberships SET status='revoked' WHERE tenant_id=${x.tenantId}
          AND user_id=${x.session.user.id}::uuid AND status='active' RETURNING status`)),
      );
    },
  });
  const response = await x.submit([1, 2, 3].map((n) => x.row(n, d.code)));
  expect(response.status, await response.clone().text()).toBe(202);
  const { batchId } = (await response.json()) as { batchId: string };
  await x.settle();

  expect({ doneBefore, removed }).toEqual({ doneBefore: [1], removed: [{ status: 'revoked' }] });
  const written = { status: 'succeeded', errors: [], employee_id: expect.any(String) };
  expect(await x.rowsOfBatch(batchId)).toMatchObject([1, 2, 3].map((n) => ({ row_no: n, ...written })));
  expect(await x.batchOf(batchId)).toMatchObject({
    ...{ status: 'completed', attempts: 1, last_error: null },
    ...{ created_count: 3, error_row_count: 0, error_count: 0 },
  });
  expect(await x.employeeCount()).toBe(3);
});
