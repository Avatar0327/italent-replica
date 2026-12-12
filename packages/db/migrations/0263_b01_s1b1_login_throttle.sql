CREATE FUNCTION auth_reserve_login(login_name text, keys bytea[], limits integer[], deadline timestamptz, fixed_at timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  scopes text[] := ARRAY['ip_request', 'ip_failure', 'account', 'account_ip'];
  counters auth_login_throttles[] := '{}';
  bucket auth_login_throttles;
  moment timestamptz;
  started timestamptz;
  ends timestamptz;
  expires timestamptz;
  wait_until timestamptz;
  unlock_at timestamptz;
  attempt_id uuid := gen_random_uuid();
  confirmed integer;
  pending integer;
  earliest timestamptz;
  snapshot jsonb;
BEGIN
  FOR idx IN 1..4 LOOP
    INSERT INTO auth_login_throttles(scope, key, window_started_at)
    VALUES (scopes[idx], keys[idx], COALESCE(fixed_at, clock_timestamp())) ON CONFLICT DO NOTHING;
    SELECT * INTO bucket FROM auth_login_throttles WHERE scope = scopes[idx] AND key = keys[idx] FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('kind', 'busy'); END IF;
    counters := array_append(counters, bucket);
    unlock_at := greatest(unlock_at, bucket.locked_until);
  END LOOP;
  moment := COALESCE(fixed_at, clock_timestamp());
  IF deadline <= moment THEN RETURN jsonb_build_object('kind', 'busy'); END IF;
  IF unlock_at > moment THEN
    RETURN jsonb_build_object('kind', 'locked', 'until', unlock_at,
      'retryAfter', ceil(extract(epoch FROM unlock_at - moment))::int);
  END IF;
  started := date_bin('15 minutes', moment, '1970-01-01 00:00:00+00'::timestamptz);
  ends := started + interval '15 minutes';
  expires := least(deadline, ends);
  FOR idx IN 1..4 LOOP
    bucket := counters[idx];
    confirmed := CASE WHEN bucket.window_started_at <> started THEN 0
      WHEN idx = 1 THEN bucket.request_count ELSE bucket.confirmed_failures END;
    IF confirmed >= limits[idx] THEN
      RETURN jsonb_build_object('kind', 'rate', 'retryAfter', ceil(extract(epoch FROM ends - moment))::int);
    END IF;
  END LOOP;
  FOR idx IN 2..4 LOOP
    bucket := counters[idx];
    confirmed := CASE WHEN bucket.window_started_at = started THEN bucket.confirmed_failures ELSE 0 END;
    SELECT count(*)::int, min(expires_at) INTO pending, earliest FROM auth_attempt_leases
    WHERE window_started_at = started AND expires_at > moment AND
      ((idx = 2 AND ip_key = keys[idx]) OR (idx = 3 AND account_key = keys[idx]) OR
        (idx = 4 AND account_ip_key = keys[idx]));
    IF confirmed + pending >= limits[idx] THEN wait_until := greatest(wait_until, earliest); END IF;
  END LOOP;
  IF wait_until IS NOT NULL THEN
    RETURN jsonb_build_object('kind', 'rate', 'retryAfter', ceil(extract(epoch FROM wait_until - moment))::int);
  END IF;
  FOR idx IN 1..4 LOOP
    UPDATE auth_login_throttles SET window_started_at = started, updated_at = moment,
      request_count = CASE WHEN window_started_at = started THEN request_count ELSE 0 END + (idx = 1)::int,
      confirmed_failures = CASE WHEN window_started_at = started THEN confirmed_failures ELSE 0 END
    WHERE scope = scopes[idx] AND key = keys[idx] AND (idx = 1 OR window_started_at <> started);
  END LOOP;
  INSERT INTO auth_attempt_leases(id, ip_key, account_key, account_ip_key, window_started_at, expires_at)
  VALUES (attempt_id, keys[2], keys[3], keys[4], started, expires);
  SELECT jsonb_build_object('userId', u.id, 'status', u.status, 'credentialEpoch', s.credential_epoch::text,
    'digest', c.digest, 'pepperVersion', c.pepper_version, 'hasUsableTenant', e.has_usable_tenant,
    'activeOperator', e.active_operator) INTO STRICT snapshot
  FROM (SELECT NULLIF(login_name, '') AS email) probe
  LEFT JOIN users u ON u.email = probe.email
  CROSS JOIN LATERAL (SELECT COALESCE(u.id, '00000000-0000-0000-0000-000000000000'::uuid) AS id) lookup
  LEFT JOIN auth_account_state s ON s.user_id = lookup.id
  LEFT JOIN auth_password_credentials c ON c.user_id = lookup.id
  CROSS JOIN LATERAL auth_login_eligibility(lookup.id) e;
  RETURN jsonb_build_object('id', attempt_id, 'window', started, 'expires', expires, 'snapshot', snapshot);
END;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_expire_login_lock(bucket auth_login_throttles, moment timestamptz)
RETURNS void LANGUAGE sql SET search_path = public, pg_temp AS $$
  WITH cleared AS (
    UPDATE auth_login_throttles SET locked_until = NULL, updated_at = moment
    WHERE scope = bucket.scope AND key = bucket.key AND locked_until <= moment RETURNING key, scope
  )
  INSERT INTO auth_security_events(kind, occurred_at, account_key, detail)
  SELECT 'unlocked', moment, key, jsonb_build_object('scope', scope, 'reason', 'expired') FROM cleared;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_settle_login(attempt_id uuid, started timestamptz, expires timestamptz, outcome text,
  ip_failures integer, account_failures integer, pair_failures integer, fixed_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  scopes text[] := ARRAY['ip_failure', 'account', 'account_ip'];
  limits integer[] := ARRAY[ip_failures, account_failures, pair_failures];
  keys bytea[];
  counters auth_login_throttles[] := '{}';
  bucket auth_login_throttles;
  moment timestamptz;
  failures integer;
  lock_until timestamptz;
BEGIN
  IF outcome IS NULL OR outcome NOT IN ('success', 'failure', 'release') THEN RETURN false; END IF;
  SELECT ARRAY[ip_key, account_key, account_ip_key] INTO keys FROM auth_attempt_leases
  WHERE id = attempt_id AND window_started_at = started AND expires_at = expires;
  IF NOT FOUND OR expires <= COALESCE(fixed_at, clock_timestamp()) THEN RETURN false; END IF;
  FOR idx IN 1..3 LOOP
    SELECT * INTO bucket FROM auth_login_throttles WHERE scope = scopes[idx] AND key = keys[idx] FOR UPDATE;
    IF NOT FOUND OR bucket.window_started_at <> started THEN RETURN false; END IF;
    counters := array_append(counters, bucket);
  END LOOP;
  DELETE FROM auth_attempt_leases WHERE id = attempt_id AND window_started_at = started AND expires_at = expires;
  moment := COALESCE(fixed_at, clock_timestamp());
  IF NOT FOUND OR expires <= moment THEN RETURN false; END IF;
  FOR idx IN 1..3 LOOP
    bucket := counters[idx];
    PERFORM auth_expire_login_lock(bucket, moment);
    IF outcome = 'release' OR (outcome = 'success' AND idx = 1) THEN CONTINUE; END IF;
    failures := CASE WHEN outcome = 'success' THEN 0 ELSE bucket.confirmed_failures + 1 END;
    lock_until := NULL;
    IF idx > 1 AND failures >= limits[idx] AND (bucket.locked_until IS NULL OR bucket.locked_until <= moment) THEN
      lock_until := moment + interval '15 minutes';
      INSERT INTO auth_security_events(kind, occurred_at, account_key, client_bucket, detail)
      VALUES ('locked', moment, bucket.key, encode(keys[1], 'hex'),
        jsonb_build_object('scope', bucket.scope, 'lockedUntil', lock_until));
    END IF;
    UPDATE auth_login_throttles SET confirmed_failures = failures, updated_at = moment,
      locked_until = COALESCE(lock_until, CASE WHEN locked_until > moment THEN locked_until END)
    WHERE scope = scopes[idx] AND key = keys[idx];
  END LOOP;
  RETURN true;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_release_login(attempt_id uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  DELETE FROM auth_attempt_leases WHERE id = attempt_id;
$$;
--> statement-breakpoint
CREATE FUNCTION auth_reclaim_login(batch_size integer, fixed_at timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  moment timestamptz := COALESCE(fixed_at, clock_timestamp());
  bucket auth_login_throttles;
BEGIN
  IF batch_size IS NULL OR batch_size <= 0 THEN RETURN; END IF;
  FOR bucket IN SELECT * FROM auth_login_throttles WHERE locked_until <= moment
    ORDER BY scope, key LIMIT batch_size FOR UPDATE SKIP LOCKED LOOP
    PERFORM auth_expire_login_lock(bucket, moment);
  END LOOP;
  DELETE FROM auth_attempt_leases WHERE id IN (SELECT id FROM auth_attempt_leases WHERE expires_at <= moment
    ORDER BY expires_at LIMIT batch_size FOR UPDATE SKIP LOCKED);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_expire_login_lock(auth_login_throttles, timestamptz),
  auth_reserve_login(text, bytea[], integer[], timestamptz, timestamptz),
  auth_settle_login(uuid, timestamptz, timestamptz, text, integer, integer, integer, timestamptz),
  auth_release_login(uuid), auth_reclaim_login(integer, timestamptz) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION auth_reserve_login(text, bytea[], integer[], timestamptz, timestamptz),
  auth_settle_login(uuid, timestamptz, timestamptz, text, integer, integer, integer, timestamptz),
  auth_release_login(uuid), auth_reclaim_login(integer, timestamptz) TO app_platform;
