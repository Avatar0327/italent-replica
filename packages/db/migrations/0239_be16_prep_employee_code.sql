-- BE-16 16a-3b：准备事项工号回写（R2-T01 §6.1、U11）。员工主档此前只允许改 revision；
-- 现仅对 employment_employees 放开 code 一列（共享的触发器函数按表名区分，触发器名与函数名不变），
-- 租户内 lower(code) 唯一索引继续兜底，其余身份字段与其他头表仍只能改 revision。
CREATE OR REPLACE FUNCTION protect_employment_head_metadata() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  open_column text := CASE WHEN TG_TABLE_NAME = 'employment_employees' THEN 'code' ELSE 'revision' END;
BEGIN
  IF (to_jsonb(NEW) - 'revision' - open_column) IS DISTINCT FROM (to_jsonb(OLD) - 'revision' - open_column) THEN
    RAISE EXCEPTION 'employment identity fields are immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
GRANT UPDATE (code) ON employment_employees TO app_user;
--> statement-breakpoint
ALTER TABLE "onboarding_entry_cases" ADD COLUMN "prep_checked_on" date;--> statement-breakpoint
ALTER TABLE "onboarding_entry_cases" ADD COLUMN "prep_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "onboarding_entry_cases" ADD COLUMN "prep_failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "onboarding_entry_cases" ADD COLUMN "prep_remind_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "onboarding_entry_cases" ADD CONSTRAINT "onboarding_entry_cases_prep_failures" CHECK ("onboarding_entry_cases"."prep_failures" >= 0);
