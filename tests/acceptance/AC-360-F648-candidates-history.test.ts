/**
 * F-648 第 8 轮 P2-4（DEC-1143②、DEC-385③）：历史改挂反例。第 7 轮把候选从“按位置命中”改成“按人取候选再核对”，
 * 但候选里仍有已改挂给别人的历史关系（组织旧版本、任职记录与旧快照的直线经理），账号启用 / 停用两条拒绝路径的工作量
 * 随租户历史增长（审查实测 36,006 对 2）。本文件：同一链接、同一现场，确认人账号启用（无查看权）与停用各量一次；
 * 当前直属数固定（0 个 / 2 个两组），只把“已改挂”的历史从 1,500 增到 4,500（组织第 2 版改挂、任职追加快照改挂或
 * 任职已结束），断言：①每条路径各表读取行数不随历史增长；②启用 − 停用的差值不随历史增长、有固定上界；
 * ③读取页数（含索引内部扫过的条目）有固定上界。所有表都计分。不比耗时。合成数据，不含真实人员。
 */
import { setUserStatus } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { fullAccess, world360, type World360 } from './AC-360-support.js';
import { accountOf, grantEmployeeView } from './support/f648-accounts.js';
import { externalConfirmerScene } from './support/f648-confirmer-scene.js';
import {
  analyzeSynthetic,
  rowDiff,
  seedSyntheticTenant,
  spanDrift,
  totalPages,
  workload,
  type Workload,
} from './support/f648-workload.js';
import { countStatements } from './support/statement-counter.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const testDb = useTestDb();
const LINK = '/api/survey360/link';
const SMALL = 1500;
const LARGE = 4500;
/** 启用 − 停用两条路径逐表读取行数差的绝对值合计上界：只随“当前直属 / 负责组织数”变（这里 ≤ 2 个下属、0 个组织）。 */
const DIFF_BOUND = 40;
/** 单次请求读取页数上界：与历史规模无关的常数（索引下探 + 少量核对）。 */
const PAGE_BOUND = 150;
/** 两条路径读取页数之差的上界。 */
const PAGE_DIFF_BOUND = 60;

type Read = { status: number; text: string; work: Workload };

async function readCandidates(w: World360, token: string): Promise<Read> {
  const counter = countStatements(testDb().db);
  const api = tenantApi(counter.db, { clock: () => new Date('2026-10-01T01:00:00Z'), authorize: undefined });
  const res = await api.request('GET', `${LINK}/confirmation/candidates`, {
    tenant: w.tenantId,
    headers: { 'x-survey360-token': token },
  });
  const text = await res.text();
  return { status: res.status, text, work: await workload(testDb().db, w.tenantId, counter.calls()) };
}

async function setStatus(w: World360, employeeId: string, status: 'active' | 'disabled') {
  const account = await accountOf(w, employeeId);
  await setUserStatus(w.db, { userId: account.userId, status, expectedRevision: account.userRevision }, cmd());
}

const NO_DRIFT = { extra: [], missing: [] };

const absSum = (diff: Record<string, number>) => Object.values(diff).reduce((n, d) => n + Math.abs(d), 0);

/**
 * 造现场：确认人账号有效但撤销了员工查看权（拒绝路径一），对 P1 签发确认链接；历史批次全部先由确认人负责、再改挂给 P1。
 * 依次量：小规模启用 → 停用 → 增长历史 → 大规模停用 → 重新启用。
 */
async function measure(label: string, leaf: boolean) {
  const w = await world360(testDb().db, label, { access: fullAccess() });
  const s = await externalConfirmerScene(w, { leaf });
  await s.attach();
  await s.setSuperior(s.personOf(s.P1.id));
  const token = await s.inviteToken(s.P1.id);
  const account = await accountOf(w, s.confirmer.id);
  await w.revokeGrant(await grantEmployeeView(w, account.userId));
  const grow = async (offset: number, count: number) => {
    await seedSyntheticTenant(testDb().db, {
      tenantId: w.tenantId,
      sampleEmployeeId: s.P1.id,
      sampleOrgId: s.alpha.id,
      offset,
      count,
      history: { managerId: s.confirmer.id, reassignedTo: s.P1.id },
    });
    await analyzeSynthetic(testDb().db);
    // 负责关系派生表与整租户重算逐行一致：触发器对改挂、任职结束、追加快照的增量维护没有漏项
    expect(await spanDrift(testDb().db, w.tenantId), '负责关系派生表与重算一致').toEqual(NO_DRIFT);
  };
  await grow(0, SMALL);
  const smallEnabled = await readCandidates(w, token);
  await setStatus(w, s.confirmer.id, 'disabled');
  const smallDisabled = await readCandidates(w, token);
  await grow(SMALL, LARGE - SMALL);
  const largeDisabled = await readCandidates(w, token);
  await setStatus(w, s.confirmer.id, 'active');
  const largeEnabled = await readCandidates(w, token);
  return {
    small: { enabled: smallEnabled, disabled: smallDisabled },
    large: { enabled: largeEnabled, disabled: largeDisabled },
  };
}

describe('F-648 P2-4 历史改挂反例：账号启用 / 停用两条拒绝路径的工作量不随租户历史增长', () => {
  for (const [group, leaf, label] of [
    ['当前直属 2 个', false, 'f648ha'],
    ['当前直属 0 个', true, 'f648hb'],
  ] as const)
    it(`${group}：已改挂历史从 ${SMALL} 增到 ${LARGE}，启用 / 停用各表读取行数不变、差值有固定上界`, async () => {
      const { small, large } = await measure(label, leaf);
      const reads = { small, large };
      for (const [scale, set] of Object.entries(reads))
        for (const [path, read] of Object.entries(set)) {
          expect(read.status, `${scale}/${path}：${read.text}`).toBe(200);
          expect(read.text, `${scale}/${path}：与停用对照同原文`).toBe(small.disabled.text);
        }
      expect(JSON.parse(small.disabled.text)).toEqual({ items: [] });
      for (const path of ['enabled', 'disabled'] as const)
        expect(large[path].work.rows, `${group}/${path}：历史增长 3 倍后各表读取行数应不变`).toEqual(
          small[path].work.rows,
        );
      const smallDiff = rowDiff(small.enabled.work, small.disabled.work);
      expect(rowDiff(large.enabled.work, large.disabled.work), `${group}：启用 − 停用的逐表差不随历史增长`).toEqual(
        smallDiff,
      );
      expect(absSum(smallDiff), `${group}：启用 − 停用的读取行数差 ${JSON.stringify(smallDiff)}`).toBeLessThanOrEqual(
        DIFF_BOUND,
      );
      for (const [scale, set] of Object.entries(reads)) {
        for (const [path, read] of Object.entries(set))
          expect(
            totalPages(read.work),
            `${group}/${scale}/${path}：读取页数 ${JSON.stringify(read.work.pages)}`,
          ).toBeLessThanOrEqual(PAGE_BOUND);
        expect(
          Math.abs(totalPages(set.enabled.work) - totalPages(set.disabled.work)),
          `${group}/${scale}：启用与停用的读取页数差`,
        ).toBeLessThanOrEqual(PAGE_DIFF_BOUND);
      }
    }, 900_000);
});
