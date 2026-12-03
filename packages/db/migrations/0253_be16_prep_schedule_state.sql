ALTER TABLE "onboarding_entry_cases" ADD COLUMN "prep_epoch" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "onboarding_entry_cases" ADD COLUMN "prep_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "onboarding_entry_cases" ADD COLUMN "prep_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "onboarding_entry_cases" ADD COLUMN "prep_failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "onboarding_entry_cases" ADD COLUMN "prep_remind_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "onboarding_entry_cases" ADD COLUMN "prep_launch_attempt" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "onboarding_entry_cases" ADD COLUMN "prep_remind_attempt" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "onboarding_entry_cases" ADD COLUMN "prep_config_seen" integer;--> statement-breakpoint
ALTER TABLE "onboarding_preparation_items" ADD COLUMN "config_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "onboarding_preparation_rules" ADD COLUMN "config_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "onboarding_entry_cases" ADD CONSTRAINT "onboarding_entry_cases_prep_state" CHECK ("onboarding_entry_cases"."prep_epoch" >= 0 AND "onboarding_entry_cases"."prep_failures" >= 0 AND "onboarding_entry_cases"."prep_launch_attempt" >= 0 AND "onboarding_entry_cases"."prep_remind_attempt" >= 0);