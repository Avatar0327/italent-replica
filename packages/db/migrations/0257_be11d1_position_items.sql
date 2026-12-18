CREATE TABLE "org_adjustment_position_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"adjustment_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"adjust_type" smallint NOT NULL,
	"target_position_id" uuid,
	"source_position_id" uuid,
	"base_version_id" uuid,
	"org_id" uuid,
	"org_item_id" uuid,
	"name" text,
	"post_id" uuid,
	"parent_position_id" uuid,
	"parent_specified" boolean DEFAULT false NOT NULL,
	"generated_by_item_id" uuid,
	"created_position_id" uuid,
	"exec_phase" smallint DEFAULT 0 NOT NULL,
	"execution_result" smallint,
	"execution_reason" text,
	"execution_message" text,
	CONSTRAINT "org_adjustment_position_row" UNIQUE("tenant_id","adjustment_id","id"),
	CONSTRAINT "org_adjustment_position_seq" UNIQUE("tenant_id","adjustment_id","seq"),
	CONSTRAINT "org_adjustment_position_type" CHECK ("org_adjustment_position_items"."adjust_type" IN (1, 2, 3, 4)),
	CONSTRAINT "org_adjustment_position_refs" CHECK (num_nonnulls("org_adjustment_position_items"."org_id", "org_adjustment_position_items"."org_item_id") <= 1),
	CONSTRAINT "org_adjustment_position_phase" CHECK ("org_adjustment_position_items"."exec_phase" IN (0, 2) AND "org_adjustment_position_items"."execution_result" IN (1, 2))
);
--> statement-breakpoint
ALTER TABLE "org_adjustment_position_items" ADD CONSTRAINT "org_adjustment_position_items_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_position_items" ADD CONSTRAINT "org_adjustment_position_adjustment_fk" FOREIGN KEY ("tenant_id","adjustment_id") REFERENCES "public"."org_adjustments"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_position_items" ADD CONSTRAINT "org_adjustment_position_target_fk" FOREIGN KEY ("tenant_id","target_position_id") REFERENCES "public"."job_position_objects"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_position_items" ADD CONSTRAINT "org_adjustment_position_source_fk" FOREIGN KEY ("tenant_id","source_position_id") REFERENCES "public"."job_position_objects"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_position_items" ADD CONSTRAINT "org_adjustment_position_base_fk" FOREIGN KEY ("tenant_id","base_version_id") REFERENCES "public"."job_position_versions"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_position_items" ADD CONSTRAINT "org_adjustment_position_org_fk" FOREIGN KEY ("tenant_id","org_id") REFERENCES "public"."org_objects"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_position_items" ADD CONSTRAINT "org_adjustment_position_post_fk" FOREIGN KEY ("tenant_id","post_id") REFERENCES "public"."job_post_objects"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_position_items" ADD CONSTRAINT "org_adjustment_position_parent_fk" FOREIGN KEY ("tenant_id","parent_position_id") REFERENCES "public"."job_position_objects"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_position_items" ADD CONSTRAINT "org_adjustment_position_created_fk" FOREIGN KEY ("tenant_id","created_position_id") REFERENCES "public"."job_position_objects"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_position_items" ADD CONSTRAINT "org_adjustment_position_org_item_fk" FOREIGN KEY ("tenant_id","adjustment_id","org_item_id") REFERENCES "public"."org_adjustment_org_items"("tenant_id","adjustment_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_position_items" ADD CONSTRAINT "org_adjustment_position_generated_by_fk" FOREIGN KEY ("tenant_id","adjustment_id","generated_by_item_id") REFERENCES "public"."org_adjustment_org_items"("tenant_id","adjustment_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_transfer_items" ADD CONSTRAINT "org_adjustment_transfer_position_item_fk" FOREIGN KEY ("tenant_id","adjustment_id","position_item_id") REFERENCES "public"."org_adjustment_position_items"("tenant_id","adjustment_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
SELECT enable_tenant_isolation('org_adjustment_position_items');
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON org_adjustment_position_items TO app_user;
