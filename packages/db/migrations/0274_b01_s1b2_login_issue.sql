-- B-01 S1b-2（设计 §5.4、§5.5.3）：登录 T2 的会话签发与摘要升级，只给 app_platform 两个受限入口；
-- 六张 auth_* 表仍无任何直接表权限（S1a-1 的 42501 边界不变）。两个入口都先经 auth_lock_accounts 取账号层锁
-- （users FOR SHARE → 状态行 FOR UPDATE），再复验，之后才写会话 / 摘要；限频桶由调用方随后经 auth_settle_login 落定。
CREATE FUNCTION auth_issue_session(p_user uuid, p_login_name text, p_epoch bigint, p_token_hash bytea,
  p_remember boolean, p_now timestamptz, p_bucket text)
RETURNS timestamptz LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  expires timestamptz := p_now + CASE WHEN p_remember THEN interval '24 hours' ELSE interval '12 hours' END;
  new_id uuid;
BEGIN
  IF octet_length(p_token_hash) <> 32 OR p_now IS NULL OR NOT isfinite(p_now) THEN
    RAISE EXCEPTION 'auth_issue_session: invalid argument' USING ERRCODE = '22023';
  END IF;
  PERFORM auth_lock_accounts(ARRAY[p_user]);
  -- 锁内复验：规范登录名未变、active、凭据仍在、代次仍等于 T1、至少一个可用上下文
  PERFORM 1 FROM users u
    JOIN auth_account_state s ON s.user_id = u.id
    JOIN auth_password_credentials c ON c.user_id = u.id
    CROSS JOIN LATERAL auth_login_eligibility(u.id) e
   WHERE u.id = p_user AND u.email = p_login_name AND u.status = 'active'
     AND s.credential_epoch = p_epoch AND (e.has_usable_tenant OR e.active_operator);
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO auth_sessions(token_hash, user_id, credential_epoch, remember_me, created_at, last_seen_at,
    absolute_expires_at, client_bucket)
  VALUES (p_token_hash, p_user, p_epoch, p_remember, p_now, p_now, expires, p_bucket)
  RETURNING id INTO new_id;
  -- 每人最多 5 个有效会话（D4）：只在签发前仍有效的旧会话（未撤销、未绝对过期、未空闲过期）里
  -- 撤销最早的，保留最新 4 个；新行与已空闲过期的行不参与（§5.4）
  UPDATE auth_sessions SET revoked_at = p_now, revoke_reason = 'evicted'
   WHERE id IN (SELECT id FROM auth_sessions
                 WHERE user_id = p_user AND id <> new_id AND revoked_at IS NULL AND absolute_expires_at > p_now
                   AND last_seen_at > p_now - interval '2 hours'
                 ORDER BY created_at DESC, id DESC OFFSET 4);
  INSERT INTO auth_security_events(kind, occurred_at, user_id, session_id, client_bucket, detail)
  VALUES ('login_succeeded', p_now, p_user, new_id, p_bucket, jsonb_build_object('rememberMe', p_remember));
  RETURN expires;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_upgrade_digest(p_user uuid, p_epoch bigint, p_old_digest text, p_old_pepper text,
  p_new_digest text, p_new_pepper text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_new_digest !~ '^scrypt\$' OR p_old_digest IS NULL OR p_new_pepper IS NULL OR p_old_pepper IS NULL THEN
    RAISE EXCEPTION 'auth_upgrade_digest: invalid argument' USING ERRCODE = '22023';
  END IF;
  PERFORM auth_lock_accounts(ARRAY[p_user]);
  -- 业务代次变化时不写入升级；同代次下对旧摘要 + 旧 pepper 版本做 CAS，未命中只放弃（§5.5.3）
  IF NOT EXISTS (SELECT 1 FROM auth_account_state WHERE user_id = p_user AND credential_epoch = p_epoch) THEN
    RETURN false;
  END IF;
  UPDATE auth_password_credentials SET digest = p_new_digest, pepper_version = p_new_pepper, updated_at = now()
   WHERE user_id = p_user AND digest = p_old_digest AND pepper_version = p_old_pepper;
  RETURN FOUND;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_issue_session(uuid, text, bigint, bytea, boolean, timestamptz, text),
  auth_upgrade_digest(uuid, bigint, text, text, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION auth_issue_session(uuid, text, bigint, bytea, boolean, timestamptz, text),
  auth_upgrade_digest(uuid, bigint, text, text, text, text) TO app_platform;
