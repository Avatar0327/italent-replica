/**
 * CI 守卫（硬规则 7；docs/07_M0/02_技术栈评估.md §8 R-2）：
 * public schema 中凡含 tenant_id 列的表，必须 ENABLE + FORCE ROW LEVEL SECURITY 且至少有一条策略；
 * 不含 tenant_id 的表必须在平台表豁免清单内；应用角色与平台角色都不得是超级用户或带 BYPASSRLS。
 */
import { APP_ROLE, sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';

const testDb = useTestDb();

interface TableRls {
  table: string;
  rls: boolean;
  forced: boolean;
  policies: number;
}

const tenantTablesQuery = sql`
  SELECT c.relname AS "table",
         c.relrowsecurity AS "rls",
         c.relforcerowsecurity AS "forced",
         (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS "policies"
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND c.relkind IN ('r', 'p')
     AND EXISTS (
       SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
     )
   ORDER BY c.relname`;

function rowsOf<T>(result: unknown): T[] {
  // postgres-js 直接返回数组，PGlite 返回 { rows }
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

interface NonStandardPolicy {
  table: string;
  policy: string;
}

/**
 * 宽松策略之间是 OR 关系：任何一条表达式不对（甚至 true）都会放开跨租户访问，只查“有策略”不够。
 * 标准形态见迁移 0003 的 enable_tenant_isolation；确需特殊策略时必须在此登记理由并单独测试。
 */
const nonStandardPoliciesQuery = sql`
  SELECT c.relname AS "table", p.polname AS "policy"
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND NOT (
       p.polcmd = '*' AND p.polpermissive AND p.polroles = '{0}'::oid[]
       AND pg_get_expr(p.polqual, p.polrelid) = '(tenant_id = current_tenant_id())'
       AND pg_get_expr(p.polwithcheck, p.polrelid) = '(tenant_id = current_tenant_id())'
     )
   ORDER BY 1, 2`;

function violations(tables: TableRls[]): string[] {
  return tables.filter((t) => !t.rls || !t.forced || t.policies < 1).map((t) => t.table);
}

describe('守卫：带 tenant_id 的表必须启用并强制 RLS', () => {
  it('迁移后的所有租户表都已 ENABLE + FORCE RLS 且有策略', async () => {
    const tables = rowsOf<TableRls>(await testDb().db.execute(tenantTablesQuery));
    expect(tables.map((t) => t.table)).toEqual(
      expect.arrayContaining(['audit_events', 'command_ledger', 'tenant_memberships', 'tenant_setting_overrides']),
    );
    expect(violations(tables)).toEqual([]);
  });

  it('守卫本身有效：一张漏配 RLS 的新表会被查出来', async () => {
    const { db } = testDb();
    const found = await db
      .transaction(async (tx) => {
        await tx.execute(sql`CREATE TABLE guard_canary (id int, tenant_id uuid)`);
        const tables = rowsOf<TableRls>(await tx.execute(tenantTablesQuery));
        throw Object.assign(new Error('rollback'), { found: violations(tables) });
      })
      .catch((e: { found?: string[] }) => e.found);
    expect(found).toEqual(['guard_canary']);
  });

  it('租户表上的每条策略都是标准隔离形态（ALL、宽松、不限角色、USING 与 WITH CHECK 均按当前租户）', async () => {
    expect(rowsOf<NonStandardPolicy>(await testDb().db.execute(nonStandardPoliciesQuery))).toEqual([]);
  });

  it('守卫本身有效：表达式被改坏、或多出一条放行策略都会被查出来', async () => {
    const { db } = testDb();
    const found = await db
      .transaction(async (tx) => {
        await tx.execute(sql`ALTER POLICY tenant_isolation ON tenant_memberships USING (true)`);
        await tx.execute(sql`CREATE POLICY guard_open ON audit_events USING (true)`);
        const rows = rowsOf<NonStandardPolicy>(await tx.execute(nonStandardPoliciesQuery));
        throw Object.assign(new Error('rollback'), { found: rows.map((r) => `${r.table}.${r.policy}`) });
      })
      .catch((e: { found?: string[] }) => e.found);
    expect(found).toEqual(['audit_events.guard_open', 'tenant_memberships.tenant_isolation']);
  });

  it('不含 tenant_id 的表都在平台表豁免清单内（新增平台表必须在此登记理由）', async () => {
    // 豁免理由：这些表描述平台本身或跨租户的全局对象；除下方 tenantReadable 白名单外，app_user 无权访问
    const platformTables: Record<string, string> = {
      admin_regions: '公开行政区划、无租户数据、仅 SELECT',
      tenants: '租户本身',
      users: '全局身份，一人可属多租户',
      system_settings: '系统级预置，租户只读',
      platform_meta: '平台元数据（M0）',
      platform_job_failure_counts: '尚未取得租户列表的平台扫描连续失败次数，不含租户任务',
      platform_audit_events: '平台命令审计（全部平台命令，含所涉租户标记），只追加',
      platform_command_ledger: '平台写命令幂等台账',
      platform_command_failures: '平台命令失败审计（R1-T16，DEC-199），平台层受限通道，只追加',
      platform_operators: '平台运营身份（R1-T17），与租户内权限隔离，不属于任何租户',
      auth_account_state: '全局账号凭据 / 会话，与 users 同级：账号认证状态（代次与登录资格），B-01 S1a',
      auth_password_credentials: '全局账号凭据 / 会话，与 users 同级：密码摘要，B-01 S1a',
      auth_sessions: '全局账号凭据 / 会话，与 users 同级：登录会话（只存令牌哈希），B-01 S1a',
      auth_login_throttles: '全局账号凭据 / 会话，与 users 同级：登录限频与锁定桶（只存 HMAC 键），B-01 S1a',
      auth_attempt_leases: '全局账号凭据 / 会话，与 users 同级：登录尝试预留租约（只存 HMAC 键），B-01 S1a',
      auth_security_events: '全局账号凭据 / 会话，与 users 同级：认证安全事件，只追加，B-01 S1a',
      survey360_credential_key_versions:
        '360 凭据密钥版本的全局登记（F-076 §2.4）：部署级配置，只有版本号与时间，租户角色只读以便发放写回复核',
    };
    const result = await testDb().db.execute(sql`
      SELECT c.relname AS "table" FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
         AND NOT EXISTS (SELECT 1 FROM pg_attribute a
                          WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
       ORDER BY c.relname`);
    const tables = rowsOf<{ table: string }>(result).map((r) => r.table);
    expect(tables).toEqual(Object.keys(platformTables).sort());

    // 租户角色只读：公开行政区划、系统预置、凭据密钥版本登记（均不含租户数据与秘密）
    const tenantReadable = new Set(['admin_regions', 'system_settings', 'survey360_credential_key_versions']);
    for (const table of tables.filter((t) => !tenantReadable.has(t))) {
      const [row] = rowsOf<{ ok: boolean }>(
        await testDb().db.execute(sql`SELECT has_table_privilege(${APP_ROLE.tenant}, ${table}, 'SELECT') AS ok`),
      );
      expect({ table, readableByTenantRole: row?.ok }).toEqual({ table, readableByTenantRole: false });
    }
  });

  it('应用角色与平台角色不是超级用户、没有 BYPASSRLS、不能登录', async () => {
    const roles = rowsOf<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean; rolcanlogin: boolean }>(
      await testDb().db.execute(sql`
        SELECT rolname, rolsuper, rolbypassrls, rolcanlogin FROM pg_roles
         WHERE rolname IN (${APP_ROLE.tenant}, ${APP_ROLE.platform}) ORDER BY rolname`),
    );
    expect(roles).toEqual([
      { rolname: APP_ROLE.platform, rolsuper: false, rolbypassrls: false, rolcanlogin: false },
      { rolname: APP_ROLE.tenant, rolsuper: false, rolbypassrls: false, rolcanlogin: false },
    ]);
  });
});
