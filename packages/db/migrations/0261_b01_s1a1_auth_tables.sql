-- B-01 S1a-1 手写部分（设计 §3.5）：安全事件 detail 按 kind 白名单；须先于建表，CHECK 要引用它。
-- 每行 = (kind, 键, JSON 类型, 值的受控格式)；键与值都要命中，未登记的键、类型不符、值格式不符一律拒绝。
-- 取代“键名黑名单”：黑名单拦不住普通字段里的登录名 / 邮箱，又误拒版本号、时间戳这类非秘密元数据。
-- 正则不含反斜杠：普通字符串里的反斜杠随 standard_conforming_strings 变义，会让 IMMUTABLE 不成立（R2 P2-2）。
-- pepperVersion 只是非秘密版本标签（设计未约定格式）：1～32 位字母数字 . -；不含 @ 和下划线，邮箱 / 合成登录名 / tok_ 令牌样式仍被拒。
-- 计数 ≤ 18 位十进制（落在 bigint 内），设计对整库撤销数无更小上限。
-- 不以 auth_ 开头命名：auth_* 函数约定为受限 SECURITY DEFINER 入口（S1a-2），这里是纯函数，PUBLIC 可执行。
CREATE FUNCTION chk_auth_event_detail(k text, d jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp
  AS $$
  SELECT CASE WHEN jsonb_typeof(d) = 'object' THEN NOT EXISTS (
    SELECT 1 FROM jsonb_each(d) e WHERE NOT EXISTS (
      SELECT 1 FROM (VALUES
        ('login_succeeded', 'rememberMe', 'boolean', '^(true|false)$'),
        ('logout', 'reason', 'string', '^(self|operator)$'),
        ('locked', 'scope', 'string', '^(account|account_ip|ip_failure|ip_request)$'),
        ('locked', 'lockedUntil', 'string', '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'),
        ('unlocked', 'scope', 'string', '^(account|account_ip|ip_failure|ip_request)$'),
        ('unlocked', 'reason', 'string', '^(expired|operator)$'),
        ('credential_issued', 'purpose', 'string', '^(activation|reset)$'),
        ('credential_issued', 'via', 'string', '^(tenant|platform|cli)$'),
        ('credential_set', 'purpose', 'string', '^(activation|reset)$'),
        ('credential_set', 'via', 'string', '^(tenant|platform|cli)$'),
        ('credential_set', 'passwordChangedAt', 'string', '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'),
        ('password_changed', 'passwordChangedAt', 'string', '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'),
        ('credential_revoked', 'reason', 'string', '^(logout|password_changed|credential_reset|user_disabled|privilege_expanded|evicted|restore_sealed|operator)$'),
        ('sessions_revoked', 'reason', 'string', '^(logout|password_changed|credential_reset|user_disabled|privilege_expanded|evicted|restore_sealed|operator)$'),
        ('sessions_revoked', 'revokedCount', 'number', '^(0|[1-9][0-9]{0,17})$'),
        ('pepper_rotated', 'pepperVersion', 'string', '^[A-Za-z0-9.-]{1,32}$'),
        ('pepper_rotated', 'previousPepperVersion', 'string', '^[A-Za-z0-9.-]{1,32}$'),
        ('restore_sealed', 'revokedCount', 'number', '^(0|[1-9][0-9]{0,17})$')
      ) AS w(kind, key, jtype, pattern)
      WHERE w.kind = k AND w.key = e.key AND w.jtype = jsonb_typeof(e.value) AND (e.value #>> '{}') ~ w.pattern
    )
  ) ELSE false END
$$;
--> statement-breakpoint
CREATE TABLE "auth_account_state" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"credential_epoch" bigint DEFAULT 0 NOT NULL,
	"usable_tenant_count" integer DEFAULT 0 NOT NULL,
	"active_operator" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_account_state_usable_nonneg" CHECK ("auth_account_state"."usable_tenant_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "auth_attempt_leases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ip_key" "bytea" NOT NULL,
	"account_key" "bytea" NOT NULL,
	"account_ip_key" "bytea" NOT NULL,
	"window_started_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_login_throttles" (
	"scope" text NOT NULL,
	"key" "bytea" NOT NULL,
	"window_started_at" timestamp with time zone NOT NULL,
	"request_count" integer DEFAULT 0 NOT NULL,
	"confirmed_failures" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_login_throttles_scope_key_pk" PRIMARY KEY("scope","key"),
	CONSTRAINT "auth_login_throttles_scope_valid" CHECK ("auth_login_throttles"."scope" IN ('ip_request', 'ip_failure', 'account', 'account_ip'))
);
--> statement-breakpoint
CREATE TABLE "auth_password_credentials" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"digest" text NOT NULL,
	"pepper_version" text NOT NULL,
	"tenant_scope" uuid,
	"password_changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_security_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text NOT NULL,
	"user_id" uuid,
	"account_key" "bytea",
	"client_bucket" text,
	"session_id" uuid,
	"actor_user_id" uuid,
	"actor_tenant_id" uuid,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "auth_security_events_kind_valid" CHECK ("auth_security_events"."kind" IN ('login_succeeded', 'logout', 'locked', 'unlocked', 'credential_issued', 'credential_set', 'password_changed', 'credential_revoked', 'sessions_revoked', 'pepper_rotated', 'restore_sealed')),
	CONSTRAINT "auth_security_events_detail_valid" CHECK (chk_auth_event_detail("auth_security_events"."kind", "auth_security_events"."detail"))
);
--> statement-breakpoint
CREATE TABLE "auth_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"user_id" uuid NOT NULL,
	"credential_epoch" bigint NOT NULL,
	"remember_me" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"absolute_expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoke_reason" text,
	"client_bucket" text,
	CONSTRAINT "auth_sessions_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "auth_sessions_revoke_reason_valid" CHECK ("auth_sessions"."revoke_reason" IS NULL OR "auth_sessions"."revoke_reason" IN ('logout', 'password_changed', 'credential_reset', 'user_disabled', 'privilege_expanded', 'evicted', 'restore_sealed')),
	CONSTRAINT "auth_sessions_revoke_pair" CHECK (("auth_sessions"."revoked_at" IS NULL) = ("auth_sessions"."revoke_reason" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "auth_account_state" ADD CONSTRAINT "auth_account_state_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_password_credentials" ADD CONSTRAINT "auth_password_credentials_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_security_events" ADD CONSTRAINT "auth_security_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_attempt_leases_ip" ON "auth_attempt_leases" USING btree ("ip_key","window_started_at","expires_at");--> statement-breakpoint
CREATE INDEX "auth_attempt_leases_account" ON "auth_attempt_leases" USING btree ("account_key","window_started_at","expires_at");--> statement-breakpoint
CREATE INDEX "auth_attempt_leases_account_ip" ON "auth_attempt_leases" USING btree ("account_ip_key","window_started_at","expires_at");--> statement-breakpoint
CREATE INDEX "auth_attempt_leases_expires" ON "auth_attempt_leases" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "auth_login_throttles_window" ON "auth_login_throttles" USING btree ("window_started_at") WHERE "auth_login_throttles"."locked_until" IS NULL;--> statement-breakpoint
CREATE INDEX "auth_login_throttles_locked" ON "auth_login_throttles" USING btree ("locked_until") WHERE "auth_login_throttles"."locked_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "auth_security_events_occurred" ON "auth_security_events" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "auth_security_events_user" ON "auth_security_events" USING btree ("user_id","occurred_at");--> statement-breakpoint
CREATE INDEX "auth_sessions_live_user" ON "auth_sessions" USING btree ("user_id") WHERE "auth_sessions"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "auth_sessions_absolute_expires" ON "auth_sessions" USING btree ("absolute_expires_at");--> statement-breakpoint
CREATE INDEX "auth_sessions_revoked_at" ON "auth_sessions" USING btree ("revoked_at") WHERE "auth_sessions"."revoked_at" IS NOT NULL;
--> statement-breakpoint
-- 安全事件只追加：任何角色（含属主）UPDATE 都拒绝；保留期清理（S1a-3）只用 DELETE，不受影响。
CREATE TRIGGER auth_security_events_append_only
  BEFORE UPDATE ON auth_security_events
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_audit_mutation();
