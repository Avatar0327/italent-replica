/**
 * F-648 第 7 轮 P2-4（DEC-1202）：无可用账号时补做的“负责人身份”读取，工作量与命中位置、租户规模无关。
 * 第 6 轮让占位身份读了和真实账号同一组表，但同一条“直属下级”语句在两条路径上扫描量不同：真负责人早命中、早停；占位身份永远命不中，
 * 把全部当前任职逐条走一遍（审查实测 2 万条：1 次对 2 万次）。本文件造一份大规模合成数据，对“下属在最前 / 最后 / 不存在”三种负责人，
 * 把读取发出的 SELECT 原样用 EXPLAIN (ANALYZE) 重跑，断言任职快照与组织版本的实际读取行数：
 * （a）不超过与规模无关的小常数；（b）租户规模放大 3 倍后不变；（c）三种位置相同。不比耗时。
 */
import { withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { readManagerIdentityAsPlaceholder } from '../../apps/api/src/modules/permission/manager-identity.js';
import { fullAccess, world360, type World360 } from './AC-360-support.js';
import { hire } from './support/f648-confirmer-scene.js';
import { analyzeSynthetic, examinedRows, seedSyntheticTenant } from './support/f648-workload.js';
import { countStatements } from './support/statement-counter.js';

const testDb = useTestDb();
const AS_OF = '2026-10-01';
const TABLES = ['employment_payload_versions', 'org_versions'] as const;
/** 与规模无关的读取行数上限：候选 + 核对只随“该负责人自己的下属 / 组织数”增长，这里每人最多 1 个下属、1 个组织。 */
const BOUND = 12;
const SMALL = 1500;
const LARGE = 4500;

async function workOf(w: World360, employeeId: string) {
  const counter = countStatements(testDb().db);
  await withTenant(counter.db, w.tenantId, (tx) =>
    readManagerIdentityAsPlaceholder(tx, { tenantId: w.tenantId, userId: employeeId, asOf: AS_OF }, employeeId),
  );
  return examinedRows(testDb().db, w.tenantId, counter.calls(), TABLES);
}

describe('F-648 P2-4 工作量守卫：负责人身份读取的读取行数与命中位置、租户规模无关', () => {
  it('下属 / 组织在最前、最后、不存在三种位置，规模放大 3 倍：读取行数都不超过常数，且彼此相同', async () => {
    const w = await world360(testDb().db, 'f648wl', { access: fullAccess() });
    const alpha = await w.session.org('甲部门', { establishedOn: '2025-01-01' });
    const sample = await hire(w, '样本A', alpha.id);
    const head = await hire(w, '负责人H', alpha.id);
    const tail = await hire(w, '负责人T', alpha.id);
    const none = await hire(w, '无下属Z', alpha.id);
    const seed = { tenantId: w.tenantId, sampleEmployeeId: sample.id, sampleOrgId: alpha.id };
    await seedSyntheticTenant(testDb().db, {
      ...seed,
      offset: 0,
      count: SMALL,
      managerAt: { 1: head.id, [SMALL]: tail.id },
      chargeAt: { 1: head.id, [SMALL]: tail.id },
    });
    await analyzeSynthetic(testDb().db);
    const small = {
      head: await workOf(w, head.id),
      tail: await workOf(w, tail.id),
      none: await workOf(w, none.id),
    };
    await seedSyntheticTenant(testDb().db, { ...seed, offset: SMALL, count: LARGE - SMALL });
    await analyzeSynthetic(testDb().db);
    const large = {
      head: await workOf(w, head.id),
      tail: await workOf(w, tail.id),
      none: await workOf(w, none.id),
    };
    for (const table of TABLES) {
      const reads = (set: typeof small) => ({ head: set.head[table], tail: set.tail[table], none: set.none[table] });
      for (const [scale, set] of [
        ['1500', small],
        ['4500', large],
      ] as const)
        for (const [who, value] of Object.entries(reads(set)))
          expect(
            value,
            `${table}：规模 ${scale}、负责人位置 ${who} 的读取行数应是与规模无关的小常数`,
          ).toBeLessThanOrEqual(BOUND);
      expect(reads(large), `${table}：规模放大 3 倍后读取行数不变`).toEqual(reads(small));
    }
  }, 600_000);
});
