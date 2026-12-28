/**
 * B-01 S1a-2（设计 §3.8、§5.5.2、§5.5.3）：资格维护触发器、受限函数与权限、停用触发器、保留账号标识。
 * 锁序与并发交错见 AC-AUTH-S1a2-locks.test.ts，升级回填见 AC-AUTH-S1a2-upgrade.test.ts。
 */
import { randomUUID } from 'node:crypto';
import {
  type Db,
  getUser,
  permissionUserPersonLinks,
  revokePlatformOperator,
  setTenantStatus,
  setUserStatus,
  sql,
  withTenant,
} from '@italent/db';
import { pgErrorCode, useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { employmentSession } from './AC-EMP-support.js';
import {
  contextsOf,
  expectConsistent,
  insertSession,
  makeOperator,
  member,
  newTenant,
  newUser,
  probe,
  rowsOf,
  stateOf,
  unmember,
} from './support/auth-s1a.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const check = (actual: unknown, expected: unknown) => expect(actual).toEqual(expected);
const usableOf = async (userId: string) => (await stateOf(testDb().db, userId))?.usable;
const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => {
      const code = pgErrorCode(e);
      if (code === undefined) throw e;
      return code;
    },
  );
/** 租户表 app_user 无 DELETE：以表属主身份、带该租户上下文删（FORCE RLS 仍生效）。 */
const deleteMembers = (db: Db, tenantId: string) =>
  db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`);
    await tx.execute(sql`DELETE FROM tenant_memberships WHERE tenant_id = ${tenantId}::uuid`);
  });
/** 直接插入成员关系（租户上下文下以表属主身份写，触发器照常触发；不经平台命令，不产生审计行）。 */
const insertMember = (db: Db, tenantId: string, userId: string) =>
  db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`);
    await tx.execute(
      sql`INSERT INTO tenant_memberships (tenant_id, user_id) VALUES (${tenantId}::uuid, ${userId}::uuid)`,
    );
  });
const rejectionOf = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => e,
  );
/** 约束名：沿 cause 链找驱动给出的 constraint / constraint_name（驱动与 PGlite 的字段名不同）。 */
function constraintOf(error: unknown): string | undefined {
  let current = error as { constraint?: string; constraint_name?: string; cause?: unknown } | undefined;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    const name = current.constraint ?? current.constraint_name;
    if (typeof name === 'string') return name;
    current = current.cause as typeof current;
  }
  return undefined;
}
const suspend = async (tenantId: string, status: 'active' | 'suspended' | 'restoring') => {
  const { db } = testDb();
  const [row] = rowsOf<{ revision: number }>(
    await db.execute(sql`SELECT revision FROM tenants WHERE id = ${tenantId}::uuid`),
  );
  return setTenantStatus(db, { tenantId, status, expectedRevision: row!.revision }, cmd());
};

describe('AC-AUTH-S1a2-01 权限：受限函数固定 search_path、对 PUBLIC 无执行权、app_user 只可租户准入', () => {
  // S1a-2 的八个：三个平台入口 + 五个仅由触发器调用的内部函数（设计 §3.8）。
  const S1A2_FUNCTIONS = [
    'auth_login_eligibility',
    'auth_lock_accounts',
    'auth_membership_after_change',
    'auth_operator_after_change',
    'auth_tenant_status_after_change',
    'auth_user_contexts',
    'auth_users_after_disable',
    'auth_users_after_insert',
  ];
  // S1b-1 的五个（设计 §5.5.2）：四个公开给 app_platform 的限频入口 + 一个只被落定 / 回收调用的内部辅助函数。
  const S1B1_ENTRIES = ['auth_reserve_login', 'auth_settle_login', 'auth_release_login', 'auth_reclaim_login'];
  const S1B1_INVOKER_HELPERS = ['auth_expire_login_lock'];
  // S1b-2 的两个（设计 §5.4、§5.5.3）：登录 T2 的会话签发与摘要升级，都授予 app_platform。
  const S1B2_ENTRIES = ['auth_issue_session', 'auth_upgrade_digest'];
  // S1c-1a 的五个（DEC-1433、DEC-1436）：租户准入授 app_user，其余四个授 app_platform。
  const S1C1A_TENANT = ['auth_admit_tenant', 'auth_hold_tenant'];
  const S1C1A_ENTRIES = ['auth_admit_platform', 'auth_logout', 'auth_resolve_session', 'auth_touch_session'];
  // S1a-3 的一个（设计 §3.9）：auth-maintenance 的按步骤分批清理，只授予 app_platform。
  const S1A3_ENTRIES = ['auth_purge_expired'];
  const EXPECTED = [
    ...S1A2_FUNCTIONS,
    ...S1B1_ENTRIES,
    ...S1B1_INVOKER_HELPERS,
    ...S1B2_ENTRIES,
    ...S1C1A_TENANT,
    ...S1C1A_ENTRIES,
    'auth_hold_platform',
    ...S1A3_ENTRIES,
  ].sort();
  const PLATFORM_CALLABLE = [
    'auth_lock_accounts',
    'auth_login_eligibility',
    'auth_user_contexts',
    ...S1B1_ENTRIES,
    ...S1B2_ENTRIES,
    ...S1C1A_ENTRIES,
    'auth_hold_platform',
    ...S1A3_ENTRIES,
  ].sort();
  const names = (rows: { name: string }[]) => rows.map((r) => r.name).sort();

  it('auth_* 函数恰为 S1a-2 八个、S1b-1 五个、S1b-2 两个、S1c-1a 五个加 S1a-3 一个；内部辅助外均 SECURITY DEFINER，search_path 固定', async () => {
    const rows = rowsOf<{ name: string; definer: boolean; config: string[] | null }>(
      await testDb().db.execute(sql`SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config
        FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'auth\\_%' ORDER BY 1`),
    );
    expect(names(rows)).toEqual(EXPECTED);
    expect(names(rows.filter((r) => !r.definer))).toEqual(S1B1_INVOKER_HELPERS);
    expect(rows.filter((r) => !r.config?.includes('search_path=public, pg_temp'))).toEqual([]);
  });

  it('PUBLIC 无 EXECUTE；app_user 只能执行 auth_admit_tenant；app_platform 只能执行既定入口加 S1c-1a 四个与 S1a-3 一个', async () => {
    const rows = rowsOf<{ name: string; pub: boolean; app_user: boolean; platform: boolean }>(
      await testDb().db.execute(sql`SELECT p.proname AS name,
          has_function_privilege('public', p.oid, 'EXECUTE') AS pub,
          has_function_privilege('app_user', p.oid, 'EXECUTE') AS app_user,
          has_function_privilege('app_platform', p.oid, 'EXECUTE') AS platform
        FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'auth\\_%' ORDER BY 1`),
    );
    expect(names(rows)).toEqual(EXPECTED);
    expect(rows.filter((r) => r.pub)).toEqual([]);
    expect(names(rows.filter((r) => r.app_user))).toEqual(['auth_admit_tenant', 'auth_hold_tenant']);
    expect(names(rows.filter((r) => r.platform))).toEqual(PLATFORM_CALLABLE);
  });

  it('app_user 仍无 auth_* 表的任何直接权限（S1a-1 的 42501 边界不变）', async () => {
    const [row] = rowsOf<{ granted: boolean }>(
      await testDb().db
        .execute(sql`SELECT bool_or(has_table_privilege('app_user', c.oid, 'SELECT,INSERT,UPDATE,DELETE')) AS granted
        FROM pg_class c
         WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname LIKE 'auth\\_%'`),
    );
    expect(row?.granted).toBe(false);
  });
});

describe('AC-AUTH-S1a2-02 资格四个序列：计数只在对应路径增减一次，探针与源表重算一致', () => {
  it('active 租户的成员 active → revoked → active：1 → 0 → 1', async () => {
    const { db } = testDb();
    const [tenant, user] = [await newTenant(db), await newUser(db)];
    const created = await member(db, tenant.id, user.id);
    expect(await usableOf(user.id)).toBe(1);
    await expectConsistent(db, user.id, check);
    const revoked = await unmember(db, tenant.id, user.id, created.revision);
    expect(await usableOf(user.id)).toBe(0);
    await expectConsistent(db, user.id, check);
    await member(db, tenant.id, user.id, revoked.revision);
    expect(await usableOf(user.id)).toBe(1);
    await expectConsistent(db, user.id, check);
  });

  it('租户停用期间新增成员：0；停用 → 恢复隔离 → 重新开放：0 → 0 → 1；开放后再停用回到 0', async () => {
    const { db } = testDb();
    const [tenant, user] = [await newTenant(db), await newUser(db)];
    await suspend(tenant.id, 'suspended');
    await member(db, tenant.id, user.id);
    expect(await usableOf(user.id)).toBe(0);
    await suspend(tenant.id, 'restoring');
    expect(await usableOf(user.id)).toBe(0);
    await suspend(tenant.id, 'active');
    expect(await usableOf(user.id)).toBe(1);
    await expectConsistent(db, user.id, check);
    await suspend(tenant.id, 'suspended');
    expect(await usableOf(user.id)).toBe(0);
    await expectConsistent(db, user.id, check);
  });

  it('直接删有成员的租户被成员外键拒绝且计数不变；先删成员再删租户实际删到 1 行，计数保持 0（不重复扣）', async () => {
    const { db } = testDb();
    // 合成租户：不经建租户命令，没有任何审计 / 台账行引用它，第二次删除只可能被成员外键拦截或成功。
    const [created] = rowsOf<{ id: string }>(
      await db.execute(
        sql`INSERT INTO tenants (code, name) VALUES (${`s1a2-del-${uniqueSuffix()}`}, '删除序列') RETURNING id`,
      ),
    );
    const tenantId = created!.id;
    const user = await newUser(db);
    await insertMember(db, tenantId, user.id);
    expect(await usableOf(user.id)).toBe(1);
    const refused = await rejectionOf(db.execute(sql`DELETE FROM tenants WHERE id = ${tenantId}::uuid`));
    expect([pgErrorCode(refused), constraintOf(refused)]).toEqual([
      '23503',
      'tenant_memberships_tenant_id_tenants_id_fk',
    ]);
    expect(await usableOf(user.id)).toBe(1);
    await deleteMembers(db, tenantId);
    expect(await usableOf(user.id)).toBe(0);
    const deleted = rowsOf<{ id: string }>(
      await db.execute(sql`DELETE FROM tenants WHERE id = ${tenantId}::uuid RETURNING id`),
    );
    expect(deleted).toHaveLength(1);
    expect(await usableOf(user.id)).toBe(0);
    await expectConsistent(db, user.id, check);

    const [other, again] = [await newTenant(db), await newUser(db)];
    await member(db, other.id, again.id);
    await suspend(other.id, 'suspended'); // 已扣为 0；之后删成员不得再扣成 -1
    await deleteMembers(db, other.id);
    expect(await usableOf(again.id)).toBe(0);
  });

  it('运营登记 → 撤销 → 恢复 → 删除登记行 → 再登记：false → true → false → true → false', async () => {
    const { db } = testDb();
    const user = await newUser(db);
    const flag = async () => (await stateOf(db, user.id))?.operator;
    expect(await flag()).toBe(false);
    const granted = await makeOperator(db, user.id);
    expect(await flag()).toBe(true);
    await expectConsistent(db, user.id, check);
    const revoked = await revokePlatformOperator(db, { userId: user.id, expectedRevision: granted.revision }, cmd());
    expect(await flag()).toBe(false);
    await db.execute(sql`UPDATE platform_operators SET status = 'active' WHERE user_id = ${user.id}::uuid`);
    expect(await flag()).toBe(true);
    await db.execute(sql`DELETE FROM platform_operators WHERE user_id = ${user.id}::uuid`);
    expect(await flag()).toBe(false);
    expect(revoked.revision).toBeGreaterThan(granted.revision);
    await expectConsistent(db, user.id, check);
  });

  it('多租户成员：每个租户各计一次，停用其中一个租户只扣一次', async () => {
    const { db } = testDb();
    const [t1, t2, user] = [await newTenant(db), await newTenant(db), await newUser(db)];
    await member(db, t1.id, user.id);
    await member(db, t2.id, user.id);
    expect(await usableOf(user.id)).toBe(2);
    await suspend(t1.id, 'suspended');
    expect(await usableOf(user.id)).toBe(1);
    await expectConsistent(db, user.id, check);
  });
});

describe('AC-AUTH-S1a2-03 探针与本人上下文：只读状态行，未知账号固定一行 false', () => {
  it('未知账号与 NULL 都返回固定一行 false / false；有资格账号返回 true', async () => {
    const { db } = testDb();
    expect(await probe(db, randomUUID())).toEqual([{ has_usable_tenant: false, active_operator: false }]);
    expect(await probe(db, null)).toEqual([{ has_usable_tenant: false, active_operator: false }]);
    const [tenant, user] = [await newTenant(db), await newUser(db)];
    await member(db, tenant.id, user.id);
    await makeOperator(db, user.id);
    expect(await probe(db, user.id)).toEqual([{ has_usable_tenant: true, active_operator: true }]);
  });

  it('本人上下文只列 active 租户的 active 成员关系与有效运营身份', async () => {
    const { db } = testDb();
    const [live, parked, user] = [await newTenant(db), await newTenant(db), await newUser(db)];
    await member(db, live.id, user.id);
    await member(db, parked.id, user.id);
    await suspend(parked.id, 'suspended');
    await makeOperator(db, user.id);
    expect(await contextsOf(db, user.id)).toEqual([
      ['tenant', live.id],
      ['operator', null],
    ]);
  });
});

describe('AC-AUTH-S1a2-04 账号创建与停用触发器：状态行随账号出现，停用推进代次并撤销会话；重聘启用不恢复', () => {
  it('新建账号立即有状态行（代次 0、可用租户 0、非运营）', async () => {
    const user = await newUser(testDb().db);
    expect(await stateOf(testDb().db, user.id)).toEqual({ epoch: '0', usable: 0, operator: false });
  });

  it('停用推进代次并撤销该账号全部未撤销会话（user_disabled），不碰他人会话与已撤销原因；非状态更新不触发', async () => {
    const { db } = testDb();
    const user = await newUser(db);
    const live = await insertSession(db, user.id);
    const earlier = await insertSession(db, user.id, { revokedAt: new Date(), reason: 'logout' });
    const other = await insertSession(db, (await newUser(db)).id);
    const row = await getUser(db, user.id);
    await setUserStatus(db, { userId: user.id, status: 'disabled', expectedRevision: row!.revision }, cmd());
    expect((await stateOf(db, user.id))?.epoch).toBe('1');
    const sessions = rowsOf<{ id: string; revoked: boolean; reason: string | null }>(
      await db.execute(sql`SELECT id::text, revoked_at IS NOT NULL AS revoked, revoke_reason AS reason
        FROM auth_sessions WHERE id IN (${live}::uuid, ${earlier}::uuid, ${other}::uuid)`),
    );
    const by = Object.fromEntries(sessions.map((s) => [s.id, s]));
    expect(by[live]).toMatchObject({ revoked: true, reason: 'user_disabled' });
    expect(by[earlier]).toMatchObject({ revoked: true, reason: 'logout' });
    expect(by[other]).toMatchObject({ revoked: false, reason: null });
    await db.execute(sql`UPDATE users SET display_name = '改名' WHERE id = ${user.id}::uuid`);
    expect((await stateOf(db, user.id))?.epoch).toBe('1');
  });

  it('经 0184 tenant_rehire_enable_account 重聘恢复 active 后，旧会话仍为 revoked，代次不回退', async () => {
    const { db } = testDb();
    const world = await employmentSession(db, 's1a2-rehire');
    const person = await world.employee();
    await withTenant(db, world.tenant.id, (tx) =>
      tx
        .insert(permissionUserPersonLinks)
        .values({ tenantId: world.tenant.id, userId: world.user.id, employeeId: person.id }),
    );
    const session = await insertSession(db, world.user.id);
    const current = await getUser(db, world.user.id);
    const disabled = await setUserStatus(
      db,
      { userId: world.user.id, status: 'disabled', expectedRevision: current!.revision },
      cmd(),
    );
    const epoch = (await stateOf(db, world.user.id))?.epoch;
    expect(epoch).toBe('1');
    const outcome = await withTenant(db, world.tenant.id, async (tx) =>
      rowsOf<{ outcome: string }>(
        await tx.execute(sql`SELECT * FROM tenant_rehire_enable_account(${world.user.id}::uuid, ${disabled.revision},
          NULL, ${randomUUID()})`),
      ),
    );
    expect(outcome[0]?.outcome).toBe('enabled');
    const [row] = rowsOf<{ revoked: boolean; reason: string | null }>(
      await db.execute(sql`SELECT revoked_at IS NOT NULL AS revoked, revoke_reason AS reason FROM auth_sessions
        WHERE id = ${session}::uuid`),
    );
    expect(row).toEqual({ revoked: true, reason: 'user_disabled' });
    expect((await stateOf(db, world.user.id))?.epoch).toBe(epoch);
  });
});

describe('AC-AUTH-S1a2-05 保留账号标识：全 0 UUID 不得作为真实账号 ID（写入层拒绝）', () => {
  const insertWithId = (id: string) =>
    testDb().db.execute(
      sql`INSERT INTO users (id, email, display_name)
          VALUES (${id}::uuid, ${`s1a2-${uniqueSuffix()}@example.com`}, '保留标识')`,
    );

  it('显式指定全 0 UUID 建账号被拒绝（CHECK，23514）；普通 UUID 照常可建', async () => {
    expect(await codeOf(insertWithId('00000000-0000-0000-0000-000000000000'))).toBe('23514');
    expect(await codeOf(insertWithId(randomUUID()))).toBeUndefined();
  });

  it('改已有账号 ID 为全 0 UUID 同样被拒绝', async () => {
    const user = await newUser(testDb().db);
    expect(
      await codeOf(
        testDb().db.execute(
          sql`UPDATE users SET id = '00000000-0000-0000-0000-000000000000'::uuid WHERE id = ${user.id}::uuid`,
        ),
      ),
    ).toBe('23514');
  });
});
