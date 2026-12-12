ALTER TABLE "survey360_links" ADD COLUMN "issued_account_id" uuid;--> statement-breakpoint
ALTER TABLE "survey360_links" ADD COLUMN "issued_binding_revision" integer;--> statement-breakpoint
ALTER TABLE "survey360_links" ADD COLUMN "issued_person_binding" integer;--> statement-breakpoint
ALTER TABLE "survey360_people" ADD COLUMN "binding_revision" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- 360 人员的挂接版本（F-648 第 4 轮，DEC-1188）：employee_id 每变化一次加一，由触发器维护，任何写入路径都算；
-- 其余列的修改不动它，也不允许直接写 binding_revision。
CREATE FUNCTION "survey360_people_binding_revision"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.employee_id IS DISTINCT FROM OLD.employee_id THEN
    NEW.binding_revision := OLD.binding_revision + 1;
  ELSE
    NEW.binding_revision := OLD.binding_revision;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "survey360_people_binding_revision" BEFORE UPDATE ON "survey360_people"
  FOR EACH ROW EXECUTE FUNCTION "survey360_people_binding_revision"();
