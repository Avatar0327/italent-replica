/**
 * F-544（DEC-962 U11）：6.32「一个月内离职各部门占比」规格口径是正式员工、不含实习生
 * （规格 35 F-431 ②）；后端统一裁剪，概览数字、部门占比与明细同一候选。
 * 6.29 等其他离职组件仍含实习生（内部员工 + 实习生）。期望值是手写的人员 ID 集合。
 */
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { ids } from './AC-HA-13a-support.js';
import { MOVEMENT_BASE as BASE, movementClient, movementWorld, type MovementWorld } from './AC-HA-13b-support.js';

const database = useTestDb();
const AS_OF = 'asOf=2026-10-06';

describe('AC-HA-F544 6.32 不含实习生', () => {
  let w: MovementWorld;
  let c: ReturnType<typeof movementClient>;
  beforeAll(async () => {
    w = await movementWorld(database().db);
    c = movementClient(w.db, w.who);
  }, 600_000);

  it('AC-HA-F544-01 入职 15 天即离职的实习生不计入 6.32，正式员工计入；数字 = 部门占比分母 = 明细', async () => {
    const intern = await w.hire('短期实习生', '2026-09-20', w.E, { employType: 'intern' });
    const regular = await w.hire('短期正式员工', '2026-09-25', w.E);
    await w.leave(intern.id, '2026-10-05', { type: w.T.vol });
    await w.leave(regular.id, '2026-10-04', { type: w.T.vol });
    const { p } = w;
    // 全公司：三十天离职的 m30 + 本例正式员工；实习生不计
    await c.expectCount(BASE, '6.32', ids(p.m30, regular), AS_OF);
    await c.expectCount(BASE, '6.32', ids(regular), AS_OF, w.E.id);
    await c.expectCount(BASE, '6.32', ids(regular), `${AS_OF}&departmentId=${w.E.id}`);
    expect(await c.group('6.32', AS_OF, w.E.id)).toMatchObject({ count: 1, ratio: 0.5 });
    // 其他离职组件仍含实习生
    await c.expectCount(BASE, '6.29', ids(intern, regular), `${AS_OF}&departmentId=${w.E.id}`);
  });
});
