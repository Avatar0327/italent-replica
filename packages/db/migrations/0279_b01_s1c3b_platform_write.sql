-- B-01 §5.5.3。需写 users / 运营关系的命令已按同序以目标强度预锁，重入不降级。
CREATE FUNCTION auth_hold_platform(p_session uuid, p_epoch bigint, p_now timestamptz, p_targets uuid[])
RETURNS TABLE(outcome text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  -- 平台命令代租户写成员时已有租户行、users 和成员锁，仅借用排序预锁，不授予运营准入。
  membership boolean := current_tenant_id() IS NOT NULL AND COALESCE(cardinality(p_targets), 0) > 0;
  actor uuid;
  ids uuid[];
  uid uuid;
BEGIN
  SELECT a.outcome, a.user_id INTO outcome, actor
    FROM auth_admit_platform(p_session, p_epoch, COALESCE(p_now, clock_timestamp())) a;
  IF membership AND actor IS NOT NULL THEN
    SELECT a.outcome INTO outcome FROM auth_admit_tenant(p_session, p_epoch, COALESCE(p_now, clock_timestamp())) a;
  END IF;
  IF outcome = 'ok' THEN
    ids := ARRAY(SELECT DISTINCT id FROM unnest(array_append(p_targets, actor)) id WHERE id IS NOT NULL ORDER BY id);
    PERFORM 1 FROM users WHERE id = ANY(ids) ORDER BY id FOR SHARE;
    IF NOT membership THEN
      PERFORM 1 FROM platform_operators WHERE user_id = actor FOR SHARE;
    END IF;
    FOREACH uid IN ARRAY ids LOOP
      IF uid = ANY(p_targets) THEN
        PERFORM 1 FROM auth_account_state WHERE user_id = uid FOR UPDATE;
      ELSE
        PERFORM 1 FROM auth_account_state WHERE user_id = uid FOR SHARE;
      END IF;
    END LOOP;
    IF membership THEN
      outcome := 'tenant_prelocked'; -- 仅预锁 state，随后在 app_user 下由 auth_hold_tenant 锁会话并复验。
    ELSE
      PERFORM 1 FROM auth_sessions WHERE id = p_session AND user_id = actor FOR SHARE;
      SELECT a.outcome INTO outcome FROM auth_admit_platform(p_session, p_epoch, COALESCE(p_now, clock_timestamp())) a;
    END IF;
  END IF;
  RETURN NEXT;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_hold_platform(uuid, bigint, timestamptz, uuid[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION auth_hold_platform(uuid, bigint, timestamptz, uuid[]) TO app_platform;
