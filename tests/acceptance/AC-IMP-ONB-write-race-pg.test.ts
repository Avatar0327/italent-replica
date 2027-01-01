/**
 * F-645 S1b-5a C9 真 PostgreSQL 双连接（普通角色 app_owner）：两行同工号、两行同原系统编码同时写。
 * 先到者写完全部步骤后停在提交前，后到者必须真的等在锁上；放行后后到者得到行错误，不是死锁或 500。
 */
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { writeOnboardRow } from '../../apps/api/src/modules/employment/onboard-write.js';
import { lockTenantInitGateShared } from '../../apps/api/src/tenant-init-gate.js';
import { issue, type Cells } from './AC-IMP-ONB-precheck-support.js';
import { rowErrors, writeWorld, type WriteWorld } from './AC-IMP-ONB-write-support.js';
import { settledOrBlocked, withHeldLock } from './support/pg-interleave.js';

const database = useTestDb();

describe.runIf(Boolean(process.env.TEST_DATABASE_URL))('AC-IMP-ONB 5a C9 两行同时写（真 PG，app_owner）', () => {
  let x: WriteWorld;
  beforeAll(async () => {
    x = await writeWorld(database().db);
  });

  it.each<[string, Cells, string]>([
    ['同工号', { C: 'Race-Code' }, 'C'],
    ['同原系统编码', { B: 'Race-Source' }, 'B'],
  ])('%s：只有一个成功，另一个报该列 CONFLICT_APPEARED', async (_name, same, column) => {
    const [first, second] = [await x.resolve(same), await x.resolve(same)];
    const [batchA, batchB] = [await x.batch(), await x.batch()];
    let winner = '';
    const outcome = await withHeldLock(
      {
        run: x.run,
        take: async (tx) => {
          await lockTenantInitGateShared(tx, x.ctx.tenantId);
          winner = await writeOnboardRow(tx, x.ctx, { id: batchA }, first);
        },
      },
      async ({ track, release }) => {
        const loser = track(x.write(second, batchB));
        expect(await settledOrBlocked(database().db, loser, 1), '后到者应等在锁上').toBe('blocked');
        await release();
        return loser.then(
          (id) => id,
          (error: unknown) => rowErrors(error),
        );
      },
    );
    expect(outcome).toEqual([issue(column, 'CONFLICT_APPEARED')]);
    expect((await x.person(winner)).mappings).toMatchObject([{ batchId: batchA }]);
    expect(await x.audits(batchB)).toEqual([]);
  });

  it('两行互不相同、同时发起：都成功', async () => {
    const rows = [await x.resolve(), await x.resolve()];
    const batchId = await x.batch();
    const ids = await Promise.all(rows.map((found) => x.write(found, batchId)));
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect((await x.person(id)).records).toHaveLength(1);
  });
});
