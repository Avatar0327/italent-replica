/**
 * B-01 S1a-1（设计 §3.1～§3.5、§3.7；S1-16 本片部分）：六张认证表的结构、权限、安全事件 detail 白名单与备份排除。
 * 本片不含初始化回填、触发器与受限函数（S1a-2）、清理任务（S1a-3）。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import {
  createPgDb,
  createTenant,
  createUser,
  exportTenantBackup,
  grantMembership,
  sql,
  withPlatform,
  withTenant,
} from '@italent/db';
import { tenantTables } from '../../packages/db/src/tenant-backup.js';
import { pgErrorCode, testDbMode, useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const rowsOf = <T>(v: unknown): T[] => (Array.isArray(v) ? v : (v as { rows: T[] }).rows) as T[];
/** 负例用：取被拒语句的 SQLSTATE。语句成功返回 undefined；取不到 SQLSTATE 的异常原样抛出，不当作成功（P3）。正例直接 await 写入。 */
const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => {
      const code = pgErrorCode(e);
      if (code === undefined) throw e;
      return code;
    },
  );

/** 设计 §3.1～§3.5 逐表的列、索引、外键（与 Drizzle schema、迁移三处一致）。 */
const SHAPE: Record<string, { columns: string[]; indexes: string[]; fks: string[] }> = {
  auth_account_state: {
    columns: ['user_id', 'credential_epoch', 'usable_tenant_count', 'active_operator', 'updated_at'],
    indexes: ['auth_account_state_pkey'],
    fks: ['user_id->users'],
  },
  auth_password_credentials: {
    columns: ['user_id', 'digest', 'pepper_version', 'tenant_scope', 'password_changed_at', 'created_at', 'updated_at'],
    indexes: ['auth_password_credentials_pkey'],
    fks: ['user_id->users'],
  },
  auth_sessions: {
    columns: [
      ...'id,token_hash,user_id,credential_epoch,remember_me,created_at,last_seen_at,absolute_expires_at'.split(','),
    ].concat(['revoked_at', 'revoke_reason', 'client_bucket']),
    indexes: [
      'auth_sessions_absolute_expires',
      'auth_sessions_live_user',
      'auth_sessions_pkey',
      'auth_sessions_revoked_at',
      'auth_sessions_token_hash_unique',
    ],
    fks: ['user_id->users'],
  },
  auth_login_throttles: {
    columns: [...'scope,key,window_started_at,request_count,confirmed_failures,locked_until,updated_at'.split(',')],
    indexes: ['auth_login_throttles_locked', 'auth_login_throttles_scope_key_pk', 'auth_login_throttles_window'],
    fks: [],
  },
  auth_attempt_leases: {
    columns: ['id', 'ip_key', 'account_key', 'account_ip_key', 'window_started_at', 'expires_at'],
    indexes: [
      'auth_attempt_leases_account',
      'auth_attempt_leases_account_ip',
      'auth_attempt_leases_expires',
      'auth_attempt_leases_ip',
      'auth_attempt_leases_pkey',
    ],
    fks: [],
  },
  auth_security_events: {
    columns: [
      ...'id,occurred_at,kind,user_id,account_key,client_bucket,session_id,actor_user_id,actor_tenant_id,detail'.split(
        ',',
      ),
    ],
    indexes: ['auth_security_events_occurred', 'auth_security_events_pkey', 'auth_security_events_user'],
    fks: ['user_id->users'],
  },
};
const AUTH_TABLES = Object.keys(SHAPE).sort();
const tableList = sql.join(
  AUTH_TABLES.map((t) => sql`${t}`),
  sql`, `,
);

describe('AC-AUTH-S1a1-01 表结构：六张平台表，列 / 索引 / 外键与设计一致（§3.1～§3.5）', () => {
  it('恰好六张 auth_* 表，不含 tenant_id，不建 S2a 设密令牌表', async () => {
    const found = rowsOf<{ t: string; has_tenant: boolean }>(
      await testDb().db.execute(sql`SELECT c.relname AS t, EXISTS (SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped) AS has_tenant
        FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname LIKE 'auth\_%'
        ORDER BY 1`),
    );
    expect(found.map((r) => r.t)).toEqual(AUTH_TABLES);
    expect(found.filter((r) => r.has_tenant)).toEqual([]);
  });

  it.each(AUTH_TABLES)('%s：列、索引、外键逐项一致', async (table) => {
    const { db } = testDb();
    const columns = rowsOf<{ c: string }>(
      await db.execute(sql`SELECT column_name AS c FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ${table}`),
    );
    const indexes = rowsOf<{ i: string }>(
      await db.execute(sql`SELECT indexname AS i FROM pg_indexes WHERE schemaname = 'public' AND tablename = ${table}`),
    );
    const fks = rowsOf<{ f: string }>(
      await db.execute(sql`SELECT a.attname || '->' || rc.relname AS f FROM pg_constraint k
        JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class rc ON rc.oid = k.confrelid
        JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
        WHERE k.contype = 'f' AND c.relname = ${table}`),
    );
    const want = SHAPE[table]!;
    expect(columns.map((r) => r.c).sort()).toEqual([...want.columns].sort());
    expect(indexes.map((r) => r.i).sort()).toEqual([...want.indexes].sort());
    expect(fks.map((r) => r.f).sort()).toEqual(want.fks);
  });

  it('会话与限频的受控取值：revoke_reason、scope、撤销成对、代次非负', async () => {
    const { db } = testDb();
    const user = await createUser(db, { email: `s1a1-${uniqueSuffix()}@example.com`, displayName: '结构账号' }, cmd());
    const session = (reason: string | null, revokedAt: string | null) =>
      db.execute(sql`INSERT INTO auth_sessions (token_hash, user_id, credential_epoch, remember_me, absolute_expires_at,
        revoked_at, revoke_reason) VALUES (decode(${randomBytes(32).toString('hex')}, 'hex'), ${user.id}::uuid, 0,
        false,
        now() + interval '12 hours', ${revokedAt}::timestamptz, ${reason})`);
    await session(null, null);
    await session('logout', new Date().toISOString());
    expect(await codeOf(session('bogus', new Date().toISOString()))).toBe('23514');
    expect(await codeOf(session('logout', null))).toBe('23514'); // 撤销时间与原因必须成对
    const throttle = (scope: string) =>
      db.execute(sql`INSERT INTO auth_login_throttles (scope, key, window_started_at)
        VALUES (${scope}, decode(${randomBytes(32).toString('hex')}, 'hex'), now())`);
    await throttle('account_ip');
    expect(await codeOf(throttle('login_name'))).toBe('23514');
    expect(
      await codeOf(
        db.execute(sql`INSERT INTO auth_account_state (user_id, usable_tenant_count)
        VALUES (${user.id}::uuid, -1)`),
      ),
    ).toBe('23514');
  });
});

describe('AC-AUTH-S1a1-02 权限：app_user 无任何 auth_* 权限，本片不授予 app_platform', () => {
  it('app_user、PUBLIC、app_platform 对六表无任何表权限', async () => {
    for (const role of ['app_user', 'app_platform']) {
      const privileges = rowsOf<{ t: string; p: string }>(
        await testDb().db.execute(sql`SELECT t.t, p.p FROM unnest(ARRAY[${tableList}]::text[]) AS t(t),
          unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p(p)
          WHERE has_table_privilege(${role}, 'public.' || t.t, p.p)`),
      );
      expect({ role, privileges }).toEqual({ role, privileges: [] });
    }
    const acl = rowsOf<{ t: string; acl: string | null }>(
      await testDb().db.execute(sql`SELECT c.relname AS t, c.relacl::text AS acl FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY(ARRAY[${tableList}]::text[])`),
    );
    expect(acl.length).toBe(AUTH_TABLES.length);
    // relacl 里 PUBLIC 的授权项没有角色名，形如 `{=r/owner}` 或 `,=r/owner`
    expect(acl.filter((r) => r.acl && /[{,]=/.test(r.acl))).toEqual([]);
  });

  it('租户事务（app_user）与平台事务（app_platform）直接读写 auth_* 都得 42501', async () => {
    const { db } = testDb();
    const tenant = await createTenant(db, { code: `s1a1-${uniqueSuffix()}`, name: '认证权限租户' }, cmd());
    for (const table of AUTH_TABLES) {
      const read = (run: (q: ReturnType<typeof sql>) => Promise<unknown>) =>
        codeOf(run(sql.raw(`SELECT 1 FROM ${table} LIMIT 1`)));
      const write = (run: (q: ReturnType<typeof sql>) => Promise<unknown>) =>
        codeOf(run(sql.raw(`DELETE FROM ${table}`)));
      const asTenant = (q: ReturnType<typeof sql>) => withTenant(db, tenant.id, (tx) => tx.execute(q));
      const asPlatform = (q: ReturnType<typeof sql>) => withPlatform(db, (tx) => tx.execute(q));
      expect({ table, who: 'tenant-read', code: await read(asTenant) }).toMatchObject({ code: '42501' });
      expect({ table, who: 'tenant-write', code: await write(asTenant) }).toMatchObject({ code: '42501' });
      expect({ table, who: 'platform-read', code: await read(asPlatform) }).toMatchObject({ code: '42501' });
      expect({ table, who: 'platform-write', code: await write(asPlatform) }).toMatchObject({ code: '42501' });
    }
  });
});

/** 每种 kind 的合法正例（设计 §3.5 的 11 种），detail 只含受控值的非秘密元数据。 */
const POSITIVE: Record<string, Record<string, unknown>[]> = {
  login_succeeded: [{}, { rememberMe: true }],
  logout: [{}, { reason: 'self' }],
  locked: [{}, { scope: 'account', lockedUntil: '2026-12-11T12:00:00.000Z' }],
  unlocked: [{}, { scope: 'account_ip', reason: 'expired' }],
  credential_issued: [{}, { purpose: 'activation', via: 'tenant' }],
  credential_set: [{}, { purpose: 'reset', via: 'cli', passwordChangedAt: '2026-12-11T12:00:00Z' }],
  password_changed: [{}, { passwordChangedAt: '2026-12-11T12:00:00.123456+08:00' }],
  credential_revoked: [{}, { reason: 'credential_reset' }],
  sessions_revoked: [{}, { reason: 'password_changed', revokedCount: 3 }, { revokedCount: 1_000_000 }],
  // 版本标签与计数的格式设计未约定，只要求“非秘密、宽松”：日期式标签、封存整库的实际撤销数都不能被误拒（R2 P2-1）
  pepper_rotated: [
    {},
    { pepperVersion: 'v2' },
    { pepperVersion: 'v2', previousPepperVersion: 'v1' },
    { pepperVersion: '2026-12', previousPepperVersion: '2026.06-a' },
  ],
  restore_sealed: [{}, { revokedCount: 12 }, { revokedCount: 1_000_000 }, { revokedCount: 123_456_789_012 }],
};
const KINDS = Object.keys(POSITIVE);

describe('AC-AUTH-S1a1-03 安全事件 detail：按 kind 白名单键与受控值（§3.5，审查 P2-4）', () => {
  const insertEvent = (kind: string, detail: unknown) =>
    testDb().db.execute(sql`INSERT INTO auth_security_events (kind, detail)
      VALUES (${kind}, ${JSON.stringify(detail)}::jsonb)`);

  it('kind 恰为设计列出的 11 种；登录失败不是 kind', async () => {
    expect(await codeOf(insertEvent('login_failed', {}))).toBe('23514');
    for (const kind of KINDS) await insertEvent(kind, {});
  });

  it.each(KINDS)('%s：合法元数据（只有受控值）能写入', async (kind) => {
    for (const detail of POSITIVE[kind]!) await insertEvent(kind, detail);
  });

  it.each(['password', 'token', 'cookie', 'pepper', 'loginName', 'login_name', 'email', 'secret', 'note'])(
    '敏感或未登记的键 %s 被拒（顶层与嵌套层，每种 kind）',
    async (key) => {
      for (const kind of KINDS) {
        expect(await codeOf(insertEvent(kind, { [key]: 'x' })), `${kind}.${key}`).toBe('23514');
        expect(await codeOf(insertEvent(kind, { nested: { [key]: 'x' } })), `${kind}.nested.${key}`).toBe('23514');
      }
    },
  );

  it('键属于别的 kind 也被拒（不是一份通用白名单）', async () => {
    expect(await codeOf(insertEvent('login_succeeded', { pepperVersion: 'v1' }))).toBe('23514');
    expect(await codeOf(insertEvent('locked', { passwordChangedAt: '2026-12-11T12:00:00Z' }))).toBe('23514');
    expect(await codeOf(insertEvent('logout', { scope: 'account' }))).toBe('23514');
  });

  it('普通字段里塞合成登录名 / 邮箱 / 令牌样式值被拒', async () => {
    const synthetic = ['alice.synthetic@example.com', 'alice_synthetic', `tok_${randomBytes(32).toString('hex')}`, ''];
    const fields: [string, string][] = [
      ['locked', 'scope'],
      ['unlocked', 'reason'],
      ['logout', 'reason'],
      ['credential_issued', 'purpose'],
      ['credential_set', 'via'],
      ['sessions_revoked', 'reason'],
      ['pepper_rotated', 'pepperVersion'],
      ['pepper_rotated', 'previousPepperVersion'],
      ['password_changed', 'passwordChangedAt'],
      ['locked', 'lockedUntil'],
    ];
    for (const [kind, key] of fields)
      for (const value of synthetic)
        expect(await codeOf(insertEvent(kind, { [key]: value })), `${kind}.${key}=${value.slice(0, 12)}`).toBe('23514');
  });

  it('JSON 标量 / 数组 / null / 类型或取值不符被拒', async () => {
    for (const bad of ['alice.synthetic@example.com', 42, true, null, [], ['scope'], [{ scope: 'account' }]])
      expect(await codeOf(insertEvent('locked', bad)), JSON.stringify(bad)).toBe('23514');
    const wrong: [string, Record<string, unknown>][] = [
      ['login_succeeded', { rememberMe: 'true' }],
      ['sessions_revoked', { revokedCount: '3' }],
      ['sessions_revoked', { revokedCount: -1 }],
      ['sessions_revoked', { revokedCount: 1.5 }],
      ['restore_sealed', { revokedCount: 1e19 }], // 超出 bigint 范围
      ['pepper_rotated', { pepperVersion: 'x'.repeat(33) }],
      ['pepper_rotated', { pepperVersion: 'v 2' }],
      ['pepper_rotated', { pepperVersion: 2 }],
      ['locked', { scope: { a: 1 } }],
      ['locked', { scope: ['account'] }],
      ['locked', { scope: null }],
    ];
    for (const [kind, detail] of wrong)
      expect(await codeOf(insertEvent(kind, detail)), JSON.stringify(detail)).toBe('23514');
  });
});

describe('AC-AUTH-S1a1-03b detail 校验与 standard_conforming_strings 无关（IMMUTABLE，R2 P2-2）', () => {
  // PG 专属：新开会话，首次执行校验时的 scs 取值不同，同一合法输入的结果必须相同。
  it.skipIf(testDbMode() !== 'pg')('两个新会话在 scs=on / off 下写入同一合法 passwordChangedAt 都成功', async () => {
    const rows = rowsOf<{ name: string }>(await testDb().db.execute(sql`SELECT current_database() AS name`));
    const name = rows[0]!.name;
    for (const scs of ['on', 'off']) {
      const url = new URL(process.env.TEST_DATABASE_URL!);
      url.pathname = `/${name}`;
      url.searchParams.set('standard_conforming_strings', scs);
      const session = createPgDb(url.toString(), { max: 1 });
      try {
        const [row] = rowsOf<{ v: string }>(await session.db.execute(sql`SHOW standard_conforming_strings`));
        expect(Object.values(row!)[0]).toBe(scs);
        await session.db.execute(sql`INSERT INTO auth_security_events (kind, detail) VALUES ('password_changed',
          ${JSON.stringify({ passwordChangedAt: '2026-12-11T12:00:00.123456+08:00' })}::jsonb)`);
        await session.db.execute(sql`INSERT INTO auth_security_events (kind, detail) VALUES ('locked',
          ${JSON.stringify({ scope: 'account', lockedUntil: '2026-12-11T12:00:00Z' })}::jsonb)`);
      } finally {
        await session.close();
      }
    }
  });
});

describe('AC-AUTH-S1a1-04 安全事件只追加', () => {
  it('UPDATE 被拒（任何列、含属主）；保留期清理用的 DELETE 不被触发器拦', async () => {
    const { db } = testDb();
    const id = randomUUID();
    await db.execute(sql`INSERT INTO auth_security_events (id, kind, detail) VALUES (${id}::uuid, 'logout', '{}')`);
    for (const set of [sql`kind = 'locked'`, sql`detail = '{"reason":"self"}'::jsonb`, sql`client_bucket = 'x'`])
      expect(await codeOf(db.execute(sql`UPDATE auth_security_events SET ${set} WHERE id = ${id}::uuid`))).toBe(
        '55000',
      );
    const [row] = rowsOf<{ kind: string; detail: unknown }>(
      await db.execute(sql`SELECT kind, detail FROM auth_security_events WHERE id = ${id}::uuid`),
    );
    expect(row).toEqual({ kind: 'logout', detail: {} });
    await db.execute(sql`DELETE FROM auth_security_events WHERE id = ${id}::uuid`);
  });
});

describe('AC-AUTH-S1a1-05 租户备份与导出结果排除 auth_*（§3.7）', () => {
  let tenantId: string;
  let memberId: string;
  beforeAll(async () => {
    const { db } = testDb();
    const tenant = await createTenant(db, { code: `s1a1-${uniqueSuffix()}`, name: '认证备份租户' }, cmd());
    const user = await createUser(db, { email: `s1a1-${uniqueSuffix()}@example.com`, displayName: '备份账号' }, cmd());
    // 账号是该租户成员（会随导出带出 users 行），且有会话、事件各一条：证明导出确实没带出认证数据
    await grantMembership(db, { tenantId: tenant.id, userId: user.id, expectedRevision: 0 }, cmd());
    await db.execute(sql`INSERT INTO auth_sessions (token_hash, user_id, credential_epoch, remember_me,
        absolute_expires_at) VALUES (decode(${randomBytes(32).toString('hex')}, 'hex'), ${user.id}::uuid, 0, false,
        now() + interval '12 hours')`);
    await db.execute(sql`INSERT INTO auth_security_events (kind, user_id, detail)
      VALUES ('login_succeeded', ${user.id}::uuid, '{}')`);
    tenantId = tenant.id;
    memberId = user.id;
  });

  it('备份表清单不含 auth_*（无 tenant_id 列的平台表不被当作租户表）', async () => {
    const names = await testDb().db.transaction((tx) => tenantTables(tx));
    expect(names.filter((n) => n.startsWith('auth_'))).toEqual([]);
    expect(names.length).toBeGreaterThan(50);
  });

  it('导出结果的租户表、平台表、空值登记都不含 auth_* 数据', async () => {
    const backup = await exportTenantBackup(testDb().db, { tenantId, codeVersion: 'auth-s1a1' }, cmd());
    const keys = [...Object.keys(backup.tables), ...Object.keys(backup.platform), ...Object.keys(backup.jsonNulls)];
    expect(keys.filter((k) => /^(platform\.)?auth_/.test(k))).toEqual([]);
    expect(backup.platform.users.map((u) => u.id)).toContain(memberId); // 账号确实在导出里
    expect(Object.keys(backup.platform).sort()).toEqual(['systemSettings', 'tenants', 'users']);
    expect(JSON.stringify(backup)).not.toContain('token_hash');
    expect(JSON.stringify(backup)).not.toContain('login_succeeded');
  });
});
