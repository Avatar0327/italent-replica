-- B-01 S1c-1a（设计 §5.4、§5.5）：会话识别、准入、活动刷新与登出，只建受限 SECURITY DEFINER 入口，不建表、不放表权限。
-- 识别：按 token_hash 点查，只回内部引用，不判有效性（有效性由随后的准入在同一快照判定，会话无效优先 401）。
CREATE FUNCTION auth_resolve_session(p_hash bytea)
RETURNS TABLE (user_id uuid, session_id uuid, credential_epoch bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.user_id, s.id, s.credential_epoch FROM auth_sessions s WHERE s.token_hash = p_hash
$$;
--> statement-breakpoint
-- 平台准入 = 会话有效性的唯一定义（未撤销、账号 active、会话代次 = 当前代次 = 识别时代次、未到绝对过期、
-- 距最后活动不足 2 小时），其余入口都复用；有效时另带本会话字段供会话资料同一快照取用，无效时这些列为空。
CREATE FUNCTION auth_admit_platform(p_session uuid, p_epoch bigint, p_now timestamptz)
RETURNS TABLE (outcome text, user_id uuid, expires_at timestamptz, remember_me boolean, password_changed_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT CASE WHEN v.user_id IS NULL THEN 'unauthenticated'
      WHEN EXISTS (SELECT 1 FROM platform_operators o WHERE o.user_id = v.user_id AND o.status = 'active') THEN 'ok'
      ELSE 'forbidden' END,
    v.user_id, v.absolute_expires_at, v.remember_me, c.password_changed_at
    FROM (SELECT 1) one
    LEFT JOIN (SELECT s.user_id, s.absolute_expires_at, s.remember_me FROM auth_sessions s
                 JOIN users u ON u.id = s.user_id AND u.status = 'active'
                 JOIN auth_account_state a ON a.user_id = s.user_id AND a.credential_epoch = s.credential_epoch
                WHERE s.id = p_session AND s.revoked_at IS NULL AND s.credential_epoch = p_epoch
                  AND p_now < s.absolute_expires_at AND p_now - s.last_seen_at < interval '2 hours') v ON true
    LEFT JOIN auth_password_credentials c ON c.user_id = v.user_id
$$;
--> statement-breakpoint
-- 租户准入（S1-02、S1-16）：同一快照校验会话与当前事务租户（current_tenant_id）的 active 成员关系、active 租户；
-- 只回本请求需要的三态结果，通过时才带租户名与时区。非成员与租户不存在同形（不泄露租户是否存在）。
CREATE FUNCTION auth_admit_tenant(p_session uuid, p_epoch bigint, p_now timestamptz)
RETURNS TABLE (outcome text, tenant_name text, timezone text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH r AS (
    SELECT CASE WHEN p.outcome = 'unauthenticated' THEN 'unauthenticated'
      WHEN NOT EXISTS (SELECT 1 FROM tenant_memberships m WHERE m.tenant_id = current_tenant_id()
                          AND m.user_id = p.user_id AND m.status = 'active') THEN 'not_member'
      WHEN NOT EXISTS (SELECT 1 FROM tenants t WHERE t.id = current_tenant_id() AND t.status = 'active')
        THEN 'unavailable'
      ELSE 'ok' END AS outcome
      FROM auth_admit_platform(p_session, p_epoch, p_now) p)
  SELECT r.outcome, t.name, t.timezone
    FROM r LEFT JOIN tenants t ON r.outcome = 'ok' AND t.id = current_tenant_id()
$$;
--> statement-breakpoint
-- 活动刷新（§5.5.1）：只锁这一行会话（不取账号锁、桶锁），锁后按新快照及当前时钟复验再单调推进；锁后无效返回 false。
-- p_now 为 NULL（生产）时复验时刻取锁后的 clock_timestamp()；测试注入固定时钟（同 0271）。
CREATE FUNCTION auth_touch_session(p_session uuid, p_epoch bigint, p_now timestamptz)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT isfinite(p_now) THEN
    RAISE EXCEPTION 'auth_touch_session: invalid argument' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM auth_sessions WHERE id = p_session FOR UPDATE;
  p_now := COALESCE(p_now, clock_timestamp());
  UPDATE auth_sessions SET last_seen_at = GREATEST(last_seen_at, p_now)
   WHERE id = p_session AND (SELECT outcome FROM auth_admit_platform(p_session, p_epoch, p_now)) <> 'unauthenticated';
  RETURN FOUND;
END;
$$;
--> statement-breakpoint
-- 登出（S1-09、S1-12）：取账号层锁（§5.5.3）后复验，仍有效才撤销并记 logout 事件；否则什么也不写，返回不分支。
CREATE FUNCTION auth_logout(p_hash bytea, p_now timestamptz)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE sid uuid; uid uuid; epoch bigint;
BEGIN
  IF NOT isfinite(p_now) THEN
    RAISE EXCEPTION 'auth_logout: invalid argument' USING ERRCODE = '22023';
  END IF;
  SELECT s.id, s.user_id, s.credential_epoch INTO sid, uid, epoch FROM auth_sessions s WHERE s.token_hash = p_hash;
  IF sid IS NULL THEN RETURN; END IF;
  PERFORM auth_lock_accounts(ARRAY[uid]);
  PERFORM 1 FROM auth_sessions WHERE id = sid FOR UPDATE;
  p_now := COALESCE(p_now, clock_timestamp());
  UPDATE auth_sessions SET revoked_at = p_now, revoke_reason = 'logout'
   WHERE id = sid AND (SELECT outcome FROM auth_admit_platform(sid, epoch, p_now)) <> 'unauthenticated';
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO auth_security_events(kind, occurred_at, user_id, session_id, detail)
  VALUES ('logout', p_now, uid, sid, jsonb_build_object('reason', 'self'));
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_resolve_session(bytea), auth_admit_tenant(uuid, bigint, timestamptz),
  auth_admit_platform(uuid, bigint, timestamptz), auth_touch_session(uuid, bigint, timestamptz),
  auth_logout(bytea, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION auth_admit_tenant(uuid, bigint, timestamptz) TO app_user;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION auth_resolve_session(bytea), auth_admit_platform(uuid, bigint, timestamptz),
  auth_touch_session(uuid, bigint, timestamptz), auth_logout(bytea, timestamptz) TO app_platform;
