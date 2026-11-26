-- BE-16 16a-3b：准备事项工号回写（R2-T01 §6.1、U11）。员工主档此前只允许改 revision；
-- 现仅放开 code 一列，仍由租户内 lower(code) 唯一索引兜底，其余身份字段继续不可改。
CREATE FUNCTION protect_employment_employee_metadata() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF (to_jsonb(NEW) - 'revision' - 'code') IS DISTINCT FROM (to_jsonb(OLD) - 'revision' - 'code') THEN
    RAISE EXCEPTION 'employment identity fields are immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER employment_employees_metadata_only ON employment_employees;
--> statement-breakpoint
CREATE TRIGGER employment_employees_metadata_only
  BEFORE UPDATE ON employment_employees
  FOR EACH ROW EXECUTE FUNCTION protect_employment_employee_metadata();
--> statement-breakpoint
GRANT UPDATE (code) ON employment_employees TO app_user;
