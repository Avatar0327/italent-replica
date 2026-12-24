ALTER TABLE "users" DROP CONSTRAINT "users_email_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_unique" ON "users" USING btree ("email") WHERE "users"."email" IS NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION tenant_provision_account(p_email text, p_display_name text, p_actor uuid, p_command_id text)
  RETURNS TABLE (account_id uuid, created boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
  AS $$
DECLARE
  normalized text := lower(btrim(p_email));
  inserted uuid;
BEGIN
  IF current_tenant_id() IS NULL THEN
    RAISE EXCEPTION 'tenant_provision_account 只能在租户上下文中调用' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF normalized IS NULL OR normalized !~ '^[^@[:space:]]+@[^@[:space:]]+$'
    OR btrim(coalesce(p_display_name, '')) = '' THEN
    RAISE EXCEPTION '登录邮箱或姓名不合法' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO users (email, display_name) VALUES (normalized, btrim(p_display_name))
    ON CONFLICT (email) WHERE email IS NOT NULL DO NOTHING
    RETURNING id INTO inserted;
  IF inserted IS NOT NULL THEN
    INSERT INTO platform_audit_events (actor_user_id, action, object_type, object_id, before, after, command_id)
    VALUES (p_actor, 'user.create', 'user', inserted::text, NULL,
      jsonb_build_object('email', normalized, 'displayName', btrim(p_display_name), 'status', 'active',
        'revision', 1, 'source', 'tenant_provision'),
      p_command_id);
  END IF;
  RETURN QUERY SELECT u.id, inserted IS NOT NULL FROM users u WHERE u.email = normalized FOR SHARE;
END $$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION tenant_provision_account(text, text, uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION tenant_provision_account(text, text, uuid, text) TO app_user;
--> statement-breakpoint
-- DEC-1469、1471、1474。重聘传绑定账号，建号传邮箱，其余命令仅保护操作者。
CREATE FUNCTION auth_hold_tenant(p_session uuid, p_epoch bigint, p_now timestamptz,
    p_update uuid DEFAULT NULL, p_email text DEFAULT NULL)
RETURNS TABLE(outcome text, account_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  tenant uuid := current_tenant_id();
  actor uuid;
  target uuid := p_update;
  uid uuid;
  ids uuid[];
  had_member boolean;
BEGIN
  RETURN QUERY SELECT a.outcome, NULL::uuid
    FROM auth_admit_tenant(p_session, p_epoch, COALESCE(p_now, clock_timestamp())) a WHERE a.outcome <> 'ok';
  IF FOUND THEN RETURN; END IF;
  SELECT user_id INTO actor FROM auth_sessions WHERE id = p_session;
  PERFORM 1 FROM tenants WHERE id = tenant FOR SHARE;
  IF p_update IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM permission_user_person_links WHERE tenant_id = tenant AND user_id = p_update
  ) THEN RAISE insufficient_privilege; END IF;
  IF p_email IS NOT NULL THEN
    SELECT id INTO target FROM users WHERE email = lower(btrim(p_email));
  END IF;
  ids := ARRAY(SELECT DISTINCT id FROM unnest(ARRAY[actor,target]) id WHERE id IS NOT NULL ORDER BY id);
  FOREACH uid IN ARRAY ids LOOP
    IF uid = p_update THEN PERFORM 1 FROM users WHERE id = uid FOR NO KEY UPDATE;
    ELSE PERFORM 1 FROM users WHERE id = uid FOR SHARE;
    END IF;
  END LOOP;
  -- 只有开通和恢复成员才会更新成员行。重聘已是有效成员时不会执行恢复。
  PERFORM 1 FROM tenant_memberships WHERE tenant_id = tenant AND user_id = target
    AND (p_email IS NOT NULL OR status = 'revoked') FOR UPDATE;
  had_member := FOUND;
  FOREACH uid IN ARRAY ids LOOP
    IF uid = target THEN PERFORM 1 FROM auth_account_state WHERE user_id = uid FOR UPDATE;
    ELSE PERFORM 1 FROM auth_account_state WHERE user_id = uid FOR SHARE;
    END IF;
  END LOOP;
  PERFORM 1 FROM auth_sessions WHERE id = p_session AND user_id = actor FOR SHARE;
  SELECT a.outcome INTO outcome FROM auth_admit_tenant(p_session, p_epoch, COALESCE(p_now, clock_timestamp())) a;
  IF outcome = 'ok' AND p_email IS NOT NULL THEN
    IF target IS DISTINCT FROM (SELECT id FROM users WHERE email = lower(btrim(p_email)))
      OR (NOT had_member AND EXISTS (
        SELECT 1 FROM tenant_memberships WHERE tenant_id = tenant AND user_id = target
      )) THEN outcome := 'conflict';
    ELSE account_id := target;
    END IF;
  END IF;
  RETURN NEXT;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION auth_hold_tenant(uuid, bigint, timestamptz, uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION auth_hold_tenant(uuid, bigint, timestamptz, uuid, text) TO app_user;

--> statement-breakpoint
-- DEC-1469：无会话的登记也必须在占唯一键前锁 state。已预取的调用只重入，资格计数仍只在 0262 AFTER 里变更。
-- DEC-1475：平台授予也在 ctx.inTenant 内插入成员行，同样触发本预锁。
CREATE FUNCTION tenant_prelock_membership_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.tenant_id = current_tenant_id() THEN
    PERFORM 1 FROM tenants WHERE id = NEW.tenant_id FOR SHARE;
    PERFORM auth_lock_accounts(ARRAY[NEW.user_id]);
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION tenant_prelock_membership_insert() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER tenant_prelock_membership_insert BEFORE INSERT ON tenant_memberships
  FOR EACH ROW EXECUTE FUNCTION tenant_prelock_membership_insert();
