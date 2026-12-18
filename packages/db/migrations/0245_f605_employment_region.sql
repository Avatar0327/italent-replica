ALTER TABLE "admin_regions" ADD CONSTRAINT "admin_regions_code_level_unique" UNIQUE("code","level");--> statement-breakpoint
ALTER TABLE "employment_payload_versions" ADD COLUMN "place_region_code" text;--> statement-breakpoint
ALTER TABLE "employment_payload_versions" ADD COLUMN "place_region_level" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "employment_records" ADD COLUMN "place_region_code" text;--> statement-breakpoint
ALTER TABLE "employment_records" ADD COLUMN "place_region_level" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "employment_payload_versions" ADD CONSTRAINT "employment_payload_versions_place_region_fk" FOREIGN KEY ("place_region_code","place_region_level") REFERENCES "public"."admin_regions"("code","level") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employment_records" ADD CONSTRAINT "employment_records_place_region_fk" FOREIGN KEY ("place_region_code","place_region_level") REFERENCES "public"."admin_regions"("code","level") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employment_payload_versions" ADD CONSTRAINT "employment_payload_versions_place_region_level" CHECK ("employment_payload_versions"."place_region_level" = 1);--> statement-breakpoint
ALTER TABLE "employment_records" ADD CONSTRAINT "employment_records_place_region_level" CHECK ("employment_records"."place_region_level" = 1);
