CREATE TABLE "f648_relation"."blocks" (
	"tenant_id" uuid NOT NULL,
	"object_id" "oid" NOT NULL,
	"page" integer NOT NULL,
	"incoming" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "blocks_tenant_id_object_id_page_pk" PRIMARY KEY("tenant_id","object_id","page"),
	CONSTRAINT "blocks_incoming_nonnegative" CHECK ("f648_relation"."blocks"."incoming" >= 0)
);
--> statement-breakpoint
CREATE TABLE "f648_relation"."pending" (
	"tenant_id" uuid NOT NULL,
	"tx_id" bigint NOT NULL,
	"kind" text NOT NULL,
	"source_id" uuid NOT NULL,
	CONSTRAINT "pending_tx_id_tenant_id_kind_source_id_pk" PRIMARY KEY("tx_id","tenant_id","kind","source_id")
);
--> statement-breakpoint
CREATE TABLE "f648_relation"."source_rows" (
	"tenant_id" uuid NOT NULL,
	"is_org" boolean NOT NULL,
	"source_id" uuid NOT NULL,
	"manager" uuid NOT NULL,
	"start_date" date NOT NULL,
	"until_date" date NOT NULL,
	CONSTRAINT "source_rows_tenant_id_is_org_source_id_start_date_pk" PRIMARY KEY("tenant_id","is_org","source_id","start_date")
);
--> statement-breakpoint
ALTER TABLE "f648_relation"."objects" ADD COLUMN "slot_mask" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "f648_relation"."blocks" ADD CONSTRAINT "blocks_object_fk" FOREIGN KEY ("tenant_id","object_id") REFERENCES "f648_relation"."objects"("tenant_id","object_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "f648_relation"."source_rows" ADD CONSTRAINT "source_rows_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- DEC-1219：源对象前镜像、事务内待发布键，以及不可变页引用计数。
SELECT public.enable_tenant_isolation('f648_relation.source_rows');
--> statement-breakpoint
SELECT public.enable_tenant_isolation('f648_relation.pending');
--> statement-breakpoint
SELECT public.enable_tenant_isolation('f648_relation.blocks');
--> statement-breakpoint
-- 队列只对本事务的内部收尾开放跨租户枚举，写入仍使用当前租户的 WITH CHECK。
CREATE POLICY pending_transaction_read ON f648_relation.pending FOR SELECT
  USING (tx_id = pg_current_xact_id_if_assigned()::text::bigint);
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
CREATE FUNCTION f648_relation.source_for(p_tenant uuid, p_orgs uuid[], p_records uuid[])
RETURNS TABLE (is_org boolean, source_id uuid, manager uuid, start_date date, until_date date)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT true, v.org_id, v.manager, v.start_date, v.until_date
  FROM (
    SELECT o.org_id, o.person_in_charge_id AS manager, o.start_date,
      lead(o.start_date, 1, 'infinity'::date) OVER (
        PARTITION BY o.org_id ORDER BY o.start_date, o.version_no
      ) AS until_date
    FROM public.org_versions o
    WHERE o.tenant_id = p_tenant AND o.enabled AND (p_orgs IS NULL OR o.org_id = ANY(p_orgs))
  ) v
  WHERE v.manager IS NOT NULL AND v.start_date < v.until_date
  UNION ALL
  SELECT false, t.record_id, m.manager, lower(t.valid_during), COALESCE(upper(t.valid_during), 'infinity'::date)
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
  WHERE t.tenant_id = p_tenant AND (p_records IS NULL OR t.record_id = ANY(p_records))
    AND NOT isempty(t.valid_during) AND m.manager <> r.employee_id AND r.kind NOT IN ('leave', 'retirement')
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION f648_relation.source_intervals(p_tenant uuid)
RETURNS TABLE (manager uuid, org_id uuid, start_date date, until_date date)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT r.manager, CASE WHEN r.is_org THEN r.source_id END, r.start_date, r.until_date
  FROM f648_relation.source_for(p_tenant, NULL, NULL) r
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.page_at(p_address jsonb) RETURNS jsonb
LANGUAGE sql STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT f648_relation.get_block((p_address->>0)::oid, (p_address->>1)::integer)
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.page_links(p_object oid, p_node jsonb) RETURNS SETOF jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT value FROM jsonb_each(COALESCE(p_node->'children', '{}'))
  UNION ALL SELECT value FROM jsonb_each(COALESCE(p_node->'calendar'->'children', '{}'))
  UNION ALL
  SELECT link FROM unnest(ARRAY[p_node->'members', p_node->'calendar'->'members', p_node->'next',
    CASE WHEN p_node->>'kind' = 'head' THEN jsonb_build_array(p_object::bigint, 1) END]) link
  WHERE link IS NOT NULL
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.retain_page(p_tenant uuid, p_address jsonb) RETURNS void
LANGUAGE plpgsql STRICT SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE f648_relation.blocks SET incoming = incoming + 1 WHERE tenant_id = p_tenant
    AND object_id = (p_address->>0)::oid AND page = (p_address->>1)::integer;
  IF NOT FOUND THEN
    RAISE EXCEPTION '负责人关系引用缺页' USING ERRCODE = 'XX001';
  END IF;
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.release_page(p_tenant uuid, p_address jsonb) RETURNS void
LANGUAGE plpgsql STRICT SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  work jsonb[] := ARRAY[p_address];
  address jsonb;
  object_id_now oid;
  page_now integer;
  incoming_now integer;
BEGIN
  WHILE cardinality(work) > 0 LOOP
    address := work[cardinality(work)];
    work := trim_array(work, 1);
    object_id_now := (address->>0)::oid;
    page_now := (address->>1)::integer;
    UPDATE f648_relation.blocks SET incoming = incoming - 1
    WHERE tenant_id = p_tenant AND object_id = object_id_now AND page = page_now
    RETURNING incoming INTO STRICT incoming_now;
    IF incoming_now = 0 THEN
      work := work || ARRAY(SELECT f648_relation.page_links(object_id_now, f648_relation.page_at(address)));
      DELETE FROM f648_relation.blocks
      WHERE tenant_id = p_tenant AND object_id = object_id_now AND page = page_now;
      DELETE FROM f648_relation.objects o WHERE o.tenant_id = p_tenant AND o.object_id = object_id_now
        AND o.slot_mask = 0 AND NOT EXISTS (
          SELECT FROM f648_relation.blocks b WHERE b.tenant_id = o.tenant_id AND b.object_id = o.object_id
        );
      IF FOUND THEN
        PERFORM lo_unlink(object_id_now);
      END IF;
    END IF;
  END LOOP;
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.write_page(p_tenant uuid, p_object oid, p_page integer, p_node jsonb) RETURNS jsonb
LANGUAGE plpgsql STRICT SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM f648_relation.put_block(p_object, p_page, p_node);
  INSERT INTO f648_relation.blocks (tenant_id, object_id, page) VALUES (p_tenant, p_object, p_page);
  PERFORM f648_relation.retain_page(p_tenant, link) FROM f648_relation.page_links(p_object, p_node) link;
  RETURN jsonb_build_array(p_object::bigint, p_page);
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.children_with(p_children jsonb, p_key text, p_pointer jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN p_pointer IS NULL THEN p_children - p_key ELSE p_children || jsonb_build_object(p_key, p_pointer) END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.member_ids(p_address jsonb) RETURNS SETOF uuid
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  pointer jsonb := p_address;
  member_page jsonb;
BEGIN
  WHILE pointer IS NOT NULL LOOP
    member_page := f648_relation.page_at(pointer);
    RETURN QUERY SELECT value::uuid FROM jsonb_array_elements_text(member_page->'items');
    pointer := member_page->'next';
  END LOOP;
END
$$;
--> statement-breakpoint
-- 只改涉及的日期前缀；组织成员按 UUID 分页。2 KiB 块中 40 个 UUID 留出链接与格式开销。
CREATE FUNCTION f648_relation.patch_date(
  p_tenant uuid, p_object oid, p_old jsonb, p_depth integer, p_delta jsonb, INOUT next_page integer, OUT node jsonb
) LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  children jsonb := COALESCE(p_old->'children', '{}');
  members jsonb := p_old->'members';
  reports_count bigint := COALESCE((p_old->>'reports')::bigint, 0);
  org_count bigint := COALESCE((p_old->>'organizations')::bigint, 0);
  bucket record;
  replacement jsonb;
BEGIN
  FOR bucket IN
    SELECT substr(d->>'segment', p_depth+1, 1) AS bit_key, jsonb_agg(d) AS changes
    FROM jsonb_array_elements(p_delta) d GROUP BY 1
  LOOP
    IF bucket.bit_key = '' THEN
      reports_count := reports_count + COALESCE((
        SELECT sum((d->>'amount')::int) FROM jsonb_array_elements(bucket.changes) d WHERE NOT (d ? 'org')
      ), 0);
      IF EXISTS (SELECT FROM jsonb_array_elements(bucket.changes) d WHERE d ? 'org') THEN
        members := NULL;
        org_count := 0;
        FOR replacement IN
          WITH changes AS (
            SELECT id, 1 AS amount FROM f648_relation.member_ids(p_old->'members') id
            UNION ALL
            SELECT (d->>'org')::uuid, (d->>'amount')::int
            FROM jsonb_array_elements(bucket.changes) d WHERE d ? 'org'
          ), live AS (
            SELECT id, (row_number() OVER (ORDER BY id)-1)/40 AS chunk FROM changes GROUP BY id HAVING sum(amount)>0
          )
          SELECT jsonb_agg(id ORDER BY id) FROM live GROUP BY chunk ORDER BY chunk DESC
        LOOP
          org_count := org_count + jsonb_array_length(replacement);
          members := f648_relation.write_page(p_tenant, p_object, next_page, jsonb_strip_nulls(
            jsonb_build_object('kind', 'members', 'items', replacement, 'next', members)
          ));
          next_page := next_page + 1;
        END LOOP;
      END IF;
    ELSE
      SELECT r.next_page, r.node INTO next_page, replacement FROM f648_relation.patch_date(
        p_tenant, p_object, f648_relation.page_at(children->bucket.bit_key), p_depth+1, bucket.changes, next_page
      ) r;
      IF replacement IS NOT NULL THEN
        replacement := f648_relation.write_page(p_tenant, p_object, next_page, replacement);
        next_page := next_page + 1;
      END IF;
      children := f648_relation.children_with(children, bucket.bit_key, replacement);
    END IF;
  END LOOP;
  IF reports_count < 0 THEN
    RAISE EXCEPTION '负责人直属计数下溢' USING ERRCODE = 'XX001';
  END IF;
  IF children <> '{}' OR org_count <> 0 OR reports_count <> 0 THEN
    node := jsonb_strip_nulls(jsonb_build_object(
      'kind', 'date', 'children', children, 'reports', reports_count, 'organizations', org_count, 'members', members
    ));
  END IF;
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.patch_directory(
  p_tenant uuid, p_object oid, p_old jsonb, p_depth integer, p_delta jsonb, INOUT next_page integer, OUT node jsonb
) LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  children jsonb := COALESCE(p_old->'children', '{}');
  calendar jsonb;
  bucket record;
  replacement jsonb;
BEGIN
  IF p_depth = 32 THEN
    SELECT r.next_page, r.node INTO next_page, calendar FROM f648_relation.patch_date(
      p_tenant, p_object, p_old->'calendar', 0, p_delta, next_page
    ) r;
    IF calendar IS NOT NULL THEN
      node := jsonb_build_object('kind', 'directory', 'calendar', calendar,
        'organizations', calendar->'organizations', 'reports', calendar->'reports');
    END IF;
  ELSE
    FOR bucket IN SELECT substr(d->>'manager', p_depth+1, 1) AS nibble, jsonb_agg(d) AS changes
      FROM jsonb_array_elements(p_delta) d GROUP BY 1
    LOOP
      SELECT r.next_page, r.node INTO next_page, replacement FROM f648_relation.patch_directory(
        p_tenant, p_object, f648_relation.page_at(children->bucket.nibble), p_depth+1, bucket.changes, next_page
      ) r;
      IF replacement IS NOT NULL THEN
        replacement := f648_relation.write_page(p_tenant, p_object, next_page, replacement);
        next_page := next_page + 1;
      END IF;
      children := f648_relation.children_with(children, bucket.nibble, replacement);
    END LOOP;
    IF children <> '{}' THEN
      node := jsonb_build_object('kind', 'directory', 'children', children);
    END IF;
  END IF;
END
$$;
--> statement-breakpoint
-- 用事务登记保留实际的旧槽引用。序列中的失败候选可以覆盖旧数值，引用释放则必须随源事务回滚。
CREATE FUNCTION f648_relation.finish_publish(p_tenant uuid, p_new oid, p_handles regclass[], p_active integer)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  xid_value bigint := pg_current_xact_id()::text::bigint;
  target integer := 3 - COALESCE(p_active, 1);
  mask integer := 1 << (target - 1);
  retired oid;
BEGIN
  IF p_active IS NULL THEN
    UPDATE f648_relation.objects SET slot_mask = 3 WHERE tenant_id = p_tenant AND object_id = p_new;
    PERFORM f648_relation.retain_page(p_tenant, jsonb_build_array(p_new::bigint, 0));
    PERFORM setval(p_handles[2], p_new::bigint);
    PERFORM setval(p_handles[3], xid_value);
  ELSE
    UPDATE f648_relation.objects SET slot_mask = slot_mask - mask
    WHERE tenant_id = p_tenant AND (slot_mask & mask) <> 0 RETURNING object_id INTO retired;
    UPDATE f648_relation.objects SET slot_mask = mask WHERE tenant_id = p_tenant AND object_id = p_new;
  END IF;
  PERFORM f648_relation.retain_page(p_tenant, jsonb_build_array(p_new::bigint, 0));

  IF retired IS NOT NULL THEN
    PERFORM f648_relation.release_page(p_tenant, jsonb_build_array(retired::bigint, 0));
  END IF;
  -- 先写事务号。即使只能恢复槽的前半段，读者也会把该槽视为失败代。
  PERFORM setval(p_handles[2*target+1], xid_value);
  PERFORM setval(p_handles[2*target], p_new::bigint);
  PERFORM setval(p_handles[1], target-1);
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.start_publish(p_tenant uuid, p_new oid, p_bootstrap boolean)
RETURNS TABLE(handles regclass[], active integer, root jsonb)
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  slots record;
  suffix text;
  slot_name text;
BEGIN
  SELECT * INTO slots FROM f648_relation.read_slots(p_tenant, false);
  handles := slots.handles;
  IF FOUND THEN
    IF (SELECT xmin FROM pg_largeobject_metadata WHERE oid = p_new) IS DISTINCT FROM pg_current_xact_id()::xid THEN
      RAISE EXCEPTION '负责人关系只能在顶层事务更新既有槽' USING ERRCODE = '25000';
    END IF;
    active := slots.selected;
    IF slots.states[active] = 'aborted' THEN
      active := 3 - active;
    END IF;
    -- 同事务开通的初始槽全为同一个头，允许在提交前覆盖一个首发槽。
    IF slots.states[active] = 'in progress' AND NOT (
      slots.xids[active] = pg_current_xact_id() AND slots.ids[1] = slots.ids[2]
    ) THEN
      RAISE EXCEPTION '负责人关系本事务已发布或没有已确认发布' USING ERRCODE = 'XX001';
    END IF;
    root := f648_relation.read_head(slots.ids[active], slots.xids[active], p_tenant, slots.states[active]);
    IF root IS NULL THEN
      RAISE EXCEPTION '无法确认上一代负责人关系' USING ERRCODE = 'XX001';
    END IF;
    PERFORM setval(handles[1], active-1);
  ELSIF p_bootstrap THEN
    FOREACH suffix IN ARRAY ARRAY['selector', 'oid0', 'xid0', 'oid1', 'xid1'] LOOP
      slot_name := f648_relation.slot_name(p_tenant, suffix);
      EXECUTE format('CREATE SEQUENCE f648_relation.%I MINVALUE 0 START 0', slot_name);
      handles := array_append(handles, to_regclass(format('f648_relation.%I', slot_name)));
    END LOOP;
    EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM PUBLIC, app_user, app_platform', array_to_string(handles, ', '));
  ELSE
    RAISE EXCEPTION '负责人关系槽尚未初始化' USING ERRCODE = 'XX001';
  END IF;
  EXECUTE format('REVOKE ALL ON LARGE OBJECT %s FROM PUBLIC, app_user, app_platform', p_new);
  INSERT INTO f648_relation.objects (tenant_id, object_id) VALUES (p_tenant, p_new);
  RETURN NEXT;
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.build_generation(p_tenant uuid, p_empty boolean) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  draft record;
  new_object oid;
  item record;
BEGIN
  IF p_tenant IS NULL OR p_tenant IS DISTINCT FROM public.current_tenant_id() THEN
    RAISE EXCEPTION '负责人关系租户不匹配' USING ERRCODE = '42501';
  END IF;
  PERFORM f648_relation.require_read_committed();
  IF current_setting('block_size')::integer <> 8192 THEN
    RAISE EXCEPTION '负责人关系存储要求 8 KiB 数据页' USING ERRCODE = '0A000';
  END IF;
  PERFORM FROM public.tenants WHERE id = p_tenant FOR KEY SHARE;
  PERFORM pg_advisory_xact_lock(f648_relation.gate_key(p_tenant));
  new_object := lo_create(0);
  SELECT * INTO draft FROM f648_relation.start_publish(p_tenant, new_object, true);

  IF p_empty THEN
    -- 开通时没有可继承的源镜像。与本次开通同事务的写入仍由延迟发布合入。
    PERFORM f648_relation.write_page(p_tenant, new_object, 1, '{"kind":"empty"}');
    PERFORM f648_relation.write_page(p_tenant, new_object, 0,
      jsonb_build_object('kind', 'head', 'tenant', p_tenant, 'xid', pg_current_xact_id()::text));
  ELSE
    DELETE FROM f648_relation.source_rows WHERE tenant_id = p_tenant;
    INSERT INTO f648_relation.source_rows SELECT p_tenant, r.* FROM f648_relation.source_for(p_tenant, NULL, NULL) r;
    FOR item IN SELECT * FROM f648_relation.build_pages(p_tenant, new_object) ORDER BY page LOOP
      PERFORM f648_relation.put_block(new_object, item.page, item.payload);
      INSERT INTO f648_relation.blocks (tenant_id, object_id, page) VALUES (p_tenant, new_object, item.page);
    END LOOP;
    PERFORM f648_relation.retain_page(p_tenant, link)
    FROM f648_relation.blocks b
    CROSS JOIN LATERAL f648_relation.page_links(new_object, f648_relation.get_block(new_object, b.page)) link
    WHERE b.tenant_id = p_tenant AND b.object_id = new_object;
  END IF;
  PERFORM f648_relation.finish_publish(p_tenant, new_object, draft.handles, draft.active);
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION f648_relation.rebuild(p_tenant uuid) RETURNS void
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  SELECT f648_relation.build_generation(p_tenant, false)
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION f648_relation.tenant_lifecycle() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  prior_setting text := current_setting('app.tenant_id', true);
  tenant uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
BEGIN
  PERFORM set_config('app.tenant_id', tenant::text, true);
  IF TG_OP IN ('DELETE', 'UPDATE') THEN
    PERFORM f648_relation.discard(tenant);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM f648_relation.build_generation(tenant, TG_OP = 'INSERT');
  END IF;
  PERFORM set_config('app.tenant_id', COALESCE(prior_setting, ''), true);
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.publish_pending(p_tenant uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  tx_now bigint := pg_current_xact_id()::text::bigint;
  orgs uuid[];
  records uuid[];
  removed f648_relation.source_rows[];
  added f648_relation.source_rows[];
  changes jsonb;
  draft record;
  new_object oid;
  head jsonb;
BEGIN
  IF p_tenant IS NULL OR p_tenant IS DISTINCT FROM public.current_tenant_id() THEN
    RAISE EXCEPTION '负责人关系发布租户不匹配' USING ERRCODE = '42501';
  END IF;
  SELECT ARRAY(SELECT source_id FROM f648_relation.pending
      WHERE tenant_id = p_tenant AND tx_id = tx_now AND kind = 'org'),
    ARRAY(SELECT source_id FROM f648_relation.pending
      WHERE tenant_id = p_tenant AND tx_id = tx_now AND kind = 'record')
    INTO orgs, records;
  IF cardinality(orgs) + cardinality(records) > 0 THEN
    -- 先锁登记表外键引用的租户头，入门后外键复查只重入已持有的锁。
    PERFORM FROM public.tenants WHERE id = p_tenant AND status <> 'restoring' FOR KEY SHARE;
    IF NOT FOUND THEN
      DELETE FROM f648_relation.pending WHERE tenant_id = p_tenant AND tx_id = tx_now;
      RETURN;
    END IF;
    PERFORM f648_relation.require_read_committed();
    PERFORM pg_advisory_xact_lock(f648_relation.gate_key(p_tenant));
    -- 取门后新快照读取上一代前镜像和本事务最终源记录。这里只做普通 SELECT，不再取业务行锁。
    WITH prior AS MATERIALIZED (
      SELECT is_org, source_id, manager, start_date, until_date FROM f648_relation.source_rows
      WHERE tenant_id = p_tenant AND ((is_org AND source_id = ANY(orgs)) OR (NOT is_org AND source_id = ANY(records)))
    ), desired AS MATERIALIZED (
      SELECT * FROM f648_relation.source_for(p_tenant, orgs, records)
    ), changes_by_source AS MATERIALIZED (
      SELECT -1 AS direction, d.* FROM (SELECT * FROM prior EXCEPT SELECT * FROM desired) d
      UNION ALL
      SELECT 1, d.* FROM (SELECT * FROM desired EXCEPT SELECT * FROM prior) d
    ), changes_by_prefix AS (
      SELECT replace(d.manager::text, '-', '') AS manager, x.segment,
        CASE WHEN d.is_org THEN d.source_id END AS org, sum(d.direction) AS amount
      FROM changes_by_source d CROSS JOIN LATERAL f648_relation.segments(d.start_date, d.until_date) x(segment)
      GROUP BY 1, 2, 3 HAVING sum(d.direction) <> 0
    )
    SELECT
      array_agg(ROW(p_tenant, s.is_org, s.source_id, s.manager, s.start_date, s.until_date)::f648_relation.source_rows)
        FILTER (WHERE s.direction = -1),
      array_agg(ROW(p_tenant, s.is_org, s.source_id, s.manager, s.start_date, s.until_date)::f648_relation.source_rows)
        FILTER (WHERE s.direction = 1),
      (SELECT jsonb_agg(jsonb_strip_nulls(to_jsonb(d))) FROM changes_by_prefix d)
    INTO removed, added, changes FROM changes_by_source s;

    -- 即使负责人聚合正负抵消，也要持久化源对象的差量供下一代对账。
    IF removed IS NOT NULL THEN
      DELETE FROM f648_relation.source_rows r USING unnest(removed) s
      WHERE r.tenant_id = p_tenant AND r.is_org = s.is_org AND r.source_id = s.source_id
        AND r.start_date = s.start_date;
    END IF;
    IF added IS NOT NULL THEN
      INSERT INTO f648_relation.source_rows SELECT * FROM unnest(added);
    END IF;

    IF changes IS NOT NULL THEN
      new_object := lo_create(0);
      SELECT * INTO draft FROM f648_relation.start_publish(p_tenant, new_object, false);
      PERFORM f648_relation.write_page(p_tenant, new_object, 1, '{"kind":"empty"}');
      SELECT r.node INTO head FROM f648_relation.patch_directory(p_tenant, new_object, draft.root, 0, changes, 2) r;
      head := COALESCE(head, '{}') || jsonb_build_object('kind', 'head', 'tenant', p_tenant, 'xid', tx_now::text);
      PERFORM f648_relation.write_page(p_tenant, new_object, 0, head);
      PERFORM f648_relation.finish_publish(p_tenant, new_object, draft.handles, draft.active);
    END IF;
  END IF;
  DELETE FROM f648_relation.pending WHERE tenant_id = p_tenant AND tx_id = tx_now;
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.mark_source() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  tenant uuid;
  source uuid;
  source_kind text := 'record';
  tx_now bigint := pg_current_xact_id()::text::bigint;
BEGIN
  IF TG_TABLE_NAME = 'org_versions' THEN
    tenant := NEW.tenant_id;
    source := NEW.org_id;
    source_kind := 'org';
  ELSIF TG_TABLE_NAME = 'employment_payload_versions' THEN
    tenant := NEW.tenant_id;
    source := NEW.business_id;
  ELSIF TG_OP = 'DELETE' THEN
    tenant := OLD.tenant_id;
    source := OLD.record_id;
  ELSE
    tenant := NEW.tenant_id;
    source := NEW.record_id;
  END IF;
  IF tenant IS DISTINCT FROM public.current_tenant_id() THEN
    RAISE EXCEPTION '负责人关系来源租户不匹配' USING ERRCODE = '42501';
  END IF;
  INSERT INTO f648_relation.pending VALUES (tenant, tx_now, source_kind, source), (tenant, tx_now, 'schedule', tenant)
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- 每租户每事务只排一个第一批事件。0013 与 0027 在这一批取完业务锁，下一批才取发布门。
CREATE FUNCTION f648_relation.schedule_publish() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  previous text := COALESCE(current_setting('app.tenant_id', true), '');
BEGIN
  -- 即使调用方显式冲刷业务约束，也把实际发布事件留到下一批。
  SET CONSTRAINTS f648_relation.flush_transaction DEFERRED;
  PERFORM set_config('app.tenant_id', NEW.tenant_id::text, true);
  INSERT INTO f648_relation.pending VALUES (NEW.tenant_id, NEW.tx_id, 'flush', NEW.tenant_id)
    ON CONFLICT DO NOTHING;
  PERFORM set_config('app.tenant_id', previous, true);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE FUNCTION f648_relation.flush_transaction() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  previous text := COALESCE(current_setting('app.tenant_id', true), '');
  tenant uuid;
  dirty uuid[];
BEGIN
  SELECT ARRAY(SELECT DISTINCT tenant_id FROM f648_relation.pending WHERE tx_id = NEW.tx_id ORDER BY tenant_id)
    INTO dirty;
  -- 平台命令若在同事务写多个已授权租户，先锁齐租户头，随后按同一 UUID 顺序进发布门。
  PERFORM FROM public.tenants WHERE id = ANY(dirty) ORDER BY id FOR KEY SHARE;
  FOREACH tenant IN ARRAY dirty LOOP
    PERFORM set_config('app.tenant_id', tenant::text, true);
    PERFORM f648_relation.publish_pending(tenant);
  END LOOP;
  PERFORM set_config('app.tenant_id', previous, true);
  RETURN NULL;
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
CREATE CONSTRAINT TRIGGER schedule_publish AFTER INSERT ON f648_relation.pending DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.kind = 'schedule') EXECUTE FUNCTION f648_relation.schedule_publish();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER flush_transaction AFTER INSERT ON f648_relation.pending DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.kind = 'flush') EXECUTE FUNCTION f648_relation.flush_transaction();
--> statement-breakpoint
CREATE TRIGGER f648_source_org AFTER INSERT OR UPDATE OF start_date ON public.org_versions
  FOR EACH ROW EXECUTE FUNCTION f648_relation.mark_source();
--> statement-breakpoint
CREATE TRIGGER f648_source_timeline AFTER INSERT OR UPDATE OF valid_during OR DELETE ON public.employment_timeline
  FOR EACH ROW EXECUTE FUNCTION f648_relation.mark_source();
--> statement-breakpoint
CREATE TRIGGER f648_source_snapshot AFTER INSERT ON public.employment_payload_versions
  FOR EACH ROW WHEN (NEW.is_record_snapshot) EXECUTE FUNCTION f648_relation.mark_source();
--> statement-breakpoint
-- 片①的根没有引用登记，从原始事实逐租户重建。恢复中的租户在隔离开放时走同一重建入口。
DO $$
DECLARE
  tenant uuid;
BEGIN
  FOR tenant IN SELECT id FROM public.tenants WHERE status <> 'restoring' ORDER BY id FOR KEY SHARE LOOP
    PERFORM set_config('app.tenant_id', tenant::text, true);
    PERFORM f648_relation.discard(tenant);
    PERFORM f648_relation.rebuild(tenant);
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END
$$;
