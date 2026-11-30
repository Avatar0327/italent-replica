/**
 * F-546（DEC-962 U13）：B50 3.1.36 与 B54 组织编制统计的实有人员 / 缺编 / 执行率按编制对象所属方案的占编人员范围算，
 * 与预增 / 预减同一个 matchesOccupancy（空范围 = 全部在职；多条范围按并集；范围内条件字段须全部命中）。
 * 例：只计内部员工的方案，组织内 1 内部 + 1 实习生 → 实有 1（不是 2）。期望值是手写数字。
 * 3.1.36 与 B54 同源，每个场景两处都断言。
 */
import './support/exit-gate-enforced.js';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { ids } from './AC-HA-13a-support.js';
import { MOVEMENT_BASE, movementClient, movementWorld, type MovementWorld } from './AC-HA-13b-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const DAY = '2026-10-06';

describe('AC-HA-F546 编制实有人员按方案占编条件', () => {
  let w: MovementWorld;
  beforeAll(async () => {
    w = await movementWorld(database().db);
  }, 600_000);
  const name = (value: string) => `${value}-${uniqueSuffix()}`;

  /** 一个组织 + 一套方案 + 一个本级编制 10 的编制对象；返回组织与编制对象 ID。 */
  async function setup(
    occupancyRanges: Record<string, unknown>[],
    excludedOrgIds: string[] = [],
    existing?: { id: string },
  ) {
    const org = existing ?? (await w.org(name('占编组织')));
    const scheme = await w.call('POST', '/api/tenant/establishment/schemes', {
      ifMatch: 0,
      body: {
        name: name('占编方案'),
        periodType: 'annual',
        maintenanceMode: 'local',
        startDate: '2026-01-01',
        occupancyRanges,
        excludedOrgIds,
      },
    });
    expect(scheme.status, await scheme.clone().text()).toBe(201);
    const capacity = await w.call('POST', '/api/tenant/establishment/capacities', {
      ifMatch: 0,
      body: {
        orgId: org.id,
        schemeId: ((await scheme.json()) as { id: string }).id,
        periodStart: '2026-01-01',
        localCapacity: 10,
        strictControl: false,
      },
    });
    expect(capacity.status, await capacity.clone().text()).toBe(201);
    return { org, id: ((await capacity.json()) as { id: string }).id };
  }
  /** 3.1.36 分组与 B54 行同源：实有 / 缺编 / 执行率一致。 */
  async function expectActual(id: string, actual: number) {
    const columns = { vacancy: 10 - actual, executionRate: actual / 10 };
    const group = await movementClient(w.db, w.who).group('3.1.36', `asOf=${DAY}`, id);
    expect(group, '3.1.36').toMatchObject({ count: actual, ...columns });
    const report = await movementClient(w.db, w.who).report('establishment', `asOf=${DAY}`);
    const cells = report.tables![0]!.rows.find((row) => row.key === id)!.cells;
    expect(cells, 'B54').toMatchObject({ actual, ...columns });
  }

  it('AC-HA-F546-01 只计内部员工的方案：1 内部 + 1 实习生 → 实有 1，缺编 9，执行率 0.1', async () => {
    const s = await setup([{ employmentType: 'internal' }]);
    await w.hire(name('内部'), '2026-02-01', s.org);
    await w.hire(name('实习'), '2026-02-01', s.org, { employType: 'intern' });
    await expectActual(s.id, 1);
  });

  it('AC-HA-F546-02 没有占编条件的方案沿用内部员工 + 实习生：实有 2', async () => {
    const s = await setup([]);
    await w.hire(name('内部'), '2026-02-01', s.org);
    await w.hire(name('实习'), '2026-02-01', s.org, { employType: 'intern' });
    await expectActual(s.id, 2);
  });

  it('AC-HA-F546-03 多条范围按并集：内部 + 实习 两条范围都计', async () => {
    const s = await setup([{ employmentType: 'internal' }, { employmentType: 'intern' }]);
    await w.hire(name('内部'), '2026-02-01', s.org);
    await w.hire(name('实习'), '2026-02-01', s.org, { employType: 'intern' });
    await expectActual(s.id, 2);
  });

  it('AC-HA-F546-04 范围带条件字段：只计序列命中的内部员工', async () => {
    const s = await setup([{ employmentType: 'internal', conditions: { sequenceId: [w.S1.id] } }]);
    await w.hire(name('序列内'), '2026-02-01', s.org, { sequenceId: w.S1.id });
    await w.hire(name('序列外'), '2026-02-01', s.org);
    await w.hire(name('实习同序列'), '2026-02-01', s.org, { employType: 'intern', sequenceId: w.S1.id });
    await expectActual(s.id, 1);
  });

  it('AC-HA-F546-05 范围里没有任何在职人员的雇佣关系：实有 0，缺编 10', async () => {
    const s = await setup([{ employmentType: 'intern' }]);
    await w.hire(name('内部'), '2026-02-01', s.org);
    await expectActual(s.id, 0);
  });

  it('AC-HA-F546-06 方案明确只计外部人员：1 个外部人员在职 → 实有 1，缺编 9，执行率 0.1；内部员工不计', async () => {
    const s = await setup([{ employmentType: 'external' }]);
    const external = await w.hire(name('外部'), '2026-02-01', s.org, { employType: 'external' });
    await w.hire(name('内部'), '2026-02-01', s.org);
    await expectActual(s.id, 1);
    await movementClient(w.db, w.who).expectCount(MOVEMENT_BASE, '3.1.36', ids(external), `asOf=${DAY}`, s.id);
  });

  it('AC-HA-F546-07 方案纳入外部人员时预减也计外部人员；没配范围的默认方案不计外部人员', async () => {
    const dest = await w.org(name('外部调入组织'));
    const included = await setup([{ employmentType: 'internal' }, { employmentType: 'external' }]);
    const byDefault = await setup([]);
    for (const s of [included, byDefault]) {
      const person = await w.hire(name('外部'), '2026-02-01', s.org, { employType: 'external' });
      await w.transfer(person.id, '2026-10-15', dest);
    }
    const client = movementClient(w.db, w.who);
    // 纳入外部：实有 1、预减 1，缺编 = 10 - 1 + 1
    expect(await client.group('3.1.36', `asOf=${DAY}`, included.id), '纳入外部').toMatchObject({
      count: 1,
      pendingOut: 1,
      vacancy: 10,
    });
    // 默认口径（内部 + 实习生）：外部人员既不占编也不预减
    expect(await client.group('3.1.36', `asOf=${DAY}`, byDefault.id), '默认方案').toMatchObject({
      count: 0,
      pendingOut: 0,
      vacancy: 10,
    });
  });

  it('AC-HA-F546-08 实有人员扣除方案的不占编组织：父组织 1 + 被排除子组织 1 → 实有 1，缺编 9，执行率 0.1', async () => {
    const parent = await w.org(name('占编上级'));
    const excluded = await w.org(name('不占编下级'), parent);
    const s = await setup([], [excluded.id], parent);
    const here = await w.hire(name('本级'), '2026-02-01', s.org);
    await w.hire(name('不占编'), '2026-02-01', excluded);
    await expectActual(s.id, 1);
    await movementClient(w.db, w.who).expectCount(MOVEMENT_BASE, '3.1.36', ids(here), `asOf=${DAY}`, s.id);
  });
});
