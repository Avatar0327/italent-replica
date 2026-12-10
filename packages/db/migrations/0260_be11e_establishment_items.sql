CREATE TABLE "org_adjustment_establishment_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"adjustment_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"operation" smallint NOT NULL,
	"org_id" uuid,
	"org_item_id" uuid,
	"delta" integer NOT NULL,
	"target_org_id" uuid,
	"base_version_id" uuid,
	"generated_by_item_id" uuid,
	"exec_phase" smallint DEFAULT 0 NOT NULL,
	"execution_result" smallint,
	"execution_reason" text,
	"execution_message" text,
	CONSTRAINT "org_adjustment_establishment_row" UNIQUE("tenant_id","adjustment_id","id"),
	CONSTRAINT "org_adjustment_establishment_seq" UNIQUE("tenant_id","adjustment_id","seq"),
	CONSTRAINT "org_adjustment_establishment_operation" CHECK ("org_adjustment_establishment_items"."operation" IN (1, 2, 3)),
	CONSTRAINT "org_adjustment_establishment_refs" CHECK (num_nonnulls("org_adjustment_establishment_items"."org_id", "org_adjustment_establishment_items"."org_item_id") <= 1),
	CONSTRAINT "org_adjustment_establishment_phase" CHECK ("org_adjustment_establishment_items"."exec_phase" IN (0, 2) AND "org_adjustment_establishment_items"."execution_result" IN (1, 2))
);
--> statement-breakpoint
ALTER TABLE "establishment_versions" ADD COLUMN "ended" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "org_adjustment_establishment_items" ADD CONSTRAINT "org_adjustment_establishment_items_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_establishment_items" ADD CONSTRAINT "org_adjustment_establishment_adjustment_fk" FOREIGN KEY ("tenant_id","adjustment_id") REFERENCES "public"."org_adjustments"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_establishment_items" ADD CONSTRAINT "org_adjustment_establishment_org_fk" FOREIGN KEY ("tenant_id","org_id") REFERENCES "public"."org_objects"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_establishment_items" ADD CONSTRAINT "org_adjustment_establishment_target_org_fk" FOREIGN KEY ("tenant_id","target_org_id") REFERENCES "public"."org_objects"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_establishment_items" ADD CONSTRAINT "org_adjustment_establishment_base_fk" FOREIGN KEY ("tenant_id","base_version_id") REFERENCES "public"."establishment_versions"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_establishment_items" ADD CONSTRAINT "org_adjustment_establishment_org_item_fk" FOREIGN KEY ("tenant_id","adjustment_id","org_item_id") REFERENCES "public"."org_adjustment_org_items"("tenant_id","adjustment_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_adjustment_establishment_items" ADD CONSTRAINT "org_adjustment_establishment_generated_by_fk" FOREIGN KEY ("tenant_id","adjustment_id","generated_by_item_id") REFERENCES "public"."org_adjustment_org_items"("tenant_id","adjustment_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
SELECT enable_tenant_isolation('org_adjustment_establishment_items');
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON org_adjustment_establishment_items TO app_user;
