/** B-01 S1b-2（设计 §5.2、§5.5.2、§12.1 S1-03）：失败路径的实际读取行数、各受理档 KDF 记录、资格变化对拍与真 PG 并发。 */
import { randomBytes } from 'node:crypto';
import { revokePlatformOperator, setTenantStatus, sql, withPlatform } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { warmDummies } from '../../apps/api/src/modules/auth/login.js';
import {
  kdfCallCount,
  kdfCallsByTier,
  parseDigest,
  resetKdfCallCount,
  verifyPassword,
} from '../../apps/api/src/modules/survey360/credentials.js';
import { appFor, LIGHT, LIGHT_OLD, login, PASSWORD, seedAccount } from './support/auth-login.js';
import {
  expectConsistent,
  makeOperator,
  member,
  newTenant,
  newUser,
  rowsOf,
  truth,
  unmember,
} from './support/auth-s1a.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const FORBIDDEN = ['tenant_memberships', 'tenants', 'platform_operators'];
const AUTH = ['users', 'auth_account_state', 'auth_password_credentials'];
type Db = ReturnType<typeof testDb>['db'];

/** 在同一事务里执行 T1 预留，读 pg_stat_xact 得到各表实际读取的行数 / 扫描次数。 */
async function reads(db: Db, loginName: string) {
  return withPlatform(db, async (tx) => {
    // PGlite 的 pg_stat_xact 不按事务清零，所以两边都取“执行前后之差”
    const snapshot = async () =>
      new Map(
        rowsOf<{ rel: string; rows: number; scans: number }>(
          await tx.execute(sql`SELECT relname AS rel,
            (coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0))::int AS rows,
            (coalesce(seq_scan, 0) + coalesce(idx_scan, 0))::int AS scans FROM pg_stat_xact_user_tables
            WHERE relname IN ('users', 'auth_account_state', 'auth_password_credentials', 'tenant_memberships',
              'tenants', 'platform_operators')`),
        ).map((r) => [r.rel, [r.rows, r.scans]] as const),
      );
    const before = await snapshot();
    const bucket = () => sql`decode(${randomBytes(32).toString('hex')}, 'hex')`;
    await tx.execute(sql`SELECT auth_reserve_login(${loginName}, ARRAY[${bucket()}, ${bucket()}, ${bucket()},
      ${bucket()}], ARRAY[3000, 100, 20, 5], ${new Date(Date.now() + 30_000).toISOString()}::timestamptz, NULL)`);
    const after = await snapshot();
    const delta = (rel: string) => (after.get(rel) ?? [0, 0]).map((n, i) => n - (before.get(rel)?.[i] ?? 0));
    return { stats: Object.fromEntries([...FORBIDDEN, ...AUTH].map((rel) => [rel, delta(rel)])) };
  });
}

/** 生产 T1 里的快照语句：从已安装的 auth_reserve_login 函数定义里取，不在测试里另抄一份。 */
async function snapshotSql(db: Db) {
  const [row] = rowsOf<{ def: string }>(
    await db.execute(sql`SELECT pg_get_functiondef('auth_reserve_login'::regproc) AS def`),
  );
  const found = /SELECT jsonb_build_object\('userId'[\s\S]*?auth_login_eligibility\(lookup\.id\) e;/.exec(row!.def);
  if (!found) throw new Error('auth_reserve_login 里找不到快照语句');
  return found[0].replace(/\s+INTO STRICT snapshot/, '');
}

/** 计划里逐个节点的（类型、关系、索引），按关系名精确匹配，不对整串做正则。 */
type ScanNode = { type: unknown; rel: unknown; index: unknown };
function scanNodes(node: Record<string, unknown>): ScanNode[] {
  const children = (node['Plans'] as Record<string, unknown>[] | undefined) ?? [];
  const self = { type: node['Node Type'], rel: node['Relation Name'], index: node['Index Name'] };
  return [self, ...children.flatMap(scanNodes)];
}

/**
 * 计划形状：只留节点类型、关系、索引、函数名与连接类型；另返回逐节点扫描方式。不关任何规划器开关。
 * 计划取自表属主连接（app_platform 无 auth_* 直接权限）。
 */
async function planOf(db: Db, loginName: string) {
  const text = (await snapshotSql(db)).replace(/\blogin_name\b/g, `'${loginName.replace(/'/g, "''")}'::text`);
  const [row] = rowsOf<{ 'QUERY PLAN': unknown }>(await db.execute(sql.raw(`EXPLAIN (FORMAT JSON) ${text}`)));
  const shape = (node: Record<string, unknown>): unknown => ({
    ...Object.fromEntries(
      ['Node Type', 'Relation Name', 'Index Name', 'Function Name', 'Join Type'].map((k) => [k, node[k]]),
    ),
    plans: ((node['Plans'] as Record<string, unknown>[] | undefined) ?? []).map(shape),
  });
  const root = (typeof row!['QUERY PLAN'] === 'string' ? JSON.parse(row!['QUERY PLAN']) : row!['QUERY PLAN']) as {
    Plan: Record<string, unknown>;
  }[];
  return { shape: JSON.stringify(shape(root[0]!.Plan)), scans: scanNodes(root[0]!.Plan) };
}

describe('AC-AUTH-S1b2-06（S1-03）：失败路径实际读取行数与计划不随成员数量增长', () => {
  it('不存在 / 单关系 / 多关系（全不可用、末尾才可用）/ 非运营 / 运营：成员、租户、运营表读 0 行、0 次扫描，认证表各至多 2 行（快照 + 探针两次点查）且各夹具一致', async () => {
    const { db } = testDb();
    const many = async (usableLast: boolean, operator: boolean) => {
      const user = await newUser(db);
      const tenants = [await newTenant(db), await newTenant(db), await newTenant(db), await newTenant(db)];
      for (const t of tenants) await member(db, t.id, user.id);
      const stop = usableLast ? tenants.slice(0, -1) : tenants;
      for (const t of stop)
        await setTenantStatus(db, { tenantId: t.id, status: 'suspended', expectedRevision: 1 }, cmd());
      if (operator) await makeOperator(db, user.id);
      return user.email as string;
    };
    const single = await newUser(db);
    await member(db, (await newTenant(db)).id, single.id);
    const names = {
      ghost: `ghost-${uniqueSuffix()}@example.com`,
      single: single.email as string,
      allDown: await many(false, false),
      lastUp: await many(true, false),
      operator: await many(false, true),
    };
    const seen: Record<string, Record<string, number[]>> = {};
    const plans: Record<string, string> = {};
    for (const [name, loginName] of Object.entries(names)) {
      const { stats } = await reads(db, loginName);
      const plan = await planOf(db, loginName);
      plans[name] = plan.shape;
      seen[name] = stats;
      // 默认规划器下认证表必须走索引点查：凭据点查退化成顺序扫描时读量探针在小库上仍是 0 行，只能由计划抓
      for (const rel of AUTH) {
        const onRel = plan.scans.filter((n) => n.rel === rel);
        expect(onRel.length, `${name}:${rel} 计划里应有扫描节点`).toBeGreaterThan(0);
        for (const n of onRel) expect(n.type, `${name}:${rel}`).not.toBe('Seq Scan');
      }
      for (const rel of FORBIDDEN) expect(stats[rel], `${name}:${rel}`).toEqual([0, 0]);
      for (const rel of AUTH) expect(stats[rel]![0], `${name}:${rel}`).toBeLessThanOrEqual(2);
      expect(plans[name], name).toContain('auth_login_eligibility'); // 真实 T1 里的资格探针函数节点
      expect(plans[name], name).not.toMatch(/tenant_memberships|platform_operators/);
    }
    for (const name of Object.keys(plans)) expect(plans[name], name).toEqual(plans['single']); // §12.1：计划形状一致
    for (const name of ['allDown', 'lastUp', 'operator'] as const) expect(seen[name], name).toEqual(seen['single']);
  });
});

describe('AC-AUTH-S1b2-07（S1-03）：各受理档 KDF 调用记录区分正确档与错档', () => {
  const tier = (p: typeof LIGHT) => `${p.N}/${p.r}/${p.p}`;
  const both = { [tier(LIGHT)]: 1, [tier(LIGHT_OLD)]: 1 };
  const calls = () => Object.fromEntries(kdfCallsByTier());

  it('受理两档：失败分支每档恰好 1 次；成功时旧档账号在旧档用真摘要、升级在当前档多 1 次；错档摘要不被校验', async () => {
    const { db } = testDb();
    const { app } = appFor(db, { accepted: [LIGHT, LIGHT_OLD] });
    const [current, old] = [await seedAccount(db), await seedAccount(db, { params: LIGHT_OLD })];
    const attempts = [
      { login: `ghost-${uniqueSuffix()}@example.com`, password: PASSWORD },
      { login: current.login, password: 'wrong password 123' },
      { login: old.login, password: 'wrong password 123' },
    ];
    for (const body of attempts) {
      resetKdfCallCount();
      expect((await login(app, { ...body, rememberMe: false })).status).toBe(401);
      expect(calls()).toEqual(both);
    }
    resetKdfCallCount();
    expect((await login(app, { login: old.login, password: PASSWORD, rememberMe: false })).status).toBe(200);
    expect(calls()).toEqual({ [tier(LIGHT)]: 2, [tier(LIGHT_OLD)]: 1 }); // 升级重算落在当前档
    const narrow = appFor(db, { accepted: [LIGHT] }).app;
    const stale = await seedAccount(db, { params: LIGHT_OLD });
    resetKdfCallCount();
    expect((await login(narrow, { login: stale.login, password: PASSWORD, rememberMe: false })).status).toBe(401);
    expect(calls()).toEqual({ [tier(LIGHT)]: 1 }); // 旧档不在受理列表：从不按它自己的参数校验
  });
});

describe('AC-AUTH-S1b2-07a（S1-03 / P2-5）：哑摘要按 §5.2 预热，每档随机密钥 + 随机口令，只预热一次', () => {
  const tier = (p: typeof LIGHT) => `${p.N}/${p.r}/${p.p}`;

  it('warmDummies：每档一份真 KDF 摘要，密钥随机且不是零密钥，摘要参数与该档一致，用同一密钥校验任意口令为假', async () => {
    resetKdfCallCount();
    const [a, b] = [await warmDummies([LIGHT, LIGHT_OLD]), await warmDummies([LIGHT, LIGHT_OLD])];
    expect(Object.fromEntries(kdfCallsByTier())).toEqual({ [tier(LIGHT)]: 2, [tier(LIGHT_OLD)]: 2 });
    for (const [i, params] of [LIGHT, LIGHT_OLD].entries()) {
      expect(a[i]!.params).toEqual(params);
      expect(a[i]!.key).toHaveLength(32);
      expect(a[i]!.key.equals(Buffer.alloc(32))).toBe(false);
      expect(a[i]!.key.equals(b[i]!.key)).toBe(false);
      expect(a[i]!.dummy).not.toBe(b[i]!.dummy);
      expect(parseDigest(a[i]!.dummy)?.params).toEqual(params);
      expect(await verifyPassword(a[i]!.dummy, a[i]!.key, PASSWORD)).toBe(false);
    }
  });

  it('createLogin 只在创建时预热一次：多次失败登录后每档 KDF = 1 次预热 + 每次登录 1 次（逐请求合成或零密钥实现会不等）', async () => {
    const { db } = testDb();
    resetKdfCallCount();
    const { app } = appFor(db, { accepted: [LIGHT, LIGHT_OLD] });
    for (let i = 0; i < 3; i += 1)
      expect(
        (await login(app, { login: `ghost-${uniqueSuffix()}@example.com`, password: PASSWORD, rememberMe: false }))
          .status,
      ).toBe(401);
    expect(Object.fromEntries(kdfCallsByTier())).toEqual({ [tier(LIGHT)]: 4, [tier(LIGHT_OLD)]: 4 });
    expect(kdfCallCount()).toBe(6); // 启动预热不算命令内 KDF（F-076 AC-02 的计数），只算 3 次登录 × 2 档
  });
});

describe('AC-AUTH-S1b2-08（S1-03）：资格变化对拍', () => {
  it('成员撤销、租户停用 / 恢复、运营撤销每一步后，登录结果与源表重算一致', async () => {
    const { db } = testDb();
    const { app } = appFor(db, { limits: { account_ip: 50, account: 50 } });
    const user = await seedAccount(db, { context: 'none' });
    const [a, b] = [await newTenant(db), await newTenant(db)];
    const [ma] = [await member(db, a.id, user.id), await member(db, b.id, user.id)];
    const op = await makeOperator(db, user.id);
    const tenant = async (id: string, status: 'active' | 'suspended', revision: number) =>
      setTenantStatus(db, { tenantId: id, status, expectedRevision: revision }, cmd());
    const steps: [string, () => Promise<unknown>][] = [
      ['初始', async () => undefined],
      ['撤销运营', () => revokePlatformOperator(db, { userId: user.id, expectedRevision: op.revision }, cmd())],
      ['停用租户 b', () => tenant(b.id, 'suspended', 1)],
      ['撤销 a 成员', () => unmember(db, a.id, user.id, ma.revision)],
      ['恢复租户 b', () => tenant(b.id, 'active', 2)],
    ];
    for (const [name, apply] of steps) {
      await apply();
      const want = await truth(db, user.id);
      const res = await login(app, { login: user.login, password: PASSWORD, rememberMe: false });
      expect({ name, status: res.status }).toEqual({ name, status: want.usable > 0 || want.operator ? 200 : 401 });
      await expectConsistent(db, user.id, (actual, expected) => expect(actual, name).toEqual(expected));
    }
  });
});

describe.skipIf(testDbMode() !== 'pg')('AC-AUTH-S1b2-09（S1-03）真 PostgreSQL：并发资格更新', () => {
  it('同一账号的成员授予 / 撤销与登录并发交错后，状态行、探针与源表重算一致，登录结果与终态一致', async () => {
    const { db } = testDb();
    const { app } = appFor(db, { concurrency: 20, limits: { account_ip: 100, account: 100 } });
    const user = await seedAccount(db, { context: 'none' });
    const tenants = await Promise.all(Array.from({ length: 6 }, () => newTenant(db)));
    const grants = await Promise.all(tenants.map((t) => member(db, t.id, user.id)));
    await Promise.all([
      ...tenants.slice(0, 4).map((t, i) => unmember(db, t.id, user.id, grants[i]!.revision)),
      ...Array.from({ length: 4 }, () => login(app, { login: user.login, password: PASSWORD, rememberMe: false })),
    ]);
    await expectConsistent(db, user.id, (actual, expected) => expect(actual).toEqual(expected));
    const final = await login(app, { login: user.login, password: PASSWORD, rememberMe: false });
    expect(final.status).toBe(200); // 剩 2 个可用租户
  });
});
