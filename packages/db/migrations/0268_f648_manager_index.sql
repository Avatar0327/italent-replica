CREATE TABLE "org_charge_spans" (
	"tenant_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"person_in_charge_id" uuid NOT NULL,
	"start_date" date NOT NULL,
	"until_date" date NOT NULL,
	CONSTRAINT "org_charge_spans_tenant_id_version_id_pk" PRIMARY KEY("tenant_id","version_id"),
	CONSTRAINT "org_charge_spans_dates" CHECK ("org_charge_spans"."until_date" > "org_charge_spans"."start_date")
);
--> statement-breakpoint
CREATE TABLE "employment_manager_spans" (
	"tenant_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"direct_manager_id" uuid NOT NULL,
	"start_date" date NOT NULL,
	"until_date" date NOT NULL,
	CONSTRAINT "employment_manager_spans_tenant_id_record_id_pk" PRIMARY KEY("tenant_id","record_id"),
	CONSTRAINT "employment_manager_spans_dates" CHECK ("employment_manager_spans"."until_date" > "employment_manager_spans"."start_date")
);
--> statement-breakpoint
ALTER TABLE "org_charge_spans" ADD CONSTRAINT "org_charge_spans_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_charge_spans" ADD CONSTRAINT "org_charge_spans_version_fk" FOREIGN KEY ("tenant_id","org_id","version_id") REFERENCES "public"."org_versions"("tenant_id","org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employment_manager_spans" ADD CONSTRAINT "employment_manager_spans_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employment_manager_spans" ADD CONSTRAINT "employment_manager_spans_timeline_fk" FOREIGN KEY ("tenant_id","record_id") REFERENCES "public"."employment_timeline"("tenant_id","record_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "org_charge_spans_person" ON "org_charge_spans" USING btree ("tenant_id","person_in_charge_id","until_date");--> statement-breakpoint
CREATE INDEX "employment_manager_spans_manager" ON "employment_manager_spans" USING btree ("tenant_id","direct_manager_id","until_date");--> statement-breakpoint
-- F-648 第 8 轮（DEC-1143②）手写部分：两张负责人关系生效区间派生表的租户隔离、授权、触发器维护与存量回填。
-- 负责人身份判定按 until_date > asOf 从这里取候选，历史上已改挂 / 已结束的关系不进候选；真值仍回原表核对。
-- 维护不另取锁：组织写入先取租户组织设置排他锁、任职写入先锁员工闭包（DEC-196 全局锁序），同一组织 / 任职的写入已串行，
-- 触发器里的每条语句在读已提交下都能看到前一写入；另取锁会另造锁环。
SELECT enable_tenant_isolation('org_charge_spans');
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "org_charge_spans" TO app_user;
--> statement-breakpoint
SELECT enable_tenant_isolation('employment_manager_spans');
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON "employment_manager_spans" TO app_user;
--> statement-breakpoint
-- 候选按（租户，负责人，截止日 > asOf）走索引范围扫描。某人历史关系占表的大头时，单列统计把“该人 + 截止日 > asOf”
-- 估成“该人占比 × 未截止占比”，规划器会改走整表扫描，读取量又随历史增长；多列 MCV 统计按组合频率估算，候选很少时仍走索引。
CREATE STATISTICS "org_charge_spans_person_until" (mcv) ON tenant_id, person_in_charge_id, until_date FROM "org_charge_spans";
--> statement-breakpoint
CREATE STATISTICS "employment_manager_spans_manager_until" (mcv)
  ON tenant_id, direct_manager_id, until_date FROM "employment_manager_spans";
--> statement-breakpoint
-- 按组织算应有的区间：取该组织全部启用版本，下一个启用版本的生效日即本版本的截止日；同日被覆盖的空区间与无负责人的版本不建行。
CREATE FUNCTION org_charge_spans_wanted(p_tenant uuid, p_org uuid)
  RETURNS TABLE (version_id uuid, person_in_charge_id uuid, start_date date, until_date date)
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, public
  AS $$
  SELECT s.id, s.person_in_charge_id, s.start_date, s.until_date
  FROM (
    SELECT v.id, v.person_in_charge_id, v.start_date,
      COALESCE(lead(v.start_date) OVER (ORDER BY v.start_date, v.version_no), 'infinity'::date) AS until_date
    FROM org_versions v
    WHERE v.tenant_id = p_tenant AND v.org_id = p_org AND v.enabled
  ) s
  WHERE s.person_in_charge_id IS NOT NULL AND s.until_date > s.start_date;
$$;
--> statement-breakpoint
-- 按差异增删：只删掉与应有值不同的行、只补缺的行，没变的行不动（不留无谓的死元组，写放大只随实际变化的版本数）。
CREATE FUNCTION org_charge_spans_refresh(p_tenant uuid, p_org uuid) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
  AS $$
BEGIN
  DELETE FROM org_charge_spans c
  WHERE c.tenant_id = p_tenant AND c.org_id = p_org AND NOT EXISTS (
    SELECT 1 FROM org_charge_spans_wanted(p_tenant, p_org) w
    WHERE w.version_id = c.version_id AND w.person_in_charge_id = c.person_in_charge_id
      AND w.start_date = c.start_date AND w.until_date = c.until_date);
  INSERT INTO org_charge_spans(tenant_id, version_id, org_id, person_in_charge_id, start_date, until_date)
  SELECT p_tenant, w.version_id, p_org, w.person_in_charge_id, w.start_date, w.until_date
  FROM org_charge_spans_wanted(p_tenant, p_org) w
  ON CONFLICT (tenant_id, version_id) DO NOTHING;
END $$;
--> statement-breakpoint
CREATE FUNCTION org_charge_spans_sync() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
  AS $$
BEGIN
  PERFORM org_charge_spans_refresh(NEW.tenant_id, NEW.org_id);
  RETURN NULL;
END $$;
--> statement-breakpoint
-- org_versions 只追加；唯一允许的 UPDATE 是更正生效日（迁移 0044 的更正闸门），两者都要重算。
CREATE TRIGGER "org_charge_spans_sync" AFTER INSERT OR UPDATE OF start_date ON "org_versions"
  FOR EACH ROW EXECUTE FUNCTION org_charge_spans_sync();
--> statement-breakpoint
-- 按任职记录算应有的区间：当前生效的直线经理取最新一版记录快照（限本人），没有快照取任职记录本身；区间取时间轴，空区间不建行。
CREATE FUNCTION employment_manager_spans_wanted(p_tenant uuid, p_record uuid)
  RETURNS TABLE (direct_manager_id uuid, start_date date, until_date date)
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, public
  AS $$
  SELECT m.manager_id, lower(t.valid_during), COALESCE(upper(t.valid_during), 'infinity'::date)
  FROM employment_timeline t
  JOIN employment_records r ON r.tenant_id = t.tenant_id AND r.id = t.record_id
  LEFT JOIN LATERAL (
    SELECT p.id, p.direct_manager_id FROM employment_payload_versions p
    WHERE p.tenant_id = r.tenant_id AND p.business_id = r.id AND p.employee_id = r.employee_id AND p.is_record_snapshot
    ORDER BY p.version_no DESC LIMIT 1
  ) p ON true
  CROSS JOIN LATERAL (
    SELECT CASE WHEN p.id IS NULL THEN r.direct_manager_id ELSE p.direct_manager_id END AS manager_id
  ) m
  WHERE t.tenant_id = p_tenant AND t.record_id = p_record AND NOT isempty(t.valid_during) AND m.manager_id IS NOT NULL;
$$;
--> statement-breakpoint
-- 同上按差异增删：快照只改了别的字段、直线经理与区间不变时不动派生行。
CREATE FUNCTION employment_manager_spans_refresh(p_tenant uuid, p_record uuid) RETURNS void
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
  AS $$
BEGIN
  DELETE FROM employment_manager_spans c
  WHERE c.tenant_id = p_tenant AND c.record_id = p_record AND NOT EXISTS (
    SELECT 1 FROM employment_manager_spans_wanted(p_tenant, p_record) w
    WHERE w.direct_manager_id = c.direct_manager_id AND w.start_date = c.start_date AND w.until_date = c.until_date);
  INSERT INTO employment_manager_spans(tenant_id, record_id, direct_manager_id, start_date, until_date)
  SELECT p_tenant, p_record, w.direct_manager_id, w.start_date, w.until_date
  FROM employment_manager_spans_wanted(p_tenant, p_record) w
  ON CONFLICT (tenant_id, record_id) DO NOTHING;
END $$;
--> statement-breakpoint
CREATE FUNCTION employment_manager_spans_sync_timeline() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
  AS $$
BEGIN
  PERFORM employment_manager_spans_refresh(NEW.tenant_id, NEW.record_id);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE FUNCTION employment_manager_spans_sync_snapshot() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
  AS $$
BEGIN
  PERFORM employment_manager_spans_refresh(NEW.tenant_id, NEW.business_id);
  RETURN NULL;
END $$;
--> statement-breakpoint
-- 时间轴：新建与改有效区间（唯一允许改的列）都重算；删除由外键级联删掉派生行。
CREATE TRIGGER "employment_manager_spans_sync" AFTER INSERT OR UPDATE OF valid_during ON "employment_timeline"
  FOR EACH ROW EXECUTE FUNCTION employment_manager_spans_sync_timeline();
--> statement-breakpoint
-- 快照只追加：新增一版记录快照可能改变该任职当前生效的直线经理。任职记录先于时间轴写入，由时间轴触发器兜住。
CREATE TRIGGER "employment_manager_spans_sync" AFTER INSERT ON "employment_payload_versions"
  FOR EACH ROW WHEN (NEW.is_record_snapshot) EXECUTE FUNCTION employment_manager_spans_sync_snapshot();
--> statement-breakpoint
-- 存量租户回填：按租户切换隔离上下文（表已 FORCE RLS），整租户一次性计算（口径同上面两个重算函数）。新库没有租户，空操作。
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', t.id::text, true);
    INSERT INTO org_charge_spans(tenant_id, version_id, org_id, person_in_charge_id, start_date, until_date)
    SELECT s.tenant_id, s.id, s.org_id, s.person_in_charge_id, s.start_date, s.until_date
    FROM (
      SELECT v.tenant_id, v.id, v.org_id, v.person_in_charge_id, v.start_date,
        COALESCE(lead(v.start_date) OVER (PARTITION BY v.org_id ORDER BY v.start_date, v.version_no),
          'infinity'::date) AS until_date
      FROM org_versions v
      WHERE v.tenant_id = t.id AND v.enabled
    ) s
    WHERE s.person_in_charge_id IS NOT NULL AND s.until_date > s.start_date;
    INSERT INTO employment_manager_spans(tenant_id, record_id, direct_manager_id, start_date, until_date)
    SELECT tl.tenant_id, tl.record_id, m.manager_id, lower(tl.valid_during),
      COALESCE(upper(tl.valid_during), 'infinity'::date)
    FROM employment_timeline tl
    JOIN employment_records r ON r.tenant_id = tl.tenant_id AND r.id = tl.record_id
    LEFT JOIN LATERAL (
      SELECT p.id, p.direct_manager_id FROM employment_payload_versions p
      WHERE p.tenant_id = r.tenant_id AND p.business_id = r.id AND p.employee_id = r.employee_id
        AND p.is_record_snapshot
      ORDER BY p.version_no DESC LIMIT 1
    ) p ON true
    CROSS JOIN LATERAL (
      SELECT CASE WHEN p.id IS NULL THEN r.direct_manager_id ELSE p.direct_manager_id END AS manager_id
    ) m
    WHERE tl.tenant_id = t.id AND NOT isempty(tl.valid_during) AND m.manager_id IS NOT NULL;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;
--> statement-breakpoint
ANALYZE "org_charge_spans", "employment_manager_spans";

--> statement-breakpoint
-- DEC-1219：负责人任意业务日点查的私有存储。全量构建只用于初始化、迁移及逻辑恢复。
CREATE SCHEMA f648_relation;
--> statement-breakpoint
REVOKE ALL ON SCHEMA f648_relation FROM PUBLIC, app_user, app_platform;
--> statement-breakpoint
CREATE TABLE f648_relation.objects (
  tenant_id uuid NOT NULL,
  object_id oid NOT NULL,
  CONSTRAINT objects_tenant_id_object_id_pk PRIMARY KEY (tenant_id, object_id),
  CONSTRAINT objects_tenant_id_tenants_id_fk FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);
--> statement-breakpoint
REVOKE ALL ON f648_relation.objects FROM PUBLIC, app_user, app_platform;
--> statement-breakpoint
SELECT enable_tenant_isolation('f648_relation.objects');
--> statement-breakpoint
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
CREATE FUNCTION f648_relation.slot_name(p_tenant uuid, p_suffix text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT 's_' || replace(p_tenant::text, '-', '') || '_' || p_suffix
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.gate_key(p_tenant uuid) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT hashtextextended('F-648/relation/' || p_tenant::text, 0)
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.require_read_committed() RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION '负责人关系发布门要求读已提交' USING ERRCODE = '25000';
  END IF;
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.slot_value(p_slot regclass) RETURNS bigint
LANGUAGE plpgsql STRICT SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  value bigint;
BEGIN
  EXECUTE format('SELECT last_value FROM %s', p_slot) INTO STRICT value;
  RETURN value;
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.day_key(p_day date) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE p_day
    WHEN '-infinity'::date THEN 0
    WHEN 'infinity'::date THEN 4294967296
    ELSE (p_day - DATE '2000-01-01')::bigint + 2147483648
  END
$$;
--> statement-breakpoint
-- 线段树标准分解。从两端剥离完整段，每个业务日至多命中路径上的一个段。
CREATE FUNCTION f648_relation.segments(p_start date, p_until date) RETURNS SETOF text
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  left_key bigint := f648_relation.day_key(p_start);
  right_key bigint := f648_relation.day_key(p_until);
  depth integer := 32;
BEGIN
  WHILE left_key < right_key LOOP
    IF left_key % 2 = 1 THEN
      RETURN NEXT right(left_key::bit(32)::text, depth);
      left_key := left_key + 1;
    END IF;
    IF right_key % 2 = 1 THEN
      right_key := right_key - 1;
      RETURN NEXT right(right_key::bit(32)::text, depth);
    END IF;
    left_key := left_key >> 1;
    right_key := right_key >> 1;
    depth := depth - 1;
  END LOOP;
END
$$;
--> statement-breakpoint
-- PostgreSQL 标准 8 KiB 数据页的 LO 块为 2 KiB。写入时校验配置、长度和回读内容，防止发布坏块。
CREATE FUNCTION f648_relation.get_block(p_oid oid, p_page integer) RETURNS jsonb
LANGUAGE plpgsql STRICT SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  payload bytea := lo_get(p_oid, p_page::bigint * 2048, 2048);
BEGIN
  IF octet_length(payload) <> 2048 THEN
    RAISE EXCEPTION '负责人关系块缺失' USING ERRCODE = 'XX001';
  END IF;
  RETURN convert_from(payload, 'UTF8')::jsonb;
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.put_block(p_oid oid, p_page integer, p_data jsonb) RETURNS void
LANGUAGE plpgsql STRICT SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  payload bytea := convert_to(p_data::text, 'UTF8');
BEGIN
  IF octet_length(payload) > 2048 THEN
    RAISE EXCEPTION '负责人关系块超出容量' USING ERRCODE = '54000';
  END IF;
  PERFORM lo_put(p_oid, p_page::bigint * 2048, payload || repeat(' ', 2048 - octet_length(payload))::bytea);
  IF f648_relation.get_block(p_oid, p_page) IS DISTINCT FROM p_data THEN
    RAISE EXCEPTION '负责人关系块回读校验失败' USING ERRCODE = 'XX001';
  END IF;
END
$$;
--> statement-breakpoint
-- 诊断键保留在私有函数中，公开函数只返回计数。
CREATE FUNCTION f648_relation.point(p_op text, p_key jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_array(jsonb_build_object('operation', p_op, 'key', p_key))
$$;
--> statement-breakpoint
-- 选择位、两个槽各两个值、两次状态检查通过同一条读路径。锁后的 SQL 命令用新快照。
CREATE FUNCTION f648_relation.read_slots(p_tenant uuid, p_trace boolean)
RETURNS TABLE (handles regclass[], selected integer, ids oid[], xids xid8[], states text[], trace jsonb)
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  slot_name text;
  slot regclass;
  suffix text;
  value bigint;
  i integer;
BEGIN
  trace := '[]';
  FOREACH suffix IN ARRAY ARRAY['selector', 'oid0', 'xid0', 'oid1', 'xid1'] LOOP
    slot_name := f648_relation.slot_name(p_tenant, suffix);
    slot := to_regclass(format('%I.%I', 'f648_relation', slot_name));
    handles := array_append(handles, slot);
    IF p_trace THEN
      trace := trace || f648_relation.point('handle', to_jsonb(slot_name));
    END IF;
  END LOOP;

  IF handles[1] IS NULL THEN
    IF handles[2] IS NOT NULL OR handles[3] IS NOT NULL OR handles[4] IS NOT NULL OR handles[5] IS NOT NULL THEN
      RAISE EXCEPTION '负责人关系槽不完整' USING ERRCODE = 'XX001';
    END IF;
    RETURN;
  END IF;
  value := f648_relation.slot_value(handles[1]);
  IF value IS NULL OR value NOT IN (0, 1) OR array_position(handles, NULL::regclass) IS NOT NULL THEN
    RAISE EXCEPTION '负责人关系槽不完整' USING ERRCODE = 'XX001';
  END IF;
  selected := value::integer + 1;
  IF p_trace THEN
    trace := trace || f648_relation.point('selector', to_jsonb(handles[1]::oid));
  END IF;

  FOR i IN 0..1 LOOP
    ids := array_append(ids, f648_relation.slot_value(handles[2 + 2*i])::oid);
    xids := array_append(xids, f648_relation.slot_value(handles[3 + 2*i])::text::xid8);
    IF p_trace THEN
      trace := trace || f648_relation.point('slot', to_jsonb(handles[2 + 2*i]::oid))
                     || f648_relation.point('slot', to_jsonb(handles[3 + 2*i]::oid));
    END IF;
  END LOOP;
  FOR i IN 1..2 LOOP
    states := array_append(states, pg_xact_status(xids[i]));
    IF p_trace THEN
      trace := trace || f648_relation.point('status', to_jsonb(xids[i]::text));
    END IF;
  END LOOP;
  RETURN NEXT;
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.sealed(p_head jsonb, p_tenant uuid, p_xid xid8) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT (p_head->>'kind' = 'head' AND p_head->>'tenant' = p_tenant::text
    AND p_head->>'xid' = p_xid::text) IS TRUE
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.read_head(p_oid oid, p_xid xid8, p_tenant uuid, p_state text) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  page jsonb := f648_relation.get_block(p_oid, 0);
BEGIN
  IF NOT f648_relation.sealed(page, p_tenant, p_xid) THEN
    RAISE EXCEPTION '负责人关系头验封失败' USING ERRCODE = 'XX001';
  END IF;
  RETURN page;
EXCEPTION WHEN undefined_object THEN
  -- 事务状态早于保留期时唯有可见密封根能确认提交。
  IF p_state IS NULL THEN
    RETURN NULL;
  END IF;
  RAISE;
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.read_lo_counts(p_tenant uuid, p_employee uuid, p_day date, p_trace boolean)
RETURNS jsonb LANGUAGE plpgsql STRICT SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  slots record;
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

  active := slots.selected;
  IF slots.states[active] = 'aborted' THEN
    active := 3 - active;
  END IF;
  IF slots.states[active] IS NOT NULL AND slots.states[active] <> 'committed' THEN
    RAISE EXCEPTION '负责人关系没有已确认发布' USING ERRCODE = 'XX001';
  END IF;
  header := f648_relation.read_head(slots.ids[active], slots.xids[active], p_tenant, slots.states[active]);
  IF header IS NULL THEN
    RETURN NULL;
  END IF;

  spare := 3 - active;
  IF slots.states[spare] IN ('aborted', 'in progress') OR slots.states[spare] IS NULL THEN
    spare := active;
  END IF;
  PERFORM f648_relation.read_head(slots.ids[spare], slots.xids[spare], p_tenant, slots.states[spare]);
  empty_address := jsonb_build_array(slots.ids[active]::bigint, 1);
  IF p_trace THEN
    trace := slots.trace
      || f648_relation.point('head', jsonb_build_array(slots.ids[active]::bigint, 0))
      || f648_relation.point('head', jsonb_build_array(slots.ids[spare]::bigint, 0));
  END IF;

  path := header;
  FOR i IN 1..32 LOOP
    address := COALESCE(path->'children'->substr(directory_key, i, 1), empty_address);
    path := f648_relation.get_block((address->>0)::oid, (address->>1)::integer);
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
    path := f648_relation.get_block((address->>0)::oid, (address->>1)::integer);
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
CREATE FUNCTION public.f648_relation_counts(p_tenant uuid, p_employee uuid, p_day date) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_tenant IS NULL OR p_tenant IS DISTINCT FROM public.current_tenant_id() THEN
    RAISE EXCEPTION '负责人关系租户不匹配' USING ERRCODE = '42501';
  END IF;
  RETURN f648_relation.read_lo_counts(p_tenant, p_employee, p_day, false) - 'trace';
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.f648_relation_counts(uuid, uuid, date) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.f648_relation_counts(uuid, uuid, date) TO app_user;
--> statement-breakpoint
-- 构建只读取权威源事实，备份中的派生行不参与恢复。任职范围复用现有判定的最新记录快照口径。
CREATE FUNCTION f648_relation.source_intervals(p_tenant uuid)
RETURNS TABLE (manager uuid, org_id uuid, start_date date, until_date date)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT v.manager, v.org_id, v.start_date, v.until_date
  FROM (
    SELECT person_in_charge_id AS manager, o.org_id, o.start_date,
      lead(o.start_date, 1, 'infinity'::date) OVER (
        PARTITION BY o.org_id ORDER BY o.start_date, o.version_no
      ) AS until_date
    FROM public.org_versions o WHERE o.tenant_id = p_tenant AND o.enabled
  ) v
  WHERE v.manager IS NOT NULL AND v.start_date < v.until_date
  UNION ALL
  SELECT m.manager, NULL, lower(t.valid_during), COALESCE(upper(t.valid_during), 'infinity'::date)
  FROM public.employment_timeline t
  JOIN public.employment_records r ON r.tenant_id = t.tenant_id AND r.id = t.record_id
  LEFT JOIN LATERAL (
    SELECT p.id, p.direct_manager_id FROM public.employment_payload_versions p
    WHERE p.tenant_id = r.tenant_id AND p.business_id = r.id AND p.employee_id = r.employee_id
      AND p.is_record_snapshot
    ORDER BY p.version_no DESC LIMIT 1
  ) p ON true
  CROSS JOIN LATERAL (
    SELECT CASE WHEN p.id IS NULL THEN r.direct_manager_id ELSE p.direct_manager_id END AS manager
  ) m
  WHERE t.tenant_id = p_tenant AND NOT isempty(t.valid_during) AND m.manager <> r.employee_id
    AND r.kind NOT IN ('leave', 'retirement')
$$;
--> statement-breakpoint
-- 给所有实际存在的前缀分配块号，缺前缀统一引用空块。组织 ID 每块最多 40 个，按 UUID 排序，与计数页分离。
CREATE FUNCTION f648_relation.build_pages(p_tenant uuid, p_object oid)
RETURNS TABLE (page integer, payload jsonb)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH segments AS MATERIALIZED (
    SELECT replace(r.manager::text, '-', '') AS manager, x.prefix, r.org_id
    FROM f648_relation.source_intervals(p_tenant) r
    CROSS JOIN LATERAL f648_relation.segments(r.start_date, r.until_date) x(prefix)
  ), totals AS (
    SELECT manager, prefix, count(DISTINCT org_id) AS organizations,
      count(*) FILTER (WHERE org_id IS NULL) AS reports
    FROM segments GROUP BY manager, prefix
  ), directories AS (
    SELECT DISTINCT left(m.manager, d.depth) AS prefix
    FROM (SELECT DISTINCT manager FROM segments) m CROSS JOIN generate_series(1, 32) d(depth)
  ), calendar AS (
    SELECT DISTINCT t.manager, left(t.prefix, d.depth) AS prefix
    FROM totals t CROSS JOIN LATERAL generate_series(0, length(t.prefix)) d(depth)
  ), org_items AS (
    SELECT manager, prefix, org_id,
      ((row_number() OVER (PARTITION BY manager, prefix ORDER BY org_id) - 1) / 40)::integer AS chunk
    FROM (SELECT DISTINCT manager, prefix, org_id FROM segments WHERE org_id IS NOT NULL) s
  ), org_chunks AS (
    SELECT manager, prefix, chunk, jsonb_agg(org_id ORDER BY org_id) AS items
    FROM org_items GROUP BY manager, prefix, chunk
  ), pages AS MATERIALIZED (
    SELECT kind, manager, prefix, chunk,
      (1 + row_number() OVER (ORDER BY kind, manager, prefix, chunk))::integer AS page
    FROM (
      SELECT 'directory' AS kind, '' AS manager, prefix, 0 AS chunk FROM directories
      UNION ALL
      SELECT 'date', manager, prefix, 0 FROM calendar WHERE prefix <> ''
      UNION ALL
      SELECT 'members', manager, prefix, chunk FROM org_chunks
    ) nodes
  ), children AS (
    SELECT kind, manager, left(prefix, -1) AS parent,
      jsonb_object_agg(right(prefix, 1), jsonb_build_array(p_object::bigint, page)) AS pointers
    FROM pages WHERE kind IN ('date', 'directory')
    GROUP BY kind, manager, left(prefix, -1)
  ), date_data AS (
    SELECT c.manager, c.prefix, jsonb_strip_nulls(jsonb_build_object(
      'kind', 'date', 'organizations', t.organizations, 'reports', t.reports, 'children', ch.pointers,
      'members', CASE WHEN m.page IS NOT NULL THEN jsonb_build_array(p_object::bigint, m.page) END
    )) AS payload
    FROM calendar c
    LEFT JOIN totals t USING (manager, prefix)
    LEFT JOIN children ch ON ch.kind = 'date' AND ch.manager = c.manager AND ch.parent = c.prefix
    LEFT JOIN pages m ON m.kind = 'members' AND m.manager = c.manager AND m.prefix = c.prefix AND m.chunk = 0
  )
  SELECT p.page, d.payload FROM pages p JOIN date_data d USING (manager, prefix) WHERE p.kind = 'date'
  UNION ALL
  SELECT p.page, jsonb_strip_nulls(jsonb_build_object(
    'kind', 'directory', 'children', ch.pointers, 'calendar', d.payload,
    'organizations', (d.payload->>'organizations')::bigint, 'reports', (d.payload->>'reports')::bigint
  ))
  FROM pages p
  LEFT JOIN children ch ON ch.kind = 'directory' AND ch.parent = p.prefix
  LEFT JOIN date_data d ON d.manager = p.prefix AND d.prefix = ''
  WHERE p.kind = 'directory'
  UNION ALL
  SELECT p.page, jsonb_strip_nulls(jsonb_build_object(
    'kind', 'members', 'items', m.items,
    'next', CASE WHEN n.page IS NOT NULL THEN jsonb_build_array(p_object::bigint, n.page) END
  ))
  FROM pages p JOIN org_chunks m USING (manager, prefix, chunk)
  LEFT JOIN pages n ON n.kind = 'members' AND n.manager = p.manager AND n.prefix = p.prefix AND n.chunk = p.chunk + 1
  WHERE p.kind = 'members'
  UNION ALL
  SELECT 0, jsonb_strip_nulls(jsonb_build_object('kind', 'head', 'tenant', p_tenant,
    'xid', pg_current_xact_id()::text,
    'children', (SELECT pointers FROM children WHERE kind = 'directory' AND parent = '')
  ))
  UNION ALL
  SELECT 1, '{"kind":"empty"}'::jsonb
$$;
--> statement-breakpoint
-- 持发布排他门后只操作新 LO 与未选中的槽。序列值会跨事务回滚，先规范选择位，最后才切向新槽。
CREATE FUNCTION f648_relation.rebuild(p_tenant uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  suffix text;
  slot_name text;
  slots record;
  active integer;
  target integer;
  new_object oid;
  retained oid;
  item record;
  xid xid8 := pg_current_xact_id();
BEGIN
  IF p_tenant IS NULL OR p_tenant IS DISTINCT FROM public.current_tenant_id() THEN
    RAISE EXCEPTION '负责人关系租户不匹配' USING ERRCODE = '42501';
  END IF;
  PERFORM f648_relation.require_read_committed();
  IF current_setting('block_size')::integer <> 8192 THEN
    RAISE EXCEPTION '负责人关系存储要求 8 KiB 数据页' USING ERRCODE = '0A000';
  END IF;
  PERFORM pg_advisory_xact_lock(f648_relation.gate_key(p_tenant));

  new_object := lo_create(0);
  SELECT * INTO slots FROM f648_relation.read_slots(p_tenant, false);
  IF FOUND THEN
    -- 已存在的槽值不会随保存点还原，更新这种槽只能在顶层发布。
    IF (SELECT xmin FROM pg_largeobject_metadata WHERE oid = new_object) IS DISTINCT FROM xid::xid THEN
      RAISE EXCEPTION '负责人关系只能在顶层事务更新既有槽' USING ERRCODE = '25000';
    END IF;
    active := slots.selected;
    IF slots.states[active] = 'aborted' THEN
      active := 3 - active;
    END IF;
    IF slots.states[active] = 'in progress'
      OR f648_relation.read_head(slots.ids[active], slots.xids[active], p_tenant, slots.states[active]) IS NULL THEN
      RAISE EXCEPTION '无法确认上一代负责人关系' USING ERRCODE = 'XX001';
    END IF;
    retained := slots.ids[active];
    PERFORM setval(slots.handles[1], active - 1);
  ELSE
    -- 初始化与恢复只写本次新建的槽，事务或保存点失败会一并撤销序列对象和密封根。
    FOREACH suffix IN ARRAY ARRAY['selector', 'oid0', 'xid0', 'oid1', 'xid1'] LOOP
      slot_name := f648_relation.slot_name(p_tenant, suffix);
      EXECUTE format('CREATE SEQUENCE f648_relation.%I MINVALUE 0 START 0', slot_name);
      EXECUTE format('REVOKE ALL ON SEQUENCE f648_relation.%I FROM PUBLIC, app_user, app_platform', slot_name);
      slots.handles := array_append(slots.handles, to_regclass(format('f648_relation.%I', slot_name)));
    END LOOP;
  END IF;

  EXECUTE format('REVOKE ALL ON LARGE OBJECT %s FROM PUBLIC, app_user, app_platform', new_object);
  FOR item IN SELECT * FROM f648_relation.build_pages(p_tenant, new_object) ORDER BY page LOOP
    PERFORM f648_relation.put_block(new_object, item.page, item.payload);
  END LOOP;
  IF NOT f648_relation.sealed(f648_relation.get_block(new_object, 0), p_tenant, xid) THEN
    RAISE EXCEPTION '负责人关系重建验封失败' USING ERRCODE = 'XX001';
  END IF;
  INSERT INTO f648_relation.objects VALUES (p_tenant, new_object);

  IF active IS NULL THEN
    PERFORM setval(slots.handles[2], new_object::bigint);
    PERFORM setval(slots.handles[3], xid::text::bigint);
    active := 1;
  END IF;
  target := 3 - active;
  PERFORM setval(slots.handles[2 * target], new_object::bigint);
  PERFORM setval(slots.handles[2 * target + 1], xid::text::bigint);
  PERFORM setval(slots.handles[1], target - 1);

  -- 此片整树构建，不共享旧块。片②引入共享时按两根的可达性回收。
  FOR item IN DELETE FROM f648_relation.objects o
    WHERE o.tenant_id = p_tenant AND o.object_id <> new_object
      AND o.object_id IS DISTINCT FROM retained
    RETURNING o.object_id
  LOOP
    PERFORM lo_unlink(item.object_id);
  END LOOP;
END
$$;
--> statement-breakpoint
-- 逻辑恢复不导入对象号或槽。清空操作也用于租户删除，须与读者共用发布门。
CREATE FUNCTION f648_relation.discard(p_tenant uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  suffix text;
  item record;
BEGIN
  IF p_tenant IS NULL OR p_tenant IS DISTINCT FROM public.current_tenant_id() THEN
    RAISE EXCEPTION '负责人关系租户不匹配' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(f648_relation.gate_key(p_tenant));
  FOR item IN DELETE FROM f648_relation.objects WHERE tenant_id = p_tenant RETURNING object_id LOOP
    PERFORM lo_unlink(item.object_id);
  END LOOP;
  FOREACH suffix IN ARRAY ARRAY['selector', 'oid0', 'xid0', 'oid1', 'xid1'] LOOP
    EXECUTE format('DROP SEQUENCE IF EXISTS f648_relation.%I', f648_relation.slot_name(p_tenant, suffix));
  END LOOP;
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.tenant_lifecycle() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  prior_setting text := current_setting('app.tenant_id', true);
  tenant uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
BEGIN
  PERFORM set_config('app.tenant_id', tenant::text, true);
  IF TG_OP = 'DELETE' THEN
    PERFORM f648_relation.discard(tenant);
  ELSE
    IF TG_OP = 'UPDATE' THEN
      PERFORM f648_relation.discard(tenant);
    END IF;
    PERFORM f648_relation.rebuild(tenant);
  END IF;
  PERFORM set_config('app.tenant_id', COALESCE(prior_setting, ''), true);
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$$;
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
--> statement-breakpoint
CREATE TRIGGER f648_relation_tenant_insert AFTER INSERT ON public.tenants
  FOR EACH ROW WHEN (NEW.status <> 'restoring') EXECUTE FUNCTION f648_relation.tenant_lifecycle();
--> statement-breakpoint
CREATE TRIGGER f648_relation_tenant_restore BEFORE UPDATE OF status ON public.tenants
  FOR EACH ROW WHEN (OLD.status = 'restoring' AND NEW.status = 'active')
  EXECUTE FUNCTION f648_relation.tenant_lifecycle();
--> statement-breakpoint
CREATE TRIGGER f648_relation_tenant_delete BEFORE DELETE ON public.tenants
  FOR EACH ROW EXECUTE FUNCTION f648_relation.tenant_lifecycle();
--> statement-breakpoint
DO $$
DECLARE
  tenant record;
BEGIN
  FOR tenant IN SELECT id FROM public.tenants WHERE status <> 'restoring' ORDER BY id LOOP
    PERFORM set_config('app.tenant_id', tenant.id::text, true);
    PERFORM f648_relation.rebuild(tenant.id);
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END
$$;
