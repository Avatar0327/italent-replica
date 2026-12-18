/**
 * B-01 正式登录·数据层（docs/08_设计/B-01_正式登录_设计.md §3，S1a）。
 * 全部是平台级表：账号全局，一个用户可属多个租户，不带 tenant_id、不进 tenantReadable，
 * app_user 无任何权限，应用只经 withPlatform 访问；租户事务只经迁移里的受限函数（§3.8）。
 * 本片（S1a-1）只建表与约束；资格回填、资格 / 停用触发器、受限函数属 S1a-2，清理任务属 S1a-3。
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { bytea } from './types.js';
import { users } from './tenancy.js';

const at = (name: string) => timestamp(name, { withTimezone: true });
const nowAt = (name: string) => at(name).notNull().defaultNow();
const userRef = () =>
  uuid('user_id')
    .notNull()
    .references(() => users.id);

/** §3.1：持久凭据代次与登录资格；一个账号一条，随账号创建确保存在，从不删除。 */
export const authAccountState = pgTable(
  'auth_account_state',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id),
    credentialEpoch: bigint('credential_epoch', { mode: 'number' }).notNull().default(0),
    usableTenantCount: integer('usable_tenant_count').notNull().default(0),
    activeOperator: boolean('active_operator').notNull().default(false),
    updatedAt: nowAt('updated_at'),
  },
  (t) => [
    // 计数增减不对称会在这里暴露为失败，而不是被 GREATEST 悄悄掩盖
    check('auth_account_state_usable_nonneg', sql`${t.usableTenantCount} >= 0`),
  ],
);

/** §3.2：密码摘要；没有凭据行的账号无法登录。 */
export const authPasswordCredentials = pgTable('auth_password_credentials', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id),
  digest: text('digest').notNull(),
  pepperVersion: text('pepper_version').notNull(),
  tenantScope: uuid('tenant_scope'),
  passwordChangedAt: nowAt('password_changed_at'),
  createdAt: nowAt('created_at'),
  updatedAt: nowAt('updated_at'),
});

export const AUTH_REVOKE_REASONS = [
  'logout',
  'password_changed',
  'credential_reset',
  'user_disabled',
  'privilege_expanded',
  'evicted',
  'restore_sealed',
] as const;
const REVOKE_REASON_LIST = sql.raw(AUTH_REVOKE_REASONS.map((r) => `'${r}'`).join(', '));

/** §3.3：会话；令牌只存 SHA-256，明文只出现在 Set-Cookie。 */
export const authSessions = pgTable(
  'auth_sessions',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tokenHash: bytea('token_hash').notNull().unique(),
    userId: userRef(),
    credentialEpoch: bigint('credential_epoch', { mode: 'number' }).notNull(),
    rememberMe: boolean('remember_me').notNull(),
    createdAt: nowAt('created_at'),
    lastSeenAt: nowAt('last_seen_at'),
    absoluteExpiresAt: at('absolute_expires_at').notNull(),
    revokedAt: at('revoked_at'),
    revokeReason: text('revoke_reason'),
    clientBucket: text('client_bucket'),
  },
  (t) => [
    index('auth_sessions_live_user')
      .on(t.userId)
      .where(sql`${t.revokedAt} IS NULL`),
    index('auth_sessions_absolute_expires').on(t.absoluteExpiresAt),
    index('auth_sessions_revoked_at')
      .on(t.revokedAt)
      .where(sql`${t.revokedAt} IS NOT NULL`),
    check(
      'auth_sessions_revoke_reason_valid',
      sql`${t.revokeReason} IS NULL OR ${t.revokeReason} IN (${REVOKE_REASON_LIST})`,
    ),
    check('auth_sessions_revoke_pair', sql`(${t.revokedAt} IS NULL) = (${t.revokeReason} IS NULL)`),
  ],
);

/** §3.4：固定窗口限频桶；库里只有 HMAC 键，不存登录名与 IP 明文。 */
export const authLoginThrottles = pgTable(
  'auth_login_throttles',
  {
    scope: text('scope').notNull(),
    key: bytea('key').notNull(),
    windowStartedAt: at('window_started_at').notNull(),
    requestCount: integer('request_count').notNull().default(0),
    confirmedFailures: integer('confirmed_failures').notNull().default(0),
    lockedUntil: at('locked_until'),
    updatedAt: nowAt('updated_at'),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.key] }),
    check('auth_login_throttles_scope_valid', sql`${t.scope} IN ('ip_request', 'ip_failure', 'account', 'account_ip')`),
    index('auth_login_throttles_window')
      .on(t.windowStartedAt)
      .where(sql`${t.lockedUntil} IS NULL`),
    index('auth_login_throttles_locked')
      .on(t.lockedUntil)
      .where(sql`${t.lockedUntil} IS NOT NULL`),
  ],
);

/** §3.4：登录尝试预留租约，三个失败桶各记键与窗口；只存 HMAC 桶键和随机 ID。 */
export const authAttemptLeases = pgTable(
  'auth_attempt_leases',
  {
    id: uuid('id').primaryKey(),
    ipKey: bytea('ip_key').notNull(),
    accountKey: bytea('account_key').notNull(),
    accountIpKey: bytea('account_ip_key').notNull(),
    windowStartedAt: at('window_started_at').notNull(),
    expiresAt: at('expires_at').notNull(),
  },
  (t) => [
    index('auth_attempt_leases_ip').on(t.ipKey, t.windowStartedAt, t.expiresAt),
    index('auth_attempt_leases_account').on(t.accountKey, t.windowStartedAt, t.expiresAt),
    index('auth_attempt_leases_account_ip').on(t.accountIpKey, t.windowStartedAt, t.expiresAt),
    index('auth_attempt_leases_expires').on(t.expiresAt),
  ],
);

export const AUTH_SECURITY_EVENT_KINDS = [
  'login_succeeded',
  'logout',
  'locked',
  'unlocked',
  'credential_issued',
  'credential_set',
  'password_changed',
  'credential_revoked',
  'sessions_revoked',
  'pepper_rotated',
  'restore_sealed',
] as const;

/**
 * §3.5：受控安全事件（DEC-377④），只追加（UPDATE 由迁移里的触发器拒绝）、保留 180 天。
 * detail 按 kind 白名单：只允许登记的键与受控值（函数 chk_auth_event_detail，见迁移），
 * 不再靠键名黑名单——黑名单拦不住写在普通字段里的登录名，又会误拒版本号、时间戳这类非秘密元数据。
 */
export const authSecurityEvents = pgTable(
  'auth_security_events',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    occurredAt: nowAt('occurred_at'),
    kind: text('kind').notNull(),
    userId: uuid('user_id').references(() => users.id),
    accountKey: bytea('account_key'),
    clientBucket: text('client_bucket'),
    sessionId: uuid('session_id'),
    actorUserId: uuid('actor_user_id'),
    actorTenantId: uuid('actor_tenant_id'),
    detail: jsonb('detail')
      .notNull()
      .default(sql`'{}'::jsonb`),
  },
  (t) => [
    check(
      'auth_security_events_kind_valid',
      sql`${t.kind} IN (${sql.raw(AUTH_SECURITY_EVENT_KINDS.map((k) => `'${k}'`).join(', '))})`,
    ),
    check('auth_security_events_detail_valid', sql`chk_auth_event_detail(${t.kind}, ${t.detail})`),
    index('auth_security_events_occurred').on(t.occurredAt),
    index('auth_security_events_user').on(t.userId, t.occurredAt),
  ],
);
