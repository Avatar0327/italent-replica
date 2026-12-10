/**
 * F-648 第 4 轮 P2-4（DEC-1176）：确认链接候选入口的各种“空响应”在真实授权器下也走同一条语句路径。
 * 此前的绿测把员工侧验权与范围解析换成了不查库的替身，测不出差异；本文件的读取请求走真实授权器（不替身），
 * 六组情形（无账号 / 移出租户 / 账号停用 / 晚挂接 / 无查看权 / 账号有员工查看权但范围为空）同时断言状态码、响应原文、SQL 条数。
 * 第 5 轮 P2-4：验权拒绝后不再用真实账号解析范围——账号有效、撤销员工查看权、保留挂接与超上限范围（> 20,000 个组织）时，
 * 响应与无账号对照完全一致（不因范围解析抛上限错误而变成 413）。
 * 语句条数用会话级计数（execute 与查询构造器都数），读取前后取差。
 */
import { revokeMembership, setUserStatus, sql, withTenant } from '@italent/db';
import { PERSONNEL_OBJECT } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { withStatementFloor } from '../../apps/api/src/modules/survey360/statement-floor.js';
import { fullAccess, world360, type ObjectPermissionBody, type World360 } from './AC-360-support.js';
import { HR } from './support/f061.js';
import { externalConfirmerScene } from './support/f648-confirmer-scene.js';
import { analyzeSynthetic, examinedRows, seedSyntheticTenant } from './support/f648-workload.js';
import { countStatements, tablesOf } from './support/statement-counter.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const testDb = useTestDb();
const LINK = '/api/survey360/link';
/** 拒绝路径整次请求的语句数（实测）：请求自身开销 + 候选入口补齐到 48 条下限的那一段。 */
const DENIED_REQUEST_STATEMENTS = 107;
/** 工作量守卫量的两张随租户规模增长的表，与 AC-360-F648-candidates-workload 同口径。 */
const WORK_TABLES = ['employment_payload_versions', 'org_versions'] as const;
const WORK_BOUND = 12;
const BULK = 1500;
/** 权限包配置小表：按租户 + 编码 / 按权限包 ID 点查，行数是租户自己配置的权限包数，与租户人数、账号数无关。 */
const PROFILE_CONFIG_TABLES = [
  'permission_profiles',
  'permission_profile_objects',
  'permission_profile_fields',
  'permission_profile_buttons',
];

const rowsOf = <T>(result: unknown) => (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as T[];

/** 确认人 M 当前绑定的账号及撤销命令要带的版本。 */
async function accountOf(w: World360, employeeId: string) {
  const [bound] = rowsOf<{ user_id: string }>(
    await withTenant(w.db, w.tenantId, (tx) =>
      tx.execute(sql`SELECT user_id FROM permission_user_person_links WHERE employee_id = ${employeeId}::uuid`),
    ),
  );
  const userId = bound!.user_id;
  const [membership] = rowsOf<{ revision: number }>(
    await withTenant(w.db, w.tenantId, (tx) =>
      tx.execute(
        sql`SELECT revision FROM tenant_memberships WHERE tenant_id = ${w.tenantId} AND user_id = ${userId}::uuid`,
      ),
    ),
  );
  const [user] = rowsOf<{ revision: number }>(
    await w.db.execute(sql`SELECT revision FROM users WHERE id = ${userId}::uuid`),
  );
  return { userId, membershipRevision: Number(membership!.revision), userRevision: Number(user!.revision) };
}

/**
 * 给确认人账号授予“员工信息查看”的真实身份（走真实权限接口）；不配数据范围时范围为空（AGENTS §2）。
 * 这样“账号有效、有员工查看权、范围为空”是真实授权器里的真实状态，不是替身。
 */
async function grantEmployeeView(w: World360, userId: string) {
  const object = HR.objects.find((o) => o.objectCode === PERSONNEL_OBJECT)!;
  const profileId = await w.defineProfile('员工查看', [object as unknown as ObjectPermissionBody], ['TenantBase']);
  return w.grantProfile(userId, profileId);
}

/**
 * 让该账号的范围解析超过有界上限而抛 413（PAYLOAD_TOO_LARGE）：给其管理单元再挂 200 个范围根（合成组织，共 201 > 200 个根，
 * 与“包含下级后超过 20,000 个组织”走同一类有界解析错误，造数便宜）。须在 withScope 之后调用。
 */
async function exceedScopeLimit(w: World360, userId: string) {
  await withTenant(w.db, w.tenantId, async (tx) => {
    const tid = w.tenantId;
    await tx.execute(sql`INSERT INTO org_objects(id,tenant_id)
      SELECT md5(${tid}||'bulk'||g)::uuid,${tid} FROM generate_series(1,200) g`);
    await tx.execute(sql`INSERT INTO permission_mou_org_refs(tenant_id,mou_id,org_id,dimension,include_descendants)
      SELECT ${tid},s.mou_id,md5(${tid}||'bulk'||g)::uuid,'admin',true
      FROM permission_user_app_scopes s CROSS JOIN generate_series(1,200) g
      WHERE s.tenant_id=${tid} AND s.user_id=${userId}::uuid AND s.app_code='TenantBase'`);
  });
}

async function withScope(w: World360, userId: string, orgId: string) {
  await w.ok(
    w.enterprise('PUT', `/scopes/${userId}/TenantBase`, {
      ifMatch: 0,
      body: { kind: 'org_range', orgRanges: [{ orgId, includeDescendants: true }] },
    }),
  );
}

type Scene = Awaited<ReturnType<typeof externalConfirmerScene>>;
type Grant = { id: string; revision: number };

type Probe = {
  name: string;
  status: number;
  text: string;
  queries: number;
  tables: string[];
  /** 任职快照与组织版本在这次请求里的实际读取行数（仅 bulk > 0 时量）。 */
  work: Record<string, number>;
};

/** 造一个确认人账号有效且已授予员工查看权的现场，再按 arrange 改成某种“没有候选”的情形，最后走真实授权器读候选。 */
async function probe(
  name: string,
  label: string,
  arrange: (
    w: World360,
    s: Awaited<ReturnType<typeof externalConfirmerScene>>,
    userId: string,
    grant: { id: string; revision: number },
  ) => Promise<unknown>,
  { fresh = true, leaf = false, bulk = 0 }: { fresh?: boolean; leaf?: boolean; bulk?: number } = {},
): Promise<Probe> {
  const w = await world360(testDb().db, label, { access: fullAccess() });
  const s = await externalConfirmerScene(w, { leaf });
  await s.attach();
  await s.setSuperior(s.personOf(s.P1.id));
  const token = fresh ? await s.inviteToken(s.P1.id) : s.oldToken;
  const account = await accountOf(w, s.confirmer.id);
  const grant = await grantEmployeeView(w, account.userId);
  await arrange(w, s, account.userId, grant);
  // 第 7 轮：bulk > 0 时先造 bulk 个合成员工与组织（任职 / 组织版本都有），再量这一次请求读了多少行
  if (bulk > 0) {
    await seedSyntheticTenant(testDb().db, {
      tenantId: w.tenantId,
      sampleEmployeeId: s.P1.id,
      sampleOrgId: s.alpha.id,
      offset: 0,
      count: bulk,
    });
    await analyzeSynthetic(testDb().db);
  }
  // 读取走真实授权器（不替身）：同库、另起一个计数的应用实例
  const counter = countStatements(testDb().db);
  const api = tenantApi(counter.db, { clock: () => new Date('2026-10-01T01:00:00Z'), authorize: undefined });
  const before = counter.count();
  const from = counter.statements().length;
  const res = await api.request('GET', `${LINK}/confirmation/candidates`, {
    tenant: w.tenantId,
    headers: { 'x-survey360-token': token },
  });
  const text = await res.text();
  return {
    name,
    status: res.status,
    text,
    queries: counter.count() - before,
    tables: tablesOf(counter.statements().slice(from)),
    work: bulk > 0 ? await examinedRows(testDb().db, w.tenantId, counter.calls().slice(from), WORK_TABLES) : {},
  };
}

describe('F-648 P2-4 真实授权器：没有候选的各种情形同状态、同原文、同 SQL 条数', () => {
  it('对照：账号有员工查看权且范围覆盖甲部门时，真实授权器给出候选（证明链路是活的，不是空转）', async () => {
    const result = await probe('有范围', 'f648ra', async (w, s, userId) => withScope(w, userId, s.alpha.id));
    expect(result.status, result.text).toBe(200);
    expect(result.text).toContain('同部门P1');
  });

  /** 撤销员工查看权，保留账号挂接与数据范围（可选：范围超过解析上限）。 */
  const revokeView = (overLimit: boolean) => async (w: World360, s: Scene, userId: string, grant: Grant) => {
    await withScope(w, userId, s.alpha.id);
    if (overLimit) await exceedScopeLimit(w, userId);
    await w.revokeGrant(grant);
  };

  it('六组：无账号 / 移出租户 / 账号停用 / 晚挂接 / 无查看权 / 范围为空', async () => {
    const probes = [
      await probe('无账号', 'f648rb', (w, s) =>
        withTenant(w.db, w.tenantId, (tx) =>
          tx.execute(sql`DELETE FROM permission_user_person_links WHERE employee_id = ${s.M.id}::uuid`),
        ),
      ),
      await probe('移出租户', 'f648rc', async (w, s) => {
        const account = await accountOf(w, s.M.id);
        await revokeMembership(
          w.db,
          { tenantId: w.tenantId, userId: account.userId, expectedRevision: account.membershipRevision },
          cmd(),
        );
      }),
      await probe('账号停用', 'f648rd', async (w, s) => {
        const account = await accountOf(w, s.M.id);
        await setUserStatus(
          w.db,
          { userId: account.userId, status: 'disabled', expectedRevision: account.userRevision },
          cmd(),
        );
      }),
      // 晚挂接：旧链接在挂接之前签发，挂接之后账号有效、有查看权、给了范围——旧链接也不能读到
      await probe('晚挂接', 'f648re', async (w, s, userId) => withScope(w, userId, s.alpha.id), { fresh: false }),
      await probe('无查看权', 'f648rg', revokeView(false)),
      await probe('范围为空', 'f648rf', async () => undefined),
    ];
    for (const p of probes) {
      expect(p.status, `${p.name}：${p.text}`).toBe(200);
      expect(p.text, p.name).toBe(probes[0]!.text);
    }
    expect(JSON.parse(probes[0]!.text)).toEqual({ items: [] });
    expect(
      probes.map((p) => `${p.name}:${p.queries}`),
      '六组走同一条语句路径：SQL 条数逐组相同',
    ).toEqual(probes.map((p) => `${p.name}:${probes[0]!.queries}`));
  }, 120_000);

  it('无查看权 + 保留超上限范围（解析会抛 413）：与无账号对照同为 200、同原文、同 SQL 条数，不是 413', async () => {
    const control = await probe('无账号', 'f648rh', (w, s) =>
      withTenant(w.db, w.tenantId, (tx) =>
        tx.execute(sql`DELETE FROM permission_user_person_links WHERE employee_id = ${s.M.id}::uuid`),
      ),
    );
    const overLimit = await probe('无查看权+超限范围', 'f648ri', revokeView(true));
    expect(overLimit.status, overLimit.text).toBe(200);
    expect(overLimit.text).toBe(control.text);
    expect(overLimit.queries, '语句条数与无账号对照相同').toBe(control.queries);
  }, 120_000);

  it('读表清单：没有可用账号的各种情形与“有账号无查看权”读到同一组表（负责人身份、组织版本、当前任职都读），不比耗时', async () => {
    const reference = await probe('无查看权', 'f648rk', revokeView(false));
    const noAccount = await probe('无账号', 'f648rl', (w, s) =>
      withTenant(w.db, w.tenantId, (tx) =>
        tx.execute(sql`DELETE FROM permission_user_person_links WHERE employee_id = ${s.M.id}::uuid`),
      ),
    );
    const left = await probe('移出租户', 'f648rm', async (w, s) => {
      const account = await accountOf(w, s.M.id);
      await revokeMembership(
        w.db,
        { tenantId: w.tenantId, userId: account.userId, expectedRevision: account.membershipRevision },
        cmd(),
      );
    });
    const disabled = await probe('账号停用', 'f648rn', async (w, s) => {
      const account = await accountOf(w, s.M.id);
      await setUserStatus(
        w.db,
        { userId: account.userId, status: 'disabled', expectedRevision: account.userRevision },
        cmd(),
      );
    });
    const late = await probe('晚挂接', 'f648ro', async (w, s, userId) => withScope(w, userId, s.alpha.id), {
      fresh: false,
    });
    // 参照组自己要真的读了这三类表，否则“相等”可能是两边都没读（对照有效性）
    for (const table of ['org_versions', 'employment_timeline', 'permission_user_person_links'])
      expect(reference.tables, `有账号无查看权应读 ${table}`).toContain(table);
    for (const p of [noAccount, left, disabled, late])
      expect(p.tables, `${p.name}与有账号无查看权读到的表集合应一致`).toEqual(reference.tables);
  }, 180_000);

  const unlink = (w: World360, s: Scene) =>
    withTenant(w.db, w.tenantId, (tx) =>
      tx.execute(sql`DELETE FROM permission_user_person_links WHERE employee_id = ${s.confirmer.id}::uuid`),
    );

  it('大规模数据下：无账号 / 负责人无查看权 / 非负责人（无授权、持其他对象授权）读到的任职快照与组织版本行数相同且是小常数', async () => {
    const other = HR.objects.find((o) => o.objectCode !== PERSONNEL_OBJECT && o.buttons.length >= 2)!;
    const probes = {
      noAccount: await probe('无账号', 'f648wa', unlink, { bulk: BULK }),
      manager: await probe('负责人无查看权', 'f648wb', revokeView(false), { bulk: BULK }),
      noGrant: await probe('非负责人无授权', 'f648wc', async (w, _s, _u, grant) => w.revokeGrant(grant), {
        leaf: true,
        bulk: BULK,
      }),
      otherGrant: await probe(
        '非负责人持其他对象授权',
        'f648wd',
        async (w, _s, userId, grant) => {
          await w.revokeGrant(grant);
          const profileId = await w.defineProfile(
            '其他对象',
            [other as unknown as ObjectPermissionBody],
            ['TenantBase'],
          );
          await w.grantProfile(userId, profileId);
        },
        { leaf: true, bulk: BULK },
      ),
    };
    for (const p of Object.values(probes)) {
      expect(p.status, `${p.name}：${p.text}`).toBe(200);
      expect(p.text, p.name).toBe(probes.noAccount.text);
      for (const table of WORK_TABLES)
        expect(
          p.work[table],
          `${p.name}：${table} 实际读取行数应是与规模无关的小常数（合成数据 ${BULK} 个员工与组织）`,
        ).toBeLessThanOrEqual(WORK_BOUND);
    }
  }, 600_000);

  it('非负责人（无授权 / 持其他对象授权）与无账号：整次请求语句数相同；读表差异只落在权限包配置小表内', async () => {
    const other = HR.objects.find((o) => o.objectCode !== PERSONNEL_OBJECT && o.buttons.length >= 2)!;
    const control = await probe('无账号', 'f648xa', unlink, { leaf: true });
    const noGrant = await probe('非负责人无授权', 'f648xb', async (w, _s, _u, grant) => w.revokeGrant(grant), {
      leaf: true,
    });
    const otherGrant = await probe(
      '非负责人持其他对象授权',
      'f648xc',
      async (w, _s, userId, grant) => {
        await w.revokeGrant(grant);
        const profileId = await w.defineProfile('其他对象', [other as unknown as ObjectPermissionBody], ['TenantBase']);
        await w.grantProfile(userId, profileId);
      },
      { leaf: true },
    );
    for (const p of [noGrant, otherGrant]) {
      expect(p.status, `${p.name}：${p.text}`).toBe(200);
      expect(p.text, p.name).toBe(control.text);
      expect(p.queries, `${p.name}：整次请求语句数与无账号相同`).toBe(control.queries);
      const differing = [
        ...p.tables.filter((t) => !control.tables.includes(t)),
        ...control.tables.filter((t) => !p.tables.includes(t)),
      ];
      expect(
        differing.filter((t) => !PROFILE_CONFIG_TABLES.includes(t)),
        `${p.name}：与无账号的读表差异只允许是权限包配置小表（${PROFILE_CONFIG_TABLES.join(' / ')}）`,
      ).toEqual([]);
    }
  }, 600_000);

  it('绝对预算：拒绝路径整次请求的语句数是固定值（含补齐到下限 48 的那一段），不只是“彼此相等”', async () => {
    const denied = await probe('无查看权', 'f648rj', revokeView(false));
    expect(denied.status, denied.text).toBe(200);
    expect(denied.queries, '授权器空范围路径若超过下限 48，这里会变，须同步调大下限（statement-floor 的调用处）').toBe(
      DENIED_REQUEST_STATEMENTS,
    );
  }, 120_000);

  it('补齐边界：一段读取发 47 / 48 / 49 条时，总数恰为 max(n, 48)（下限以下补齐，以上不补）', async () => {
    const counts: Record<number, number> = {};
    for (const n of [0, 47, 48, 49]) {
      const counter = countStatements(testDb().db);
      await counter.db.transaction((tx) =>
        withStatementFloor(tx, 48, async () => {
          for (let i = 0; i < n; i += 1) await tx.execute(sql`SELECT 1`);
        }),
      );
      counts[n] = counter.count();
    }
    // 计数器对每条语句记的次数是固定倍数（补齐的 SELECT 1 与读取内的语句同口径），先从 48 条的总数折出单条的计数
    const base = counts[48]!;
    const unit = base / 48;
    expect(Number.isInteger(unit), `48 条总数 ${base} 应为单条计数的整数倍`).toBe(true);
    expect(counts, '以 48 条为基准').toEqual({ 0: base, 47: base, 48: base, 49: base + unit });
  });
});
