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
