CREATE TABLE "onboarding_material_reminders" (
	"tenant_id" uuid NOT NULL,
	"case_id" uuid NOT NULL,
	"next_remind_on" date NOT NULL,
	"retry_at" timestamp with time zone,
	"failures" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "onboarding_material_reminders_tenant_id_case_id_pk" PRIMARY KEY("tenant_id","case_id"),
	CONSTRAINT "onboarding_material_reminders_retry" CHECK ("onboarding_material_reminders"."failures" >= 0 AND ("onboarding_material_reminders"."retry_at" IS NULL) = ("onboarding_material_reminders"."failures" = 0))
);
--> statement-breakpoint
CREATE TABLE "onboarding_material_submission_files" (
	"tenant_id" uuid NOT NULL,
	"submission_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "onboarding_material_submission_files_tenant_id_submission_id_position_pk" PRIMARY KEY("tenant_id","submission_id","position"),
	CONSTRAINT "onboarding_material_submission_file_owner" UNIQUE("tenant_id","file_id"),
	CONSTRAINT "onboarding_material_submission_file_position" CHECK ("onboarding_material_submission_files"."position" >= 0)
);
--> statement-breakpoint
CREATE TABLE "onboarding_material_submissions" (
	"tenant_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"item_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"submitted_at" timestamp with time zone NOT NULL,
	"submitted_by" uuid NOT NULL,
	"received_at" timestamp with time zone,
	"received_by" uuid,
	CONSTRAINT "onboarding_material_submissions_tenant_id" UNIQUE("tenant_id","id"),
	CONSTRAINT "onboarding_material_submission_version" UNIQUE("tenant_id","item_id","version"),
	CONSTRAINT "onboarding_material_submission_version_positive" CHECK ("onboarding_material_submissions"."version" > 0),
	CONSTRAINT "onboarding_material_submission_receipt" CHECK (("onboarding_material_submissions"."received_at" IS NULL) = ("onboarding_material_submissions"."received_by" IS NULL)
        AND ("onboarding_material_submissions"."received_at" IS NULL OR "onboarding_material_submissions"."received_at" >= "onboarding_material_submissions"."submitted_at"))
);
--> statement-breakpoint
ALTER TABLE "onboarding_material_reminders" ADD CONSTRAINT "onboarding_material_reminders_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_material_reminders" ADD CONSTRAINT "onboarding_material_reminder_case_fk" FOREIGN KEY ("tenant_id","case_id") REFERENCES "public"."onboarding_entry_cases"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_material_submission_files" ADD CONSTRAINT "onboarding_material_submission_files_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_material_submission_files" ADD CONSTRAINT "onboarding_material_submission_file_submission_fk" FOREIGN KEY ("tenant_id","submission_id") REFERENCES "public"."onboarding_material_submissions"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_material_submission_files" ADD CONSTRAINT "onboarding_material_submission_file_attachment_fk" FOREIGN KEY ("tenant_id","file_id") REFERENCES "public"."attachment_files"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_material_submissions" ADD CONSTRAINT "onboarding_material_submissions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_material_submissions" ADD CONSTRAINT "onboarding_material_submission_item_fk" FOREIGN KEY ("tenant_id","item_id") REFERENCES "public"."onboarding_material_items"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_material_submissions" ADD CONSTRAINT "onboarding_material_submission_submitter_fk" FOREIGN KEY ("tenant_id","submitted_by") REFERENCES "public"."tenant_memberships"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_material_submissions" ADD CONSTRAINT "onboarding_material_submission_receiver_fk" FOREIGN KEY ("tenant_id","received_by") REFERENCES "public"."tenant_memberships"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "onboarding_material_reminders_due" ON "onboarding_material_reminders" USING btree ("tenant_id","next_remind_on","case_id");
--> statement-breakpoint
SELECT enable_tenant_isolation('onboarding_material_submissions');
--> statement-breakpoint
SELECT enable_tenant_isolation('onboarding_material_submission_files');
--> statement-breakpoint
SELECT enable_tenant_isolation('onboarding_material_reminders');
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON onboarding_material_submissions TO app_user;
--> statement-breakpoint
GRANT SELECT, INSERT ON onboarding_material_submission_files TO app_user;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON onboarding_material_reminders TO app_user;
