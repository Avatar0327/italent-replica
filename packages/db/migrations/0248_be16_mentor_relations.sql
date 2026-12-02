CREATE TABLE "onboarding_integration_mentor_relations" (
	"tenant_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"mentor_employee_id" uuid NOT NULL,
	"mentor_staff_id" uuid NOT NULL,
	"start_on" date NOT NULL,
	"end_on" date,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_by" uuid,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "onboarding_mentor_relations_pkey" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "onboarding_mentor_relation_assignment_key" UNIQUE("tenant_id","id","employee_id","staff_id","mentor_employee_id"),
	CONSTRAINT "onboarding_mentor_relation_no_self" CHECK ("onboarding_integration_mentor_relations"."employee_id" <> "onboarding_integration_mentor_relations"."mentor_employee_id"),
	CONSTRAINT "onboarding_mentor_relation_dates" CHECK (isfinite("onboarding_integration_mentor_relations"."start_on") AND ("onboarding_integration_mentor_relations"."end_on" IS NULL OR (isfinite("onboarding_integration_mentor_relations"."end_on") AND "onboarding_integration_mentor_relations"."end_on" > "onboarding_integration_mentor_relations"."start_on"))),
	CONSTRAINT "onboarding_mentor_relation_positive_revision" CHECK ("onboarding_integration_mentor_relations"."revision" > 0),
	CONSTRAINT "onboarding_mentor_relation_revocation_pair" CHECK (("onboarding_integration_mentor_relations"."revoked_by" IS NULL) = ("onboarding_integration_mentor_relations"."revoked_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "onboarding_integration_mentor_relations" ADD CONSTRAINT "onboarding_integration_mentor_relations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_integration_mentor_relations" ADD CONSTRAINT "onboarding_mentor_relation_subject_cycle_fk" FOREIGN KEY ("tenant_id","employee_id","staff_id") REFERENCES "public"."employment_cycles"("tenant_id","employee_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_integration_mentor_relations" ADD CONSTRAINT "onboarding_mentor_relation_mentor_cycle_fk" FOREIGN KEY ("tenant_id","mentor_employee_id","mentor_staff_id") REFERENCES "public"."employment_cycles"("tenant_id","employee_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_integration_mentor_relations" ADD CONSTRAINT "onboarding_mentor_relation_creator_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_memberships"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_integration_mentor_relations" ADD CONSTRAINT "onboarding_mentor_relation_updater_fk" FOREIGN KEY ("tenant_id","updated_by") REFERENCES "public"."tenant_memberships"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_integration_mentor_relations" ADD CONSTRAINT "onboarding_mentor_relation_revoker_fk" FOREIGN KEY ("tenant_id","revoked_by") REFERENCES "public"."tenant_memberships"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "onboarding_mentor_relation_cycle_start" ON "onboarding_integration_mentor_relations" USING btree ("tenant_id","staff_id","start_on","id");
--> statement-breakpoint
-- DEC-1051：同租户同周期，开始日含、失效日不含。作废行保留但退出排他。
ALTER TABLE onboarding_integration_mentor_relations ADD CONSTRAINT onboarding_mentor_relation_no_overlap
  EXCLUDE USING gist (
    tenant_id WITH =,
    staff_id WITH =,
    daterange(start_on, end_on, '[)') WITH &&
  ) WHERE (revoked_at IS NULL);
--> statement-breakpoint
SELECT enable_tenant_isolation('onboarding_integration_mentor_relations');
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON onboarding_integration_mentor_relations TO app_user;
