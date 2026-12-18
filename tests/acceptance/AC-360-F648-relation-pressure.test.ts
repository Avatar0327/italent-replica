/** F-648 片③（DEC-1219、DEC-1220）：真实确认链接两条拒绝路径的逻辑与物理读量。 */
import { setUserStatus, sql, withTenant, type Db } from '@italent/db';
import { PERSONNEL_OBJECT } from '@italent/domain';
import { createTestDb, testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { createPermissionAuthorizer } from '../../apps/api/src/modules/permission/authorizer.js';
import { fullAccess, world360 } from './AC-360-support.js';
import { accountOf, grantEmployeeView } from './support/f648-accounts.js';
import { externalConfirmerScene } from './support/f648-confirmer-scene.js';
import {
  assertModelPoints,
  growUnrelatedObjects,
  measureExecution,
  phaseOf,
  recordPressure,
  rollbackPublications,
  withOldSnapshot,
  withTrace,
  type Point,
} from './support/f648-pressure.js';
import { seedFutureCharge, seedSyntheticTenant } from './support/f648-workload.js';
import { countStatements, tablesOf } from './support/statement-counter.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const NOW = new Date('2026-10-01T01:00:00Z');
const EMPTY_KEY = '00000000-0000-0000-0000-000000000000';
const APPROVED_PATH_GAP = 8;
const APPROVED_SINGLE_PATH_HEADROOM = 256;
const FORBIDDEN_TABLES = [
  'org_charge_spans',
  'org_versions',
  'employment_manager_spans',
  'employment_timeline',
  'employment_records',
  'employment_payload_versions',
  'source_rows',
  'pending',
];

async function scene(reports: number, db = database().db) {
  const w = await world360(db, `f648pressure${reports}`, { access: fullAccess() });
  const s = await externalConfirmerScene(w, { leaf: reports === 0 });
  await s.attach();
  await s.setSuperior(s.personOf(s.P1.id));
  const token = await s.inviteToken(s.P1.id);
  const account = await accountOf(w, s.confirmer.id);
  await w.revokeGrant(await grantEmployeeView(w, account.userId));
  return { w, s, token };
}

type Scene = Awaited<ReturnType<typeof scene>>;

type Traversal = {
  params: unknown[];
  counts: { organizations: number; reports: number; trace: Point[] };
};

async function read({ w, token }: Scene) {
  const traversals: Traversal[] = [];
  const counter = countStatements(w.db, {
    matches: (call) => /\bpublic\.f648_relation_counts\(/.test(call.sql),
    result: ({ params }, raw) => {
      const { counts } = (Array.isArray(raw) ? raw : (raw as { rows: Traversal[] }).rows)[0];
      traversals.push({ params, counts });
    },
  });
  const api = tenantApi(counter.db, { clock: () => NOW, authorize: undefined });
  const response = await api.request('GET', '/api/survey360/link/confirmation/candidates', {
    tenant: w.tenantId,
    headers: { 'x-survey360-token': token },
  });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('{"items":[]}');
  return { traversals, statements: counter.statements() };
}

async function setStatus({ w, s }: Scene, status: 'active' | 'disabled') {
  const account = await accountOf(w, s.confirmer.id);
  await setUserStatus(w.db, { userId: account.userId, status, expectedRevision: account.userRevision }, cmd());
}

function assertRelationKeys(
  received: Awaited<ReturnType<typeof read>>,
  tenant: string,
  employee: string,
  reports: number,
) {
  expect(
    received.traversals.map((point) => point.params),
    '拒绝入口按租户、负责人、业务日读取同一读模型',
  ).toEqual([[tenant, employee, '2026-10-01']]);
  expect(tablesOf(received.statements).filter((name) => FORBIDDEN_TABLES.includes(name))).toEqual([]);
  for (const table of FORBIDDEN_TABLES) {
    const occurrence = new RegExp(`\\b(?:from|join)\\s+(?:"?[a-z_]+\\"?\\.)?"?${table}\\b`, 'i');
    expect(
      received.statements.filter((statement) => occurrence.test(statement)),
      table,
    ).toEqual([]);
  }
  const counts = received.traversals[0]!.counts;
  expect(counts).toMatchObject({ organizations: 0, reports });
  assertModelPoints(counts.trace, tenant);
}

it.each([0, 2])('拒绝路径使用同一稳定键读模型（当前直属 %i）', async (reports) => {
  const fixture = await deniedScene(reports, database().db);
  await setStatus(fixture, 'disabled');
  await checkLogicalPair(fixture, reports);
});

it('物理压力监测阈值与 DEC-1220 批准值一致', () => {
  expect([APPROVED_PATH_GAP, APPROVED_SINGLE_PATH_HEADROOM]).toEqual([8, 256]);
});

async function deniedScene(reports: number, db: Db) {
  const fixture = await scene(reports, db);
  const { w, s } = fixture;
  await withTenant(db, w.tenantId, (tx) =>
    tx.execute(sql`INSERT INTO permission_profiles(tenant_id, code, name)
      VALUES (${w.tenantId}, 'department_manager_self_service', '无员工对象权限')
      ON CONFLICT (tenant_id, code) DO NOTHING`),
  );
  const account = await accountOf(w, s.confirmer.id);
  const authorize = createPermissionAuthorizer(db, undefined, () => NOW);
  expect(
    await authorize({
      tenantId: w.tenantId,
      userId: account.userId,
      action: 'object.view',
      resource: PERSONNEL_OBJECT,
    }),
    '启用账号确实没有对象查看权',
  ).toBe(false);
  return fixture;
}

async function checkLogicalPair(fixture: Scene, reports: number) {
  const { w, s } = fixture;
  await withTrace(w.db, async () => {
    const disabled = await read(fixture);
    assertRelationKeys(disabled, w.tenantId, EMPTY_KEY, 0);
    await setStatus(fixture, 'active');
    const enabled = await read(fixture);
    assertRelationKeys(enabled, w.tenantId, s.confirmer.id, reports);
    await setStatus(fixture, 'disabled');
  });
}

const diagnose = process.env.F742_DIAG === '1';

// 隔离库的累计计数包含连接初始化及规划等开销，不能加进执行页数。
async function catalogPages(db: Db) {
  const [row] = (await db.execute(sql`SELECT sum(coalesce(heap_blks_hit,0) + coalesce(heap_blks_read,0)
    + coalesce(idx_blks_hit,0) + coalesce(idx_blks_read,0)) AS pages FROM pg_statio_sys_tables`)) as unknown as {
    pages: string;
  }[];
  return Number(row!.pages);
}

async function physical(fixture: Scene) {
  const { w, token } = fixture;
  const before = diagnose ? await catalogPages(w.db) : 0;
  const result = await measureExecution(w.db, async (db) => {
    const api = tenantApi(db, { clock: () => NOW, authorize: undefined });
    const response = await api.request('GET', '/api/survey360/link/confirmation/candidates', {
      tenant: w.tenantId,
      headers: { 'x-survey360-token': token },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"items":[]}');
  });
  expect(
    result.executions.filter(({ 'Query Text': text }) => text.includes('public.f648_relation_counts(')),
  ).toHaveLength(1);
  return { ...result, catalog: diagnose ? (await catalogPages(w.db)) - before : undefined };
}

type Pair = { enabled: Awaited<ReturnType<typeof physical>>; disabled: Awaited<ReturnType<typeof physical>> };

function checkConfiguration(pair: Pair, reports: number) {
  for (const state of ['enabled', 'disabled'] as const) {
    const patterns = [
      /tenant_account_active\(user_id\)/,
      /FROM "permission_admins"/i,
      /\bFROM permission_grants\b/,
      ...(state === 'enabled' && reports > 0 ? [/\bFROM "permission_profile_objects"/i] : []),
      /\bFROM permission_identity_scopes\b/,
      /\bFROM permission_scope_policies\b/,
      /\bFROM permission_user_app_scopes\b/,
      /\bFROM permission_dynamic_org_grants\b/,
      /\bFROM permission_user_person_links\b/,
      /WHERE FALSE AND p\.name ILIKE/,
    ];
    const queries = pair[state].executions.map((execution) => execution['Query Text']);
    expect(
      queries
        .filter((query) => /permission_|ILIKE/.test(query))
        .map((query) => patterns.findIndex((pattern) => pattern.test(query))),
    ).toEqual(patterns.map((_, index) => index));
  }
}

async function measurePair(fixture: Scene, enabledFirst = false): Promise<Pair> {
  if (enabledFirst) {
    const enabled = await physical(fixture);
    await setStatus(fixture, 'disabled');
    return { enabled, disabled: await physical(fixture) };
  }
  const disabled = await physical(fixture);
  await setStatus(fixture, 'active');
  const enabled = await physical(fixture);
  await setStatus(fixture, 'disabled');
  return { enabled, disabled };
}

async function probeSingleLo(fixture: Scene, oid: string) {
  return measureExecution(fixture.w.db, async (db) => {
    const [row] = (await db.execute(sql`SELECT octet_length(lo_get(${oid}::oid, 0, 2048)) AS bytes`)) as unknown as {
      bytes: number;
    }[];
    expect(row?.bytes).toBe(2048);
  });
}

function stageDiff({ enabled, disabled }: Pair) {
  const keys = new Set([...Object.keys(enabled.stages), ...Object.keys(disabled.stages)]);
  return Object.fromEntries([...keys].map((k) => [k, (enabled.stages[k] ?? 0) - (disabled.stages[k] ?? 0)]));
}

async function recordPlans(fixture: Scene, label: string, pair: Pair) {
  if (!diagnose) return;
  const { w, s } = fixture;
  for (const state of ['enabled', 'disabled'] as const) {
    // auto_explain 没有 Planning Time。两路结束后只规划模型语句，不执行、不计分。
    const key = state === 'enabled' ? s.confirmer.id : EMPTY_KEY;
    const [planning] = (await withTenant(w.db, w.tenantId, (tx) =>
      tx.execute(sql`
      EXPLAIN (SUMMARY, FORMAT JSON) SELECT public.f648_relation_counts(
        ${w.tenantId}::uuid, ${key}::uuid, '2026-10-01'::date) AS counts`),
    )) as unknown as object[];
    const plans = pair[state].executions.map(({ 'Query Text': query, ...plan }) => ({
      phase: phaseOf(query),
      ...plan,
    }));
    // 只保留计划结构和计量值，丢弃条件表达式中的参数值。
    const safePlans = JSON.parse(
      JSON.stringify(plans, (k, v) =>
        typeof v === 'string' && !['phase', 'Node Type', 'Relation Name', 'Index Name', 'Join Type'].includes(k)
          ? undefined
          : v,
      ),
    );
    recordPressure(`${label}/${state}/诊断`, { catalogPages: pair[state].catalog, planning, plans: safePlans });
  }
}

function checkBudget(label: string, pair: Pair, baseline: number) {
  const { enabled, disabled } = pair;
  const measured = {
    enabled: enabled.total,
    disabled: disabled.total,
    delta: Math.abs(enabled.total - disabled.total),
  };
  recordPressure(`${label}/原执行`, {
    baseline,
    ...measured,
    stageDiff: stageDiff(pair),
    stages: { enabled: enabled.stages, disabled: disabled.stages },
  });
  const diff = () => JSON.stringify(stageDiff(pair));
  if (measured.delta > APPROVED_PATH_GAP)
    expect(measured.delta, `${label} 两路之差。各阶段启用减停用 ${diff()}`).toBeLessThanOrEqual(APPROVED_PATH_GAP);
  const total = Math.max(enabled.total, disabled.total);
  if (total > baseline + APPROVED_SINGLE_PATH_HEADROOM)
    expect(total, `${label} 单路总页数。各阶段启用减停用 ${diff()}`).toBeLessThanOrEqual(
      baseline + APPROVED_SINGLE_PATH_HEADROOM,
    );
}

// 同一测试连接角色。超级用户只需文件库的判断，无需为九个普通角色专用场景重复建库。
async function isAppOwner() {
  const [role] = (await database().db.execute(sql`SELECT current_user = 'app_owner' AS allowed`)) as unknown as {
    allowed: boolean;
  }[];
  return role!.allowed;
}

for (const [kind, reports] of [
  ['history', 0],
  ['history', 2],
  ['future', 0],
  ['future', 2],
  ['rollback', 0],
  ['rollback', 2],
  ['lo', 0],
  ['lo', 2],
] as const)
  it.skipIf(testDbMode() !== 'pg')(
    `PG16 原执行压力 ${kind} / 当前直属 ${reports}`,
    async ({ skip }) => {
      if (!(await isAppOwner())) return skip('只用普通角色 app_owner 走实际租户事务');
      const handle = await createTestDb();
      const { db } = handle;
      try {
        const settingsQuery = sql`
          SELECT current_setting('server_version_num')::int / 10000 AS major,
            current_setting('enable_seqscan') AS seqscan, current_setting('autovacuum') AS maintenance`;
        const [settings] = (await db.execute(settingsQuery)) as unknown as object[];
        expect(settings).toEqual({ major: 16, seqscan: 'on', maintenance: 'off' });
        const fixture = await deniedScene(reports, db);
        const zero = await measurePair(fixture, true);
        const baseline = Math.max(zero.enabled.total, zero.disabled.total);
        recordPressure(`${kind}/${reports}/零压力`, {
          baseline,
          stageDiff: stageDiff(zero),
          enabled: zero.enabled.total,
          disabled: zero.disabled.total,
          stages: { enabled: zero.enabled.stages, disabled: zero.disabled.stages },
        });
        await recordPlans(fixture, `${kind}/${reports}/零压力`, zero);
        checkConfiguration(zero, reports);
        await withOldSnapshot(db, async () => {
          const checkStage = async (scale: number) => {
            const pair = await measurePair(fixture);
            await recordPlans(fixture, `${kind}/${reports}/${scale}`, pair);
            checkBudget(`${kind}/${reports}/${scale}`, pair, baseline);
            checkConfiguration(pair, reports);
            await checkLogicalPair(fixture, reports);
          };
          if (kind === 'lo') {
            const [row] = (await db.execute(
              sql`SELECT lo_from_bytea(0, decode(repeat('a7', 2048), 'hex')) AS oid`,
            )) as unknown as { oid: string }[];
            const before = await probeSingleLo(fixture, row!.oid);
            await growUnrelatedObjects(db);
            const after = await probeSingleLo(fixture, row!.oid);
            expect(after.total).toBeGreaterThan(before.total);
            recordPressure(`lo/${reports}/同原生单块`, { before: before.total, after: after.total });
            await checkStage(160_000);
            return;
          }
          const { w, s } = fixture;
          let offset = 0;
          for (const scale of kind === 'future' ? [1501, 4501] : [1500, 4500]) {
            const seed = {
              tenantId: w.tenantId,
              sampleEmployeeId: s.P1.id,
              sampleOrgId: s.alpha.id,
              offset,
              count: scale - offset,
            };
            if (kind === 'future') await seedFutureCharge(db, { ...seed, managerId: s.confirmer.id });
            if (kind === 'history')
              await seedSyntheticTenant(db, { ...seed, history: { managerId: s.confirmer.id, reassignedTo: s.P1.id } });
            if (kind === 'rollback') await rollbackPublications(db, w.tenantId, scale - offset);
            await checkStage(scale);
            offset = scale;
          }
          if (kind === 'rollback') {
            await db.transaction(async (tx) => {
              await tx.execute(sql`SELECT set_config('app.tenant_id', ${w.tenantId}, true)`);
              await tx.execute(sql`SELECT f648_relation.rebuild(${w.tenantId})`);
            });
            await checkLogicalPair(fixture, reports);
          }
        });
      } finally {
        await handle.close();
      }
    },
    900_000,
  );

it.skipIf(testDbMode() !== 'pg')(
  'PG16 历史全扫的两路同步增长仍触发单路门槛',
  async ({ skip }) => {
    if (!(await isAppOwner())) return skip('只用普通角色 app_owner 走实际租户事务');
    const handle = await createTestDb();
    const { db } = handle;
    try {
      const fixture = await deniedScene(0, db);
      const zero = await measurePair(fixture, true);
      const baseline = Math.max(zero.enabled.total, zero.disabled.total);
      await db.execute(sql`CREATE TABLE f648_relation.test_pressure_history(tenant_id uuid, payload text)`);
      await db.execute(sql`ALTER TABLE f648_relation.test_pressure_history ALTER COLUMN payload SET STORAGE PLAIN`);
      await db.execute(sql`INSERT INTO f648_relation.test_pressure_history
      SELECT ${fixture.w.tenantId}, repeat('x', 3000) FROM generate_series(1, 1040)`);
      const [size] = (await db.execute(sql`SELECT pg_relation_size('f648_relation.test_pressure_history') /
      current_setting('block_size')::bigint AS pages`)) as unknown as { pages: string }[];
      expect(Number(size?.pages)).toBeGreaterThanOrEqual(512);
      await db.execute(sql`
      DO $probe$
      DECLARE definition text := pg_get_functiondef('public.f648_relation_counts(uuid,uuid,date)'::regprocedure);
      BEGIN
        EXECUTE replace(definition, 'RETURN f648_relation.read_counts',
          'PERFORM sum(octet_length(payload)) FROM f648_relation.test_pressure_history WHERE tenant_id = p_tenant;
          RETURN f648_relation.read_counts');
      END
      $probe$`);
      const both = await measurePair(fixture);
      await recordPlans(fixture, '历史同步扫描负对照', both);
      recordPressure('历史同步扫描负对照/分段', {
        enabled: both.enabled.stages,
        disabled: both.disabled.stages,
        stageDiff: stageDiff(both),
      });
      expect(Math.abs(both.enabled.total - both.disabled.total), JSON.stringify(stageDiff(both))).toBeLessThanOrEqual(
        APPROVED_PATH_GAP,
      );
      for (const path of ['enabled', 'disabled'] as const) {
        expect(both[path].stages.model! - zero[path].stages.model!).toBeGreaterThanOrEqual(512);
      }
      expect(() => checkBudget('历史同步扫描负对照', both, baseline)).toThrow('单路总页数');
    } finally {
      await handle.close();
    }
  },
  180_000,
);
