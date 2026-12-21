-- B-01 S1a-3 §3.9 auth-maintenance：按固定步骤每次只处理一批到期行，返回本批处理的行数。
-- 步骤与谓词写死在函数里，不接受表名、列名或条件片段，也不拼动态 SQL（DEC-1434③）；只授 app_platform。
CREATE FUNCTION auth_purge_expired(p_step text, p_batch integer, p_now timestamptz)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  locks integer := 0;
  leases integer;
  done integer;
  bucket auth_login_throttles;
BEGIN
  IF p_step IS NULL OR p_step NOT IN ('reclaim', 'sessions', 'throttles', 'events') OR p_now IS NULL THEN
    RAISE EXCEPTION 'auth_purge_expired: unknown step or missing time' USING ERRCODE = '22023';
  END IF;
  IF p_batch IS NULL OR p_batch <= 0 THEN RETURN 0; END IF;
  IF p_step = 'reclaim' THEN
    -- 与 0271 auth_reclaim_login 相同的两条语句（同样的条件、次序与 SKIP LOCKED）；它不返回行数，
    -- 这里在同一批里取实际回收数，调用方据此判断是否续批，不再用预选计数（审查 P2-2）。
    -- 逐行解锁仍交给 0271 的 auth_expire_login_lock（清 locked_until 并记 unlocked 事件）；
    -- 循环里的行已由本事务锁住且满足 locked_until <= p_now，每次迭代就是一次实际解锁。
    FOR bucket IN SELECT * FROM auth_login_throttles WHERE locked_until <= p_now
      ORDER BY scope, key LIMIT p_batch FOR UPDATE SKIP LOCKED LOOP
      PERFORM auth_expire_login_lock(bucket, p_now);
      locks := locks + 1;
    END LOOP;
    DELETE FROM auth_attempt_leases WHERE id IN (SELECT id FROM auth_attempt_leases WHERE expires_at <= p_now
      ORDER BY expires_at LIMIT p_batch FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS leases = ROW_COUNT;
    RETURN locks + leases;
  ELSIF p_step = 'sessions' THEN
    -- 审查 P2-3：未撤销的看绝对过期或空闲满 2 小时（与 0274 签发淘汰的 `last_seen_at > p_now - 2 hours` 互补，
    -- 设计 §5.4）；已撤销的只看 7 天保留期，绝对期限已过也不提前删。
    DELETE FROM auth_sessions WHERE id IN (SELECT id FROM auth_sessions
      WHERE (revoked_at IS NULL AND (absolute_expires_at <= p_now OR last_seen_at <= p_now - interval '2 hours'))
         OR (revoked_at IS NOT NULL AND revoked_at <= p_now - interval '7 days')
      LIMIT p_batch FOR UPDATE SKIP LOCKED);
  ELSIF p_step = 'throttles' THEN
    -- 固定 15 分钟窗口与 0271 auth_reserve_login 的 interval '15 minutes' 同一字面值（设计 §5.3）；
    -- 写成 window_started_at <= p_now - 15 分钟（即窗口结束 <= p_now），可走 locked_until IS NULL 的部分索引；
    -- 仍锁定的行不删。
    DELETE FROM auth_login_throttles WHERE (scope, key) IN (SELECT scope, key FROM auth_login_throttles
      WHERE locked_until IS NULL AND window_started_at <= p_now - interval '15 minutes'
      LIMIT p_batch FOR UPDATE SKIP LOCKED);
  ELSE
    -- 安全事件只追加、保留 180 天（§3.5）；0261 的追加触发器只拦 UPDATE，保留期清理走 DELETE。
    DELETE FROM auth_security_events WHERE id IN (SELECT id FROM auth_security_events
      WHERE occurred_at < p_now - interval '180 days' LIMIT p_batch FOR UPDATE SKIP LOCKED);
  END IF;
  GET DIAGNOSTICS done = ROW_COUNT;
  RETURN done;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_purge_expired(text, integer, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION auth_purge_expired(text, integer, timestamptz) TO app_platform;
