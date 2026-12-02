/**
 * F-546 合 main 修补：B50 3.1.36 的编制实有人员也要受请求的部门条件约束（F-608 §3.2，固定含下级）。
 * 例：用户能看甲及其下级乙，选“部门不等于乙”：甲、乙各 1 名占编员工，甲行实有 = 1（只有甲本级那名），
 * 乙的员工不得进入甲行的概览、明细和 CSV。期望值是手写数字，不从实现里取。
 */
import './support/exit-gate-enforced.js';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { ids } from './AC-HA-13a-support.js';
import { MOVEMENT_BASE, movementClient, movementWorld, type MovementWorld } from './AC-HA-13b-support.js';
import { parseCsv } from './AC-HA-roster-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const DAY = '2026-10-06';

describe('AC-HA-F546 编制实有人员受部门条件约束', () => {
  let w: MovementWorld;
  beforeAll(async () => {
    w = await movementWorld(database().db);
  }, 600_000);
  const name = (value: string) => `${value}-${uniqueSuffix()}`;

  async function world() {
    const parent = await w.org(name('甲'));
    const child = await w.org(name('乙'), parent);
    const scheme = await w.call('POST', '/api/tenant/establishment/schemes', {
      ifMatch: 0,
      body: {
        name: name('占编方案'),
        periodType: 'annual',
        maintenanceMode: 'local',
        startDate: '2026-01-01',
        occupancyRanges: [],
        excludedOrgIds: [],
      },
    });
    expect(scheme.status, await scheme.clone().text()).toBe(201);
    const capacity = await w.call('POST', '/api/tenant/establishment/capacities', {
      ifMatch: 0,
      body: {
        orgId: parent.id,
        schemeId: ((await scheme.json()) as { id: string }).id,
        periodStart: '2026-01-01',
        localCapacity: 10,
        strictControl: false,
      },
    });
    expect(capacity.status, await capacity.clone().text()).toBe(201);
    const here = await w.hire(name('甲本级'), '2026-02-01', parent);
    const below = await w.hire(name('乙员工'), '2026-02-01', child);
    return { parent, child, here, below, id: ((await capacity.json()) as { id: string }).id };
  }
  const filter = (op: 'eq' | 'ne', values: string[]) =>
    `asOf=${DAY}&conditions=${encodeURIComponent(JSON.stringify([{ field: 'departmentId', op, values }]))}`;

  async function expectRow(s: Awaited<ReturnType<typeof world>>, query: string, expected: { id: string }[]) {
    const client = movementClient(w.db, w.who);
    // 概览：实有 / 缺编 / 执行率
    const actual = expected.length;
    expect(await client.group('3.1.36', query, s.id), '概览').toMatchObject({
      count: actual,
      vacancy: 10 - actual,
      executionRate: actual / 10,
    });
    // 明细
    await client.expectCount(MOVEMENT_BASE, '3.1.36', ids(...expected), query, s.id);
    // CSV 与明细同源
    const exported = await client.get(
      `${MOVEMENT_BASE}/components/3.1.36/export?${query}&group=${encodeURIComponent(s.id)}`,
    );
    expect(exported.status, await exported.clone().text()).toBe(200);
    const [, ...lines] = parseCsv(await exported.text());
    expect(lines.map((line) => line[1]).sort(), 'CSV 员工 ID').toEqual(ids(...expected));
  }

  it('AC-HA-F546-09 部门不等于乙：甲行实有 1，乙的员工不进概览 / 明细 / CSV', async () => {
    const s = await world();
    await expectRow(s, filter('ne', [s.child.id]), [s.here]);
  });

  it('AC-HA-F546-10 对照：部门等于甲（含下级）时甲行实有 2，不带部门条件时也是 2', async () => {
    const s = await world();
    await expectRow(s, filter('eq', [s.parent.id]), [s.here, s.below]);
    await expectRow(s, `asOf=${DAY}`, [s.here, s.below]);
  });
});
