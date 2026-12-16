-- DEC-1224：拒绝入口由本租户的私有堆与等值索引取块，写侧仍用 0263 的连续页与两槽发布。
-- 只投影已经过写入回读验证的块。投影、引用增删与源业务共用事务和发布门。
-- 在迁移事务内直接创建私有函数，避免批量改写 pg_proc 后首个冷读会话独自清理旧索引项。
DO $$
DECLARE
  standard boolean := NOT EXISTS (SELECT FROM pg_catalog.pg_default_acl
    WHERE defaclrole = current_user::regrole AND defaclobjtype = 'f'
      AND defaclnamespace IN (0, 'f648_relation'::regnamespace));
BEGIN
  PERFORM set_config('f648.standard_function_acl', standard::text, true);
  IF standard THEN ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC; END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.tenant_read_name(p_tenant uuid) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT 'p_' || replace(p_tenant::text, '-', '')
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.tenant_read_table(p_tenant uuid) RETURNS regclass
LANGUAGE sql STABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT to_regclass(format('f648_relation.%I', f648_relation.tenant_read_name(p_tenant)))
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.ensure_tenant_read_table(p_tenant uuid) RETURNS void
LANGUAGE plpgsql STRICT SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  table_name text := f648_relation.tenant_read_name(p_tenant);
  target regclass := f648_relation.tenant_read_table(p_tenant);
BEGIN
  IF p_tenant IS DISTINCT FROM public.current_tenant_id() THEN
    RAISE EXCEPTION '负责人关系读页租户不匹配' USING ERRCODE = '42501';
  END IF;
  IF target IS NOT NULL THEN
    RETURN;
  END IF;
  EXECUTE format('CREATE TABLE f648_relation.%I (
    tenant_id uuid NOT NULL CHECK (tenant_id = %L::uuid),
    object_id oid NOT NULL,
    page integer NOT NULL,
    payload jsonb NOT NULL,
    PRIMARY KEY (object_id, page)
  )', table_name, p_tenant);
  EXECUTE format('ALTER TABLE f648_relation.%I ENABLE ROW LEVEL SECURITY', table_name);
  EXECUTE format('ALTER TABLE f648_relation.%I FORCE ROW LEVEL SECURITY', table_name);
  EXECUTE format('CREATE POLICY tenant_isolation ON f648_relation.%I
    USING (tenant_id = public.current_tenant_id()) WITH CHECK (tenant_id = public.current_tenant_id())', table_name);
  EXECUTE format('REVOKE ALL ON TABLE f648_relation.%I FROM PUBLIC, app_user, app_platform', table_name);
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.drop_tenant_read_table() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  EXECUTE format('DROP TABLE IF EXISTS f648_relation.%I', f648_relation.tenant_read_name(OLD.id));
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER f648_drop_read_table AFTER DELETE ON public.tenants
  FOR EACH ROW EXECUTE FUNCTION f648_relation.drop_tenant_read_table();
--> statement-breakpoint
CREATE FUNCTION f648_relation.project_generation(p_tenant uuid, p_object oid) RETURNS void
LANGUAGE plpgsql STRICT SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM f648_relation.ensure_tenant_read_table(p_tenant);
  EXECUTE format('INSERT INTO %s SELECT tenant_id, object_id, page, f648_relation.get_block(object_id, page)
    FROM f648_relation.blocks WHERE tenant_id = $1 AND object_id = $2 ORDER BY page',
    f648_relation.tenant_read_table(p_tenant)) USING p_tenant, p_object;
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.sync_read_generation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target regclass;
BEGIN
  IF TG_OP = 'DELETE' THEN
    target := f648_relation.tenant_read_table(OLD.tenant_id);
    IF target IS NOT NULL THEN
      EXECUTE format('DELETE FROM %s WHERE object_id = $1', target) USING OLD.object_id;
    END IF;
  ELSE
    PERFORM f648_relation.project_generation(NEW.tenant_id, NEW.object_id);
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- 封根时批量写入，应用只见已提交的块。只要 LO 仍承载活页就保留其投影，最后一页退役时一并清理。
CREATE TRIGGER project_read_generation AFTER UPDATE OF slot_mask ON f648_relation.objects
  FOR EACH ROW WHEN (OLD.slot_mask = 0 AND NEW.slot_mask > 0) EXECUTE FUNCTION f648_relation.sync_read_generation();
--> statement-breakpoint
CREATE TRIGGER remove_read_generation AFTER DELETE ON f648_relation.objects
  FOR EACH ROW EXECUTE FUNCTION f648_relation.sync_read_generation();
--> statement-breakpoint
CREATE FUNCTION f648_relation.read_tenant_page(p_table regclass, p_object oid, p_page integer) RETURNS jsonb
LANGUAGE plpgsql STRICT SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  data jsonb;
BEGIN
  EXECUTE format('SELECT payload FROM %s WHERE object_id = $1 AND page = $2', p_table)
    INTO data USING p_object, p_page;
  IF data IS NULL THEN
    RAISE EXCEPTION '负责人关系块缺失' USING ERRCODE = '42704';
  END IF;
  RETURN data;
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.read_tenant_head(
  p_table regclass, p_object oid, p_xid xid8, p_tenant uuid, p_state text
) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  page jsonb := f648_relation.read_tenant_page(p_table, p_object, 0);
BEGIN
  IF NOT f648_relation.sealed(page, p_tenant, p_xid) THEN
    RAISE EXCEPTION '负责人关系头验封失败' USING ERRCODE = 'XX001';
  END IF;
  RETURN page;
EXCEPTION WHEN undefined_object THEN
  IF p_state IS NULL THEN
    RETURN NULL;
  END IF;
  RAISE;
END
$$;
--> statement-breakpoint
-- 新读法用独立函数名，避免覆盖旧实现给冷读留下同名目录版本。
CREATE FUNCTION f648_relation.read_counts(p_tenant uuid, p_employee uuid, p_day date, p_trace boolean)
RETURNS jsonb LANGUAGE plpgsql STRICT SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  slots record;
  read_table regclass;
  active integer;
  spare integer;
  header jsonb;
  path jsonb;
  address jsonb;
  empty_address jsonb;
  trace jsonb;
  directory_key text := replace(p_employee::text, '-', '');
  date_key text := f648_relation.day_key(p_day)::bit(32)::text;
  organizations bigint := 0;
  reports bigint := 0;
  i integer;
BEGIN
  PERFORM f648_relation.require_read_committed();
  IF NOT isfinite(p_day) THEN
    RAISE EXCEPTION '负责人关系业务日须为有限日期' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(f648_relation.gate_key(p_tenant));
  IF NOT EXISTS (SELECT FROM public.tenants WHERE id = p_tenant AND status = 'active') THEN
    RETURN NULL;
  END IF;
  SELECT * INTO slots FROM f648_relation.read_slots(p_tenant, p_trace);
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  read_table := f648_relation.tenant_read_table(p_tenant);
  IF read_table IS NULL THEN
    RAISE EXCEPTION '负责人关系读页分区缺失' USING ERRCODE = 'XX001';
  END IF;
  active := slots.selected;
  IF slots.states[active] = 'aborted' THEN
    active := 3 - active;
  END IF;
  IF slots.states[active] IS NOT NULL AND slots.states[active] <> 'committed' THEN
    RAISE EXCEPTION '负责人关系没有已确认发布' USING ERRCODE = 'XX001';
  END IF;
  header := f648_relation.read_tenant_head(read_table, slots.ids[active], slots.xids[active], p_tenant, slots.states[active]);
  IF header IS NULL THEN
    RETURN NULL;
  END IF;

  spare := 3 - active;
  IF slots.states[spare] IN ('aborted', 'in progress') OR slots.states[spare] IS NULL THEN
    spare := active;
  END IF;
  PERFORM f648_relation.read_tenant_head(read_table, slots.ids[spare], slots.xids[spare], p_tenant, slots.states[spare]);
  empty_address := jsonb_build_array(slots.ids[active]::bigint, 1);
  IF p_trace THEN
    trace := slots.trace
      || f648_relation.point('head', jsonb_build_array(slots.ids[active]::bigint, 0))
      || f648_relation.point('head', jsonb_build_array(slots.ids[spare]::bigint, 0));
  END IF;

  path := header;
  FOR i IN 1..32 LOOP
    address := COALESCE(path->'children'->substr(directory_key, i, 1), empty_address);
    path := f648_relation.read_tenant_page(read_table, (address->>0)::oid, (address->>1)::integer);
    IF path->>'kind' NOT IN ('directory', 'empty') THEN
      RAISE EXCEPTION '负责人目录块类型不符' USING ERRCODE = 'XX001';
    END IF;
    IF p_trace THEN
      trace := trace || f648_relation.point('directory', address);
    END IF;
  END LOOP;
  -- 日期树第 0 层与负责人末层合块，随后恰好再读 32 个日期节点。
  organizations := COALESCE((path->>'organizations')::bigint, 0);
  reports := COALESCE((path->>'reports')::bigint, 0);
  path := COALESCE(path->'calendar', '{}');
  FOR i IN 1..32 LOOP
    address := COALESCE(path->'children'->substr(date_key, i, 1), empty_address);
    path := f648_relation.read_tenant_page(read_table, (address->>0)::oid, (address->>1)::integer);
    IF path->>'kind' NOT IN ('date', 'empty') THEN
      RAISE EXCEPTION '负责人日期块类型不符' USING ERRCODE = 'XX001';
    END IF;
    organizations := organizations + COALESCE((path->>'organizations')::bigint, 0);
    reports := reports + COALESCE((path->>'reports')::bigint, 0);
    IF p_trace THEN
      trace := trace || f648_relation.point('date', address);
    END IF;
  END LOOP;
  RETURN jsonb_build_object('organizations', organizations, 'reports', reports, 'trace', trace);
END
$$;
--> statement-breakpoint
-- DEC-402：按租户加载 0263 仍可达的块。旧关系、租户锁序和恢复入口不变。
DO $$
DECLARE
  tenant uuid;
BEGIN
  FOR tenant IN SELECT id FROM public.tenants WHERE status <> 'restoring' ORDER BY id FOR KEY SHARE LOOP
    PERFORM set_config('app.tenant_id', tenant::text, true);
    PERFORM pg_advisory_xact_lock(f648_relation.gate_key(tenant));
    PERFORM f648_relation.ensure_tenant_read_table(tenant);
    EXECUTE format('INSERT INTO %s SELECT tenant_id, object_id, page,
      f648_relation.get_block(object_id, page) FROM f648_relation.blocks WHERE tenant_id = $1',
      f648_relation.tenant_read_table(tenant)) USING tenant;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.f648_relation_counts(p_tenant uuid, p_employee uuid, p_day date) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_tenant IS NULL OR p_tenant IS DISTINCT FROM public.current_tenant_id() THEN
    RAISE EXCEPTION '负责人关系租户不匹配' USING ERRCODE = '42501';
  END IF;
  RETURN f648_relation.read_counts(p_tenant, p_employee, p_day, false) - 'trace';
END
$$;
--> statement-breakpoint
DROP FUNCTION f648_relation.read_lo_counts(uuid,uuid,date,boolean);
--> statement-breakpoint
DO $$
BEGIN
  IF current_setting('f648.standard_function_acl')::boolean THEN
    ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
  ELSE
    -- 自定义默认权限保持原值，仍逐迁移收回私有函数的应用访问权。
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA f648_relation FROM PUBLIC, app_user, app_platform;
  END IF;
END $$;
