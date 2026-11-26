CREATE TABLE "onboarding_integration_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"staff_id" uuid NOT NULL,
	"source_business_id" uuid,
	"scheme_id" uuid NOT NULL,
	"scheme_revision" integer NOT NULL,
	"entry_on" date NOT NULL,
	"attempt" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"origin" text NOT NULL,
	"start_key" text,
	"snapshot" jsonb NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "onboarding_plan_tenant_id" UNIQUE("tenant_id","id"),
	CONSTRAINT "onboarding_plan_attempt" UNIQUE("tenant_id","staff_id","attempt"),
	CONSTRAINT "onboarding_plan_values" CHECK ("onboarding_integration_plans"."status" IN ('active','completed','terminated') AND "onboarding_integration_plans"."origin" IN ('manual','auto')
      AND "onboarding_integration_plans"."attempt" > 0 AND "onboarding_integration_plans"."revision" > 0 AND "onboarding_integration_plans"."scheme_revision" > 0
      AND jsonb_typeof("onboarding_integration_plans"."snapshot") = 'object'
      AND ("onboarding_integration_plans"."status" = 'active') = ("onboarding_integration_plans"."ended_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "onboarding_integration_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"task_key" uuid NOT NULL,
	"stage_key" uuid NOT NULL,
	"stage_sequence" integer NOT NULL,
	"stage_name" text NOT NULL,
	"sequence" integer NOT NULL,
	"pool_task_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"category" text NOT NULL,
	"action" jsonb,
	"assignee" jsonb NOT NULL,
	"employee_visible" boolean NOT NULL,
	"reminder_days" integer,
	"start_on" date NOT NULL,
	"due_on" date NOT NULL,
	"status" text NOT NULL,
	"completed_at" timestamp with time zone,
	"result" jsonb,
	"carried_from_task_id" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "onboarding_task_tenant_id" UNIQUE("tenant_id","id"),
	CONSTRAINT "onboarding_task_plan_key" UNIQUE("tenant_id","plan_id","task_key"),
	CONSTRAINT "onboarding_task_values" CHECK ("onboarding_integration_tasks"."status" IN ('scheduled','open','completed','terminated') AND "onboarding_integration_tasks"."revision" > 0
      AND "onboarding_integration_tasks"."start_on" <= "onboarding_integration_tasks"."due_on" AND ("onboarding_integration_tasks"."status" = 'completed') = ("onboarding_integration_tasks"."completed_at" IS NOT NULL)
      AND "onboarding_integration_tasks"."reminder_days" >= 0)
);
--> statement-breakpoint
ALTER TABLE "onboarding_integration_plans" ADD CONSTRAINT "onboarding_integration_plans_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_integration_plans" ADD CONSTRAINT "onboarding_plan_cycle_fk" FOREIGN KEY ("tenant_id","employee_id","staff_id") REFERENCES "public"."employment_cycles"("tenant_id","employee_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_integration_plans" ADD CONSTRAINT "onboarding_plan_scheme_fk" FOREIGN KEY ("tenant_id","scheme_id") REFERENCES "public"."onboarding_integration_schemes"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_integration_plans" ADD CONSTRAINT "onboarding_plan_source_business_fk" FOREIGN KEY ("tenant_id","employee_id","source_business_id") REFERENCES "public"."employment_business_objects"("tenant_id","employee_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_integration_plans" ADD CONSTRAINT "onboarding_plan_creator_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_memberships"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_integration_tasks" ADD CONSTRAINT "onboarding_integration_tasks_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_integration_tasks" ADD CONSTRAINT "onboarding_task_plan_fk" FOREIGN KEY ("tenant_id","plan_id") REFERENCES "public"."onboarding_integration_plans"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_integration_tasks" ADD CONSTRAINT "onboarding_task_pool_fk" FOREIGN KEY ("tenant_id","pool_task_id") REFERENCES "public"."onboarding_integration_task_pool"("tenant_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_integration_schemes" ADD COLUMN "archived" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "onboarding_integration_schemes" DROP CONSTRAINT "onboarding_scheme_priority_scope";--> statement-breakpoint
CREATE UNIQUE INDEX "onboarding_scheme_priority_scope" ON "onboarding_integration_schemes" USING btree ("tenant_id","priority","scope_key") WHERE NOT "onboarding_integration_schemes"."archived";--> statement-breakpoint
CREATE UNIQUE INDEX "onboarding_plan_one_active" ON "onboarding_integration_plans" USING btree ("tenant_id","staff_id") WHERE "onboarding_integration_plans"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "onboarding_plan_start_key" ON "onboarding_integration_plans" USING btree ("tenant_id","staff_id","start_key") WHERE "onboarding_integration_plans"."start_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "onboarding_plan_employee" ON "onboarding_integration_plans" USING btree ("tenant_id","employee_id","staff_id","attempt");--> statement-breakpoint
CREATE INDEX "onboarding_task_plan" ON "onboarding_integration_tasks" USING btree ("tenant_id","plan_id","stage_sequence","sequence","id");--> statement-breakpoint
CREATE INDEX "onboarding_task_start" ON "onboarding_integration_tasks" USING btree ("tenant_id","status","start_on","id");--> statement-breakpoint
CREATE INDEX "onboarding_task_due" ON "onboarding_integration_tasks" USING btree ("tenant_id","status","due_on","id");--> statement-breakpoint
CREATE INDEX "onboarding_task_pool" ON "onboarding_integration_tasks" USING btree ("tenant_id","pool_task_id");
--> statement-breakpoint
SELECT enable_tenant_isolation('onboarding_integration_plans');
--> statement-breakpoint
SELECT enable_tenant_isolation('onboarding_integration_tasks');
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON onboarding_integration_plans, onboarding_integration_tasks TO app_user;
