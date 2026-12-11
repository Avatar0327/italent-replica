/**
 * F-648 第 7 轮 P2-4（DEC-1202）：无可用账号时补做的“负责人身份”读取，工作量与命中位置、租户规模无关。
 * 第 6 轮让占位身份读了和真实账号同一组表，但同一条“直属下级”语句在两条路径上扫描量不同：真负责人早命中、早停；占位身份永远命不中，
 * 把全部当前任职逐条走一遍（审查实测 2 万条：1 次对 2 万次）。本文件造一份大规模合成数据，对“下属在最前 / 最后 / 不存在”三种负责人，
 * 把读取发出的 SELECT 原样用 EXPLAIN (ANALYZE) 重跑，断言任职快照与组织版本的实际读取行数：
 * （a）不超过与规模无关的小常数；（b）租户规模放大 3 倍后不变；（c）三种位置相同。不比耗时。
 * 第 8 轮（DEC-385③）：所有表都计分（含索引节点、任职记录与时间轴），另比读取页数；同规模下头部与尾部直接比较。
 */
import { withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { managerRelationCounts } from '../../apps/api/src/modules/permission/manager-identity.js';
import { fullAccess, world360, type World360 } from './AC-360-support.js';
import { hire } from './support/f648-confirmer-scene.js';
import { analyzeSynthetic, seedSyntheticTenant, totalPages, workload } from './support/f648-workload.js';
import { countStatements } from './support/statement-counter.js';

const testDb = useTestDb();
const AS_OF = '2026-10-01';
/** 逐表上限只对随租户规模增长的表断言；其余表（含派生表）在“规模放大不变”“头尾相同”两条里一并比较。 */
const TABLES = ['employment_payload_versions', 'org_versions', 'employment_records', 'employment_timeline'] as const;
/** 与规模无关的读取行数上限：候选 + 核对只随“该负责人自己的下属 / 组织数”增长，这里每人最多 1 个下属、1 个组织。 */
const BOUND = 12;
/** 单次读取的读取页数上限（索引下探 + 少量核对），与规模无关。 */
const PAGE_BOUND = 40;
const SMALL = 1500;
const LARGE = 4500;

async function workOf(w: World360, employeeId: string, relations: number) {
  const counter = countStatements(testDb().db);
  const counts = await withTenant(counter.db, w.tenantId, (tx) =>
    managerRelationCounts(tx, w.tenantId, employeeId, AS_OF),
  );
  expect(counts).toEqual({ organizations: relations, reports: relations });
  const out = await workload(testDb().db, w.tenantId, counter.calls());
  return out;
}

describe('F-648 P2-4 工作量守卫：负责人身份读取的读取行数与命中位置、租户规模无关', () => {
  it('下属 / 组织在最前、最后、不存在三种位置，规模放大 3 倍：读取行数都不超过常数，且彼此相同', async () => {
    const w = await world360(testDb().db, 'f648wl', { access: fullAccess() });
    const alpha = await w.session.org('甲部门', { establishedOn: '2025-01-01' });
    const sample = await hire(w, '样本A', alpha.id);
    const head = await hire(w, '负责人H', alpha.id);
    const tail = await hire(w, '负责人T', alpha.id);
    const none = await hire(w, '无下属Z', alpha.id);
    // 其余合成组织与任职都由样本 A 负责：负责关系派生表随规模增长，被测员工只占极少数（贴近真实租户）
    const seed = {
      tenantId: w.tenantId,
      sampleEmployeeId: sample.id,
      sampleOrgId: alpha.id,
      otherManagerId: sample.id,
    };
    await seedSyntheticTenant(testDb().db, {
      ...seed,
      offset: 0,
      count: SMALL,
      managerAt: { 1: head.id, [SMALL]: tail.id },
      chargeAt: { 1: head.id, [SMALL]: tail.id },
    });
    await analyzeSynthetic(testDb().db);
    const small = {
      head: await workOf(w, head.id, 1),
      tail: await workOf(w, tail.id, 1),
      none: await workOf(w, none.id, 0),
    };
    await seedSyntheticTenant(testDb().db, { ...seed, offset: SMALL, count: LARGE - SMALL });
    await analyzeSynthetic(testDb().db);
    const large = {
      head: await workOf(w, head.id, 1),
      tail: await workOf(w, tail.id, 1),
      none: await workOf(w, none.id, 0),
    };
    for (const [scale, set] of [
      ['1500', small],
      ['4500', large],
    ] as const) {
      // 同规模下头部与尾部直接比较（行数逐表相同、页数相同），不只各自低于上限
      expect(set.tail.rows, `规模 ${scale}：下属在最后与在最前的各表读取行数相同`).toEqual(set.head.rows);
      expect(totalPages(set.tail), `规模 ${scale}：下属在最后与在最前的读取页数相同`).toBe(totalPages(set.head));
      for (const [who, work] of Object.entries(set)) {
        for (const table of TABLES)
          expect(
            work.rows[table] ?? 0,
            `${table}：规模 ${scale}、负责人位置 ${who} 的读取行数应是与规模无关的小常数`,
          ).toBeLessThanOrEqual(BOUND);
        expect(totalPages(work), `规模 ${scale}、${who}：读取页数 ${JSON.stringify(work.pages)}`).toBeLessThanOrEqual(
          PAGE_BOUND,
        );
      }
    }
    for (const who of ['head', 'tail', 'none'] as const)
      expect(large[who].rows, `${who}：规模放大 3 倍后各表读取行数不变`).toEqual(small[who].rows);
  }, 600_000);
});
