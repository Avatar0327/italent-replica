ALTER TABLE "users" ADD CONSTRAINT "users_id_not_reserved" CHECK ("users"."id" <> '00000000-0000-0000-0000-000000000000'::uuid);
--> statement-breakpoint
-- B-01 S1a-2 手写部分（设计 §3.8、§5.5.2、§5.5.3）：回填、受限函数与资格 / 停用触发器。
-- 回填与触发器同一迁移启用：先锁住资格来源表（只挡写）直到迁移提交，中间没有空窗。
LOCK TABLE tenants, users, tenant_memberships, platform_operators IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
INSERT INTO auth_account_state (user_id) SELECT id FROM users ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- 成员关系 FORCE RLS：逐 active 租户切换上下文读，结束清空（与 0184 同一做法）。
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT id FROM tenants WHERE status = 'active' ORDER BY id LOOP
    PERFORM set_config('app.tenant_id', t.id::text, true);
    UPDATE auth_account_state s SET usable_tenant_count = s.usable_tenant_count + c.n
      FROM (SELECT m.user_id, count(*)::int AS n FROM tenant_memberships m
             WHERE m.tenant_id = t.id AND m.status = 'active' GROUP BY m.user_id) c
     WHERE s.user_id = c.user_id;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
  UPDATE auth_account_state s SET active_operator = true
   WHERE EXISTS (SELECT 1 FROM platform_operators o WHERE o.user_id = s.user_id AND o.status = 'active');
END $$;
--> statement-breakpoint
-- 一次取齐账号层的锁（§5.5.3）：users 行 FOR SHARE → 状态行 FOR UPDATE，每层按账号主键排序一次取完。
-- 入口在写第一条来源行之前调用，避免两条命令以相反顺序逐个取同一对账号的状态行（P2-2）。
CREATE FUNCTION auth_lock_accounts(p_users uuid[]) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE ids uuid[] := ARRAY(SELECT DISTINCT u FROM unnest(p_users) u WHERE u IS NOT NULL ORDER BY u);
BEGIN
  PERFORM 1 FROM users WHERE id = ANY (ids) ORDER BY id FOR SHARE;
  INSERT INTO auth_account_state (user_id) SELECT unnest(ids) ON CONFLICT DO NOTHING;
  PERFORM 1 FROM auth_account_state WHERE user_id = ANY (ids) ORDER BY user_id FOR UPDATE;
END $$;
--> statement-breakpoint
-- 账号创建时确保状态行存在（状态行从不删除）。
CREATE FUNCTION auth_users_after_insert() RETURNS trigger
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO auth_account_state (user_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER auth_users_state AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION auth_users_after_insert();
--> statement-breakpoint
-- 停用：active → disabled 推进代次并撤销全部未撤销会话。0184 重聘只做 disabled → active，不碰会话。
-- 调用方 UPDATE 已持 users 行锁（NO KEY UPDATE），之后依次状态行、会话行（users → 状态行 → 会话）。
CREATE FUNCTION auth_users_after_disable() RETURNS trigger
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO auth_account_state (user_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
  UPDATE auth_account_state SET credential_epoch = credential_epoch + 1, updated_at = now() WHERE user_id = NEW.id;
  UPDATE auth_sessions SET revoked_at = now(), revoke_reason = 'user_disabled'
   WHERE user_id = NEW.id AND revoked_at IS NULL;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER auth_users_disable AFTER UPDATE OF status ON users FOR EACH ROW
  WHEN (OLD.status = 'active' AND NEW.status = 'disabled') EXECUTE FUNCTION auth_users_after_disable();
--> statement-breakpoint
-- 成员关系增删 / 状态变更：该关系是否“可用” = active 成员 ∩ active 租户，按新旧差值各增减一次。
-- 锁序：租户行 FOR SHARE（与租户状态变更的 NO KEY UPDATE 互斥）→ 账号层。必须是 AFTER 触发器：
-- INSERT ... ON CONFLICT DO NOTHING 没写入时也会触发 BEFORE，计数只能跟真实写入走。
CREATE FUNCTION auth_membership_after_change() RETURNS trigger
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE ot uuid; ou uuid; nt uuid; nu uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN ot := OLD.tenant_id; ou := OLD.user_id; END IF;
  IF TG_OP <> 'DELETE' THEN nt := NEW.tenant_id; nu := NEW.user_id; END IF;
  PERFORM 1 FROM tenants WHERE id IN (ot, nt) ORDER BY id FOR SHARE;
  PERFORM auth_lock_accounts(ARRAY[ou, nu]);
  IF ou IS NOT NULL AND OLD.status = 'active' AND EXISTS (SELECT 1 FROM tenants WHERE id = ot AND status = 'active') THEN
    UPDATE auth_account_state SET usable_tenant_count = usable_tenant_count - 1, updated_at = now() WHERE user_id = ou;
  END IF;
  IF nu IS NOT NULL AND NEW.status = 'active' AND EXISTS (SELECT 1 FROM tenants WHERE id = nt AND status = 'active') THEN
    UPDATE auth_account_state SET usable_tenant_count = usable_tenant_count + 1, updated_at = now() WHERE user_id = nu;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER auth_membership_eligibility AFTER INSERT OR DELETE OR UPDATE OF status, user_id, tenant_id
  ON tenant_memberships FOR EACH ROW EXECUTE FUNCTION auth_membership_after_change();
--> statement-breakpoint
-- 租户状态转换：调用方 UPDATE 已持租户行 NO KEY UPDATE（与成员写入的 FOR SHARE 互斥，与审计等外键的 KEY SHARE 相容，P2-1），
-- 读该租户当前 active 成员（FORCE RLS：切到本租户上下文读，读完还原调用方上下文），一次取齐账号层锁后整批增减。
-- 不设删除触发器：有成员的租户被外键拒绝（23503），无成员时无可扣；成员逐条删除时由成员触发器各扣一次。
CREATE FUNCTION auth_tenant_status_after_change() RETURNS trigger
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  delta integer := (NEW.status = 'active')::int - (OLD.status = 'active')::int;
  caller text := current_setting('app.tenant_id', true);
  members uuid[];
BEGIN
  IF delta = 0 THEN RETURN NULL; END IF;
  PERFORM set_config('app.tenant_id', OLD.id::text, true);
  SELECT array_agg(m.user_id) INTO members FROM tenant_memberships m WHERE m.tenant_id = OLD.id AND m.status = 'active';
  PERFORM set_config('app.tenant_id', COALESCE(caller, ''), true);
  PERFORM auth_lock_accounts(members);
  UPDATE auth_account_state SET usable_tenant_count = usable_tenant_count + delta, updated_at = now()
   WHERE user_id = ANY (members);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER auth_tenant_status_eligibility AFTER UPDATE OF status ON tenants FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION auth_tenant_status_after_change();
--> statement-breakpoint
-- 运营登记 / 启停 / 删除：账号层锁后按源表重算该账号的运营标记（幂等，天然对称）。
CREATE FUNCTION auth_operator_after_change() RETURNS trigger
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE target uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.user_id ELSE NEW.user_id END;
BEGIN
  PERFORM auth_lock_accounts(ARRAY[target]);
  UPDATE auth_account_state SET updated_at = now(), active_operator = EXISTS (
    SELECT 1 FROM platform_operators o WHERE o.user_id = target AND o.status = 'active') WHERE user_id = target;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER auth_operator_eligibility AFTER INSERT OR DELETE OR UPDATE OF status ON platform_operators
  FOR EACH ROW EXECUTE FUNCTION auth_operator_after_change();
--> statement-breakpoint
-- 资格探针（§5.5.2）：按主键点查状态行，固定一行布尔；未知账号（含 NULL）走保留的全 0 标识，缺行补 false。
CREATE FUNCTION auth_login_eligibility(p_user uuid)
  RETURNS TABLE (has_usable_tenant boolean, active_operator boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT COALESCE(s.usable_tenant_count > 0, false), COALESCE(s.active_operator, false)
    FROM (SELECT COALESCE(p_user, '00000000-0000-0000-0000-000000000000'::uuid) AS id) k
    LEFT JOIN auth_account_state s ON s.user_id = k.id
$$;
--> statement-breakpoint
-- 本人上下文清单：只供已准入会话展示。逐 active 租户切换 RLS 上下文判成员（同 0184），结束还原。
CREATE FUNCTION auth_user_contexts(p_user uuid)
  RETURNS TABLE (kind text, tenant_id uuid, tenant_code text, tenant_name text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  caller text := current_setting('app.tenant_id', true);
  t record;
BEGIN
  FOR t IN SELECT x.id, x.code, x.name FROM tenants x WHERE x.status = 'active' ORDER BY x.id LOOP
    PERFORM set_config('app.tenant_id', t.id::text, true);
    IF EXISTS (SELECT 1 FROM tenant_memberships m
                WHERE m.tenant_id = t.id AND m.user_id = p_user AND m.status = 'active') THEN
      kind := 'tenant'; tenant_id := t.id; tenant_code := t.code; tenant_name := t.name;
      RETURN NEXT;
    END IF;
  END LOOP;
  PERFORM set_config('app.tenant_id', COALESCE(caller, ''), true);
  IF EXISTS (SELECT 1 FROM platform_operators o WHERE o.user_id = p_user AND o.status = 'active') THEN
    kind := 'operator'; tenant_id := NULL; tenant_code := NULL; tenant_name := NULL;
    RETURN NEXT;
  END IF;
END $$;
--> statement-breakpoint
-- 最小授权：全部对 PUBLIC 收回；app_platform 只能执行锁账号、探针、本人上下文三个入口；app_user 一个都没有。
REVOKE ALL ON FUNCTION auth_lock_accounts(uuid[]), auth_users_after_insert(), auth_users_after_disable(),
  auth_membership_after_change(), auth_tenant_status_after_change(), auth_operator_after_change(),
  auth_login_eligibility(uuid), auth_user_contexts(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION auth_lock_accounts(uuid[]), auth_login_eligibility(uuid), auth_user_contexts(uuid)
  TO app_platform;
--> statement-breakpoint
-- 租户侧写入口的前置取锁（§5.5.3 租户行 → users）：app_user 对 tenants / users 没有直接锁权限，经此函数在写成员关系
-- 之前先取本租户行 FOR SHARE；p_user 是本租户成员或已绑定人员的账号时再取 users 行锁（p_exclusive：重聘落地会改账号，
-- 取 NO KEY UPDATE；成员撤销只取 FOR SHARE）。提前到这里，才与各入口同走“租户 → users → 成员行”，不在成员行上反序互等。
-- 只锁调用方自己的租户和其成员账号，不接受别的租户。
CREATE FUNCTION tenant_lock_account(p_user uuid, p_exclusive boolean DEFAULT false) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE caller uuid := current_tenant_id();
BEGIN
  IF caller IS NULL THEN
    RAISE EXCEPTION 'tenant_lock_account 只能在租户上下文中调用' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM 1 FROM tenants WHERE id = caller FOR SHARE;
  IF p_user IS NULL OR NOT (
    EXISTS (SELECT 1 FROM tenant_memberships m WHERE m.tenant_id = caller AND m.user_id = p_user)
    OR EXISTS (SELECT 1 FROM permission_user_person_links l WHERE l.tenant_id = caller AND l.user_id = p_user)
  ) THEN RETURN; END IF;
  IF p_exclusive THEN PERFORM 1 FROM users WHERE id = p_user FOR NO KEY UPDATE;
  ELSE PERFORM 1 FROM users WHERE id = p_user FOR SHARE;
  END IF;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION tenant_lock_account(uuid, boolean) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION tenant_lock_account(uuid, boolean) TO app_user;
