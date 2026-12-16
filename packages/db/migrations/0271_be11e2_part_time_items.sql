CREATE TABLE "org_adjustment_part_time_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"adjustment_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"operation" smallint NOT NULL,
	"employee_id" uuid NOT NULL,
	"part_time_record_id" uuid,
	"base_record_revision" integer,
	"department_id" uuid,
	"department_item_id" uuid,
	"position_id" uuid,
	"position_item_id" uuid,
	"end_date" date,
	"generated_by_item_id" uuid,
	"created_record_id" uuid,
	"exec_phase" smallint DEFAULT 0 NOT NULL,
	"execution_result" smallint,
	"execution_reason" text,
	"execution_message" text,
	CONSTRAINT "org_adjustment_part_time_seq" UNIQUE("tenant_id","adjustment_id","seq"),
	CONSTRAINT "org_adjustment_part_time_seq_positive" CHECK ("org_adjustment_part_time_items"."seq" > 0),
	CONSTRAINT "org_adjustment_part_time_operation" CHECK ("org_adjustment_part_time_items"."operation" IN (1, 2, 3)),
	CONSTRAINT "org_adjustment_part_time_baseline" CHECK (CASE WHEN "org_adjustment_part_time_items"."operation" = 1 THEN "org_adjustment_part_time_items"."part_time_record_id" IS NULL AND "org_adjustment_part_time_items"."base_record_revision" IS NULL
        ELSE "org_adjustment_part_time_items"."part_time_record_id" IS NOT NULL AND COALESCE("org_adjustment_part_time_items"."base_record_revision", 0) > 0 END),
	CONSTRAINT "org_adjustment_part_time_department_ref" CHECK (num_nonnulls("org_adjustment_part_time_items"."department_id", "org_adjustment_part_time_items"."department_item_id") = CASE WHEN "org_adjustment_part_time_items"."operation" = 2 THEN 0 ELSE 1 END),
	CONSTRAINT "org_adjustment_part_time_position_ref" CHECK (num_nonnulls("org_adjustment_part_time_items"."position_id", "org_adjustment_part_time_items"."position_item_id") <= 1),
	CONSTRAINT "org_adjustment_part_time_end_only" CHECK ("org_adjustment_part_time_items"."operation" <> 2 OR num_nonnulls("org_adjustment_part_time_items"."position_id", "org_adjustment_part_time_items"."position_item_id", "org_adjustment_part_time_items"."created_record_id") = 0),
	CONSTRAINT "org_adjustment_part_time_phase" CHECK ("org_adjustment_part_time_items"."exec_phase" IN (0, 2)),
	CONSTRAINT "org_adjustment_part_time_result" CHECK ("org_adjustment_part_time_items"."execution_result" IN (1, 2))
);
--> statement-breakpoint
ALTER TABLE "org_adjustment_part_time_items" ADD CONSTRAINT "org_adjustment_part_time_items_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_part_time_items" ADD CONSTRAINT "org_adjustment_part_time_adjustment_fk" FOREIGN KEY ("tenant_id","adjustment_id") REFERENCES "public"."org_adjustments"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_part_time_items" ADD CONSTRAINT "org_adjustment_part_time_employee_fk" FOREIGN KEY ("tenant_id","employee_id") REFERENCES "public"."employment_employees"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_part_time_items" ADD CONSTRAINT "org_adjustment_part_time_department_fk" FOREIGN KEY ("tenant_id","department_id") REFERENCES "public"."org_objects"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_part_time_items" ADD CONSTRAINT "org_adjustment_part_time_position_fk" FOREIGN KEY ("tenant_id","position_id") REFERENCES "public"."job_position_objects"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_part_time_items" ADD CONSTRAINT "org_adjustment_part_time_record_fk" FOREIGN KEY ("tenant_id","employee_id","part_time_record_id") REFERENCES "public"."employment_records"("tenant_id","employee_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_part_time_items" ADD CONSTRAINT "org_adjustment_part_time_created_record_fk" FOREIGN KEY ("tenant_id","employee_id","created_record_id") REFERENCES "public"."employment_records"("tenant_id","employee_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_part_time_items" ADD CONSTRAINT "org_adjustment_part_time_department_item_fk" FOREIGN KEY ("tenant_id","adjustment_id","department_item_id") REFERENCES "public"."org_adjustment_org_items"("tenant_id","adjustment_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_part_time_items" ADD CONSTRAINT "org_adjustment_part_time_position_item_fk" FOREIGN KEY ("tenant_id","adjustment_id","position_item_id") REFERENCES "public"."org_adjustment_position_items"("tenant_id","adjustment_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_part_time_items" ADD CONSTRAINT "org_adjustment_part_time_generated_by_fk" FOREIGN KEY ("tenant_id","adjustment_id","generated_by_item_id") REFERENCES "public"."org_adjustment_org_items"("tenant_id","adjustment_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
SELECT enable_tenant_isolation('org_adjustment_part_time_items');
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON org_adjustment_part_time_items TO app_user;
