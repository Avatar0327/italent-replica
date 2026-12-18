/**
 * F-648 第 8 轮 P2-4（DEC-1143②、DEC-385③）：历史改挂反例。第 7 轮把候选从“按位置命中”改成“按人取候选再核对”，
 * 但候选里仍有已改挂给别人的历史关系（组织旧版本、任职记录与旧快照的直线经理），账号启用 / 停用两条拒绝路径的工作量
 * 随租户历史增长（审查实测 36,006 对 2）。本文件：同一链接、同一现场，确认人账号启用（无查看权）与停用各量一次；
 * 当前直属数固定（0 个 / 2 个两组），只把“已改挂”的历史从 1,500 增到 4,500（组织第 2 版改挂、任职追加快照改挂或
 * 任职已结束），断言：①每条路径各表读取行数不随历史增长；②启用 − 停用的差值不随历史增长、有固定上界；
 * ③读取页数（含索引内部扫过的条目）有固定上界。所有表都计分。不比耗时。合成数据，不含真实人员。
 */
import { setUserStatus, sql, withTenant, type Db } from '@italent/db';
import { PERSONNEL_OBJECT } from '@italent/domain';
import { createTestDb, useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { createPermissionAuthorizer } from '../../apps/api/src/modules/permission/authorizer.js';
import { fullAccess, world360, type World360 } from './AC-360-support.js';
import { accountOf, grantEmployeeView } from './support/f648-accounts.js';
import { externalConfirmerScene } from './support/f648-confirmer-scene.js';
import { recordPressure, withOldSnapshot } from './support/f648-pressure.js';
import {
  analyzeSynthetic,
  assertWarmedBudget,
  observeWorkload,
  rowDiff,
  seedFutureCharge,
  seedSyntheticTenant,
  type SyntheticSeed,
  spanDrift,
  tablePages,
  workload,
} from './support/f648-workload.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const LINK = '/api/survey360/link';
const NOW = new Date('2026-10-01T01:00:00Z');
const SMALL = 1500;
const LARGE = 4500;
/** 启用 − 停用两条路径逐表读取行数差的绝对值合计上界：只随“当前直属 / 负责组织数”变（这里 ≤ 2 个下属、0 个组织）。 */
const DIFF_BOUND = 40;
/** 非模型 SQL 仍沿用旧逐表页数及差值诊断。模型的实际页数另按 DEC-1220 守卫。 */
const PAGE_BOUND = 150;
/** 两条路径读取页数之差的上界。 */
const PAGE_DIFF_BOUND = 60;

function readCandidates(w: World360, token: string) {
  return observeWorkload(w.db, async (db: Db) => {
    const api = tenantApi(db, { clock: () => NOW, authorize: undefined });
    const res = await api.request('GET', `${LINK}/confirmation/candidates`, {
      tenant: w.tenantId,
      headers: { 'x-survey360-token': token },
    });
    return { status: res.status, text: await res.text() };
  });
}

type Capture = Awaited<ReturnType<typeof readCandidates>>;
type Pair<T> = { enabled: T; disabled: T };

/** DEC-1339：每路读三次。首读仍取样、仍受 baseline + 256 约束；两路之差只比已预热的第 2、3 次读。 */
function checkPhysical(label: string, zero: Pair<Capture[]>, values: Pair<Capture[]>) {
  const [on, off] = [zero.enabled[0]!, zero.disabled[0]!];
  if (on.totalPages === undefined) return;
  const baseline = Math.max(on.totalPages, off.totalPages!);
  const modelBaseline = Math.max(on.modelPages, off.modelPages);
  const reads = <T>(pick: (c: Capture) => T) =>
    values.enabled.map((c, i) => ({ enabled: pick(c), disabled: pick(values.disabled[i]!) }));
  const [total, model, stages] = [reads((c) => c.totalPages!), reads((c) => c.modelPages), reads((c) => c.stages)];
  recordPressure(`${label}/原执行`, { model, total, baseline, modelBaseline, stages });
  assertWarmedBudget(label, [total[0]!.enabled, total[0]!.disabled], total.slice(1), baseline);
  assertWarmedBudget(`${label}/读模型`, [model[0]!.enabled, model[0]!.disabled], model.slice(1), modelBaseline);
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
async function measure(db: Db, label: string, leaf: boolean, kind: 'diagnostic' | 'history' | 'future') {
  const diagnose = process.env.F742_DIAG === '1';
  let start = diagnose ? performance.now() : 0;
  const mark = (stage: string) => {
    if (!diagnose) return;
    const now = performance.now();
    process.stdout.write(`F742 ${label} ${stage} ${(now - start).toFixed(1)}ms\n`);
    start = now;
  };
  const w = await world360(db, label, { access: fullAccess() });
  const s = await externalConfirmerScene(w, { leaf });
  await s.attach();
  await s.setSuperior(s.personOf(s.P1.id));
  const token = await s.inviteToken(s.P1.id);
  const account = await accountOf(w, s.confirmer.id);
  await w.revokeGrant(await grantEmployeeView(w, account.userId));
  // 固定与压力监测相同的拒绝权限配置，避免负责人预置身份实际上有查看权。
  await withTenant(w.db, w.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO permission_profiles(tenant_id, code, name)
      VALUES (${w.tenantId}, 'department_manager_self_service', '无员工对象权限')
      ON CONFLICT (tenant_id, code) DO NOTHING`),
  );
  const authorize = createPermissionAuthorizer(w.db, undefined, () => NOW);
  expect(
    await authorize({
      tenantId: w.tenantId,
      userId: account.userId,
      action: 'object.view',
      resource: PERSONNEL_OBJECT,
    }),
  ).toBe(false);
  const diagnostic = kind === 'diagnostic';
  // 固定刚改挂提交、维护尚未运行的窗口，不改规划器参数。
  if (!diagnostic) {
    await db.execute(sql`ALTER TABLE org_charge_spans SET (autovacuum_enabled = false)`);
    await db.execute(sql`ALTER TABLE employment_manager_spans SET (autovacuum_enabled = false)`);
    // DEC-1353：场景发布时已建好租户私有读表，避免两次计量之间自动分析改变点查的规划读页。
    const readTable = sql.identifier(`p_${w.tenantId.replaceAll('-', '')}`);
    await db.execute(sql`ALTER TABLE f648_relation.${readTable} SET (autovacuum_enabled = false)`);
    const options = await db.execute(sql`
      SELECT COALESCE('autovacuum_enabled=false' = ANY(reloptions), false) AS paused
      FROM pg_catalog.pg_class WHERE oid = f648_relation.tenant_read_table(${w.tenantId}::uuid)`);
    const rows = Array.isArray(options) ? options : (options as { rows: unknown[] }).rows;
    expect([...rows], '计量前须暂停本租户私有读表的自动维护').toEqual([{ paused: true }]);
  }
  const grow = async (offset: number, count: number) => {
    const seed: SyntheticSeed = {
      tenantId: w.tenantId,
      sampleEmployeeId: s.P1.id,
      sampleOrgId: s.alpha.id,
      offset,
      count,
    };
    if (kind === 'future') await seedFutureCharge(db, { ...seed, managerId: s.confirmer.id });
    else
      await seedSyntheticTenant(db, {
        ...seed,
        history: { managerId: s.confirmer.id, reassignedTo: s.P1.id },
      });
  };
  const checkFixture = async () => {
    if (!diagnostic) {
      const current = await withTenant(db, w.tenantId, (tx) =>
        tx.execute(sql`
        SELECT
          (SELECT count(*)::int FROM org_charge_spans WHERE tenant_id = ${w.tenantId}
            AND person_in_charge_id = ${s.confirmer.id}
            AND start_date <= '2026-10-01' AND until_date > '2026-10-01') AS orgs,
          (SELECT count(*)::int FROM employment_manager_spans WHERE tenant_id = ${w.tenantId}
            AND direct_manager_id = ${s.confirmer.id}
            AND start_date <= '2026-10-01' AND until_date > '2026-10-01') AS reports`),
      );
      const currentRows = Array.isArray(current) ? current : (current as { rows: unknown[] }).rows;
      expect([...currentRows]).toEqual([{ orgs: 0, reports: leaf ? 0 : 2 }]);
    }
    // 在测量后核对，避免夹具校验先访问非当前关系的索引条目。
    expect(await spanDrift(db, w.tenantId), '负责关系派生表与重算一致').toEqual(NO_DRIFT);
  };
  const smallCount = kind === 'future' ? SMALL + 1 : SMALL;
  const largeCount = kind === 'future' ? LARGE + 1 : LARGE;
  const readPair = async (enabledFirst = false, times = 1): Promise<Pair<Capture[]>> => {
    const read = async () => {
      const out: Capture[] = [];
      for (let i = 0; i < times; i++) out.push(await readCandidates(w, token));
      return out;
    };
    if (enabledFirst) {
      const enabled = await read();
      await setStatus(w, s.confirmer.id, 'disabled');
      return { enabled, disabled: await read() };
    }
    const disabled = await read();
    await setStatus(w, s.confirmer.id, 'active');
    const enabled = await read();
    await setStatus(w, s.confirmer.id, 'disabled');
    return { enabled, disabled };
  };
  const collect = async (count: number, result: Pair<Capture[]>, zero: Pair<Capture[]>) => {
    checkPhysical(`${label}/${count}`, zero, result);
    // 原诊断仍可新鲜统计/强制走索引。只在首次实际请求量完后维护和重放。
    if (diagnostic) await analyzeSynthetic(w.db);
    const score = async (read: Capture) => ({
      ...read.result,
      work: await workload(w.db, w.tenantId, read.calls, diagnostic ? 'index-diagnostic' : 'default'),
    });
    return { enabled: await score(result.enabled[0]!), disabled: await score(result.disabled[0]!) };
  };
  mark('fixture');
  const zero = await readPair(true);
  mark('zero');
  const run = async () => {
    mark('snapshot');
    await grow(0, smallCount);
    mark('small.grow');
    const small = await collect(smallCount, await readPair(false, 3), zero);
    mark('small.read+collect');
    await checkFixture();
    mark('small.checkFixture');
    await grow(smallCount, largeCount - smallCount);
    mark('large.grow');
    const large = await collect(largeCount, await readPair(false, 3), zero);
    mark('large.read+collect');
    await checkFixture();
    mark('large.checkFixture');
    // DEC-1365：只在全部取样和夹具核验结束后清点，避免先访问被测索引。
    if (diagnose) {
      const tables = [
        'org_objects',
        'org_versions',
        'org_hierarchy_links',
        'employment_employees',
        'employment_cycles',
        'employment_business_objects',
        'employment_payload_versions',
        'employment_records',
        'employment_timeline',
        'org_charge_spans',
        'employment_manager_spans',
        'personnel_org_sort_ranks',
      ];
      const counts = await withTenant(db, w.tenantId, async (tx) => {
        const out: Record<string, number> = {};
        for (const table of tables) {
          const result = await tx.execute(sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)}
            WHERE tenant_id = ${w.tenantId}`);
          const rows = Array.isArray(result) ? result : (result as { rows: unknown[] }).rows;
          out[table] = (rows[0] as { n: number }).n;
        }
        return out;
      });
      process.stdout.write(`F742 ${label} counts ${JSON.stringify(counts)}\n`);
    }
    return { small, large };
  };
  return !diagnostic && zero.enabled[0]!.totalPages !== undefined ? withOldSnapshot(w.db, run) : run();
}

type Read = Awaited<ReturnType<typeof measure>>['small']['enabled'];

describe('F-648 P2-4 历史改挂反例：账号启用 / 停用两条拒绝路径的工作量不随租户历史增长', () => {
  const testDb = useTestDb();
  for (const [group, leaf, label] of [
    ['当前直属 2 个', false, 'f648ha'],
    ['当前直属 0 个', true, 'f648hb'],
  ] as const)
    it(`${group}：已改挂历史从 ${SMALL} 增到 ${LARGE}，启用 / 停用各表读取行数不变、差值有固定上界`, async () => {
      const { small, large } = await measure(testDb().db, label, leaf, 'diagnostic');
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
            tablePages(read.work),
            `${group}/${scale}/${path}：读取页数 ${JSON.stringify(read.work.pages)}`,
          ).toBeLessThanOrEqual(PAGE_BOUND);
        expect(
          Math.abs(tablePages(set.enabled.work) - tablePages(set.disabled.work)),
          `${group}/${scale}：启用与停用的读取页数差`,
        ).toBeLessThanOrEqual(PAGE_DIFF_BOUND);
      }
    }, 900_000);
});

describe('AC-360-F648 第 9 轮：默认计划下的非当前关系', () => {
  it.each([
    ['history', 0],
    ['history', 2],
    ['future', 0],
    ['future', 2],
  ] as const)(
    '%s、当前直属 %s：非当前关系增长不会放大两条拒绝路径的读取',
    async (kind, reports) => {
      // 隔离每组的权限表与统计，确保默认计划只观测本组造数增长。
      const handle = await createTestDb();
      const { small, large } = await measure(handle.db, `f648r9${kind}${reports}`, reports === 0, kind).finally(() =>
        handle.close(),
      );
      for (const set of [small, large]) {
        for (const path of ['enabled', 'disabled'] as const) {
          expect(set[path].status).toBe(200);
          expect(set[path].text).toBe('{"items":[]}');
        }
      }
      const candidateTables = [
        'org_charge_spans',
        'employment_manager_spans',
        'org_versions',
        'employment_timeline',
        'employment_records',
        'employment_payload_versions',
      ];
      for (const path of ['enabled', 'disabled'] as const) {
        const candidateRows = (read: Read) => candidateTables.map((table) => read.work.rows[table] ?? 0);
        expect(candidateRows(large[path]), `${kind}/${reports}/${path}：候选扫描量随非当前关系增长`).toEqual(
          candidateRows(small[path]),
        );
      }
      const candidatePages = (read: Read) => candidateTables.reduce((n, table) => n + (read.work.pages[table] ?? 0), 0);
      const pageGap = (set: { enabled: Read; disabled: Read }) =>
        Math.abs(candidatePages(set.enabled) - candidatePages(set.disabled));
      expect(pageGap(large) - pageGap(small), '非当前关系增长时，候选读页差只允许少量索引下探差异').toBeLessThanOrEqual(
        8,
      );
      for (const [scale, set] of Object.entries({ small, large })) {
        const diff = rowDiff(set.enabled.work, set.disabled.work);
        expect(absSum(diff), `${scale}：启用与停用的逐表行计分差 ${JSON.stringify(diff)}`).toBeLessThanOrEqual(100);
        for (const path of ['enabled', 'disabled'] as const)
          expect(
            tablePages(set[path].work),
            `${scale}/${path}：各表读页 ${JSON.stringify(set[path].work.pages)}`,
          ).toBeLessThanOrEqual(PAGE_BOUND);
        expect(
          Math.abs(tablePages(set.enabled.work) - tablePages(set.disabled.work)),
          `${scale}：读页差`,
        ).toBeLessThanOrEqual(PAGE_DIFF_BOUND);
      }
    },
    900_000,
  );
});
