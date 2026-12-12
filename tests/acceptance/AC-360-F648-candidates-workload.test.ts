/** F-648 第 7／8 轮及片③ P2-1：同一确认链接的两路读量，保持头、尾与无匹配三个位置。 */
import { setUserStatus, sql, withTenant } from '@italent/db';
import { PERSONNEL_OBJECT } from '@italent/domain';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { createPermissionAuthorizer } from '../../apps/api/src/modules/permission/authorizer.js';
import { fullAccess, world360, type World360 } from './AC-360-support.js';
import { accountOf } from './support/f648-accounts.js';
import { externalConfirmerScene } from './support/f648-confirmer-scene.js';
import { assertModelPoints, withOldSnapshot, withTrace, type Point } from './support/f648-pressure.js';
import { assertPageBudget, observeWorkload, seedSyntheticTenant } from './support/f648-workload.js';
import { tablesOf } from './support/statement-counter.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const testDb = useTestDb();
const DAY = '2026-10-01';
const NOW = new Date(`${DAY}T01:00:00Z`);
const EMPTY = '00000000-0000-0000-0000-000000000000';
const SOURCES = [
  'org_charge_spans',
  'employment_manager_spans',
  'employment_payload_versions',
  'org_versions',
  'employment_records',
  'employment_timeline',
];
const SMALL = 1500;
const LARGE = 4500;
const POSITIONS = ['head', 'tail', 'none'] as const;

async function fixture(w: World360, label: string) {
  const s = await externalConfirmerScene(w, { leaf: true, label });
  await s.attach();
  await s.setSuperior(s.personOf(s.P1.id));
  return { employee: s.confirmer.id, token: await s.inviteToken(s.P1.id), sample: s.P1.id, org: s.alpha.id };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function read(w: World360, subject: Fixture, employee: string, relations: number, trace: boolean) {
  const measured = await observeWorkload(w.db, async (origin) => {
    const api = tenantApi(origin, { clock: () => NOW, authorize: undefined });
    const response = await api.request('GET', '/api/survey360/link/confirmation/candidates', {
      tenant: w.tenantId,
      headers: { 'x-survey360-token': subject.token },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"items":[]}');
  });
  expect(measured.parameters).toEqual([[w.tenantId, employee, DAY]]);
  expect(measured.values).toMatchObject([{ organizations: relations, reports: relations }]);
  expect(tablesOf(measured.calls.map((call) => call.sql)).filter((table) => SOURCES.includes(table))).toEqual([]);
  if (trace) assertModelPoints((measured.values[0] as { trace: Point[] }).trace, w.tenantId);
  return measured;
}

async function pair(w: World360, subject: Fixture, relations: number, trace: boolean) {
  const enabled = await read(w, subject, subject.employee, relations, trace);
  const change = async (status: 'active' | 'disabled') => {
    const account = await accountOf(w, subject.employee);
    await setUserStatus(w.db, { userId: account.userId, status, expectedRevision: account.userRevision }, cmd());
  };
  await change('disabled');
  try {
    return { enabled, disabled: await read(w, subject, EMPTY, 0, trace) };
  } finally {
    await change('active');
  }
}

type Pair = Awaited<ReturnType<typeof pair>>;
const model = ({ enabled, disabled }: Pair) => ({ enabled: enabled.modelPages, disabled: disabled.modelPages });
const total = ({ enabled, disabled }: Pair) =>
  enabled.totalPages === undefined ? undefined : { enabled: enabled.totalPages, disabled: disabled.totalPages! };

async function stage(w: World360, cases: Record<(typeof POSITIONS)[number], Fixture>, trace = false) {
  const head = await pair(w, cases.head, 1, trace);
  const tail = await pair(w, cases.tail, 1, trace);
  const none = await pair(w, cases.none, 0, trace);
  return { head, tail, none };
}

type Stage = Awaited<ReturnType<typeof stage>>;

function checkStage(scale: number, baseline: Stage, grown: Stage) {
  for (const p of POSITIONS) {
    const zero = total(baseline[p]);
    const reads = total(grown[p]);
    if (!zero || !reads) continue;
    const raw = model(baseline[p]);
    const modelPages = model(grown[p]);
    const stages = { enabled: grown[p].enabled.stages, disabled: grown[p].disabled.stages };
    process.stdout.write(
      `位置/${p}/${scale} B₀=${JSON.stringify(zero)} 页=${JSON.stringify(reads)} ` +
        `模型=${JSON.stringify(modelPages)} 分阶段=${JSON.stringify(stages)}\n`,
    );
    assertPageBudget(`${scale}/${p} 整条拒绝路径`, reads, Math.max(zero.enabled, zero.disabled));
    assertPageBudget(`${scale}/${p} 模型原执行`, modelPages, Math.max(raw.enabled, raw.disabled));
  }
  if (total(grown.head))
    for (const state of ['enabled', 'disabled'] as const) {
      const head = grown.head[state].modelPages;
      const tail = grown.tail[state].modelPages;
      expect(Math.abs(head - tail), `${scale}/${state} 头尾同态模型页差`).toBeLessThanOrEqual(8);
    }
}

function checkGrowth(small: Stage, large: Stage) {
  for (const p of POSITIONS) {
    const previous = total(small[p]);
    const next = total(large[p]);
    if (!previous || !next) continue;
    const drift = (a: { enabled: number; disabled: number }, b: typeof a) =>
      Math.abs(b.enabled - a.enabled - (b.disabled - a.disabled));
    expect(drift(previous, next), `${p} 整条路径的两态增长差`).toBeLessThanOrEqual(8);
    expect(drift(model(small[p]), model(large[p])), `${p} 模型的两态增长差`).toBeLessThanOrEqual(8);
  }
}

it('AC-360-F648：组织和直属各一的头尾与不存在位置，1,500→4,500 各档两路工作量受限', async () => {
  const w = await world360(testDb().db, 'f648wl', { access: fullAccess() });
  const head = await fixture(w, '头');
  const tail = await fixture(w, '尾');
  const none = await fixture(w, '无匹配');
  const cases = { head, tail, none };
  await withTenant(w.db, w.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO permission_profiles(tenant_id, code, name)
      VALUES (${w.tenantId}, 'department_manager_self_service', '无员工对象权限')
      ON CONFLICT (tenant_id, code) DO NOTHING`),
  );
  const seed = {
    tenantId: w.tenantId,
    sampleEmployeeId: head.sample,
    sampleOrgId: head.org,
    otherManagerId: none.sample,
  };
  for (const [ordinal, employee] of [
    [1, head.employee],
    [SMALL, tail.employee],
  ] as const) {
    await seedSyntheticTenant(w.db, {
      ...seed,
      offset: ordinal - 1,
      count: 1,
      managerAt: { [ordinal]: employee },
      chargeAt: { [ordinal]: employee },
    });
  }
  const authorize = createPermissionAuthorizer(w.db, undefined, () => NOW);
  for (const subject of Object.values(cases)) {
    const account = await accountOf(w, subject.employee);
    expect(
      await authorize({
        tenantId: w.tenantId,
        userId: account.userId,
        action: 'object.view',
        resource: PERSONNEL_OBJECT,
      }),
    ).toBe(false);
  }
  // 预置首尾两个命中点，再增长无关记录。零压力与压力档的当前关系数一致。
  const baseline = await stage(w, cases);
  const grow = async () => {
    await seedSyntheticTenant(w.db, { ...seed, offset: 1, count: SMALL - 2 });
    const small = await stage(w, cases);
    checkStage(SMALL, baseline, small);
    await withTrace(w.db, () => stage(w, cases, true));
    await seedSyntheticTenant(w.db, { ...seed, offset: SMALL, count: LARGE - SMALL });
    const large = await stage(w, cases);
    checkStage(LARGE, baseline, large);
    checkGrowth(small, large);
    await withTrace(w.db, () => stage(w, cases, true));
  };
  if (testDbMode() === 'pg') await withOldSnapshot(w.db, grow);
  else await grow();
}, 900_000);
