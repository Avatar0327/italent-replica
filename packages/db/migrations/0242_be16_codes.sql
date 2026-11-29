CREATE TABLE "onboarding_add_scheme_fields" (
	"tenant_id" uuid NOT NULL,
	"scheme_id" uuid NOT NULL,
	"code" text NOT NULL,
	"required" boolean NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "onboarding_add_scheme_fields_tenant_id_scheme_id_code_pk" PRIMARY KEY("tenant_id","scheme_id","code"),
	CONSTRAINT "onboarding_add_scheme_field_position" CHECK ("onboarding_add_scheme_fields"."position" >= 0)
);
--> statement-breakpoint
CREATE TABLE "onboarding_add_schemes" (
	"tenant_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"validity_days" integer DEFAULT 30 NOT NULL,
	"org_id" uuid NOT NULL,
	CONSTRAINT "onboarding_add_schemes_tenant_id" UNIQUE("tenant_id","id"),
	CONSTRAINT "onboarding_add_scheme_revision" CHECK ("onboarding_add_schemes"."revision" > 0),
	CONSTRAINT "onboarding_add_scheme_validity" CHECK ("onboarding_add_schemes"."validity_days" BETWEEN 1 AND 365),
	CONSTRAINT "onboarding_add_scheme_archive" CHECK (NOT "onboarding_add_schemes"."archived" OR NOT "onboarding_add_schemes"."enabled")
);
--> statement-breakpoint
CREATE TABLE "onboarding_public_codes" (
	"tenant_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"purpose" text NOT NULL,
	"scheme_id" uuid,
	"version_no" integer DEFAULT 1 NOT NULL,
	"previous_id" uuid,
	"public_id" text NOT NULL,
	"secret_digest" text NOT NULL,
	"sealed" jsonb NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"issued_by" uuid NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	CONSTRAINT "onboarding_public_codes_tenant_id" UNIQUE("tenant_id","id"),
	CONSTRAINT "onboarding_public_code_public_id" UNIQUE("tenant_id","public_id"),
	CONSTRAINT "onboarding_public_code_digest" UNIQUE("tenant_id","secret_digest"),
	CONSTRAINT "onboarding_public_code_revision" CHECK ("onboarding_public_codes"."revision" > 0 AND "onboarding_public_codes"."version_no" > 0),
	CONSTRAINT "onboarding_public_code_purpose" CHECK (("onboarding_public_codes"."purpose" = 'collection_shared' AND "onboarding_public_codes"."scheme_id" IS NULL AND "onboarding_public_codes"."expires_at" IS NULL)
        OR ("onboarding_public_codes"."purpose" = 'add_pending' AND "onboarding_public_codes"."scheme_id" IS NOT NULL AND "onboarding_public_codes"."expires_at" IS NOT NULL
          AND "onboarding_public_codes"."expires_at" > "onboarding_public_codes"."issued_at")),
	CONSTRAINT "onboarding_public_code_revoked" CHECK ("onboarding_public_codes"."revoked_by" IS NULL OR "onboarding_public_codes"."revoked_at" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "onboarding_add_scheme_fields" ADD CONSTRAINT "onboarding_add_scheme_fields_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_add_scheme_fields" ADD CONSTRAINT "onboarding_add_scheme_field_scheme_fk" FOREIGN KEY ("tenant_id","scheme_id") REFERENCES "public"."onboarding_add_schemes"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_add_schemes" ADD CONSTRAINT "onboarding_add_schemes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_add_schemes" ADD CONSTRAINT "onboarding_add_schemes_created_by_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."tenant_memberships"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_add_schemes" ADD CONSTRAINT "onboarding_add_schemes_updated_by_fk" FOREIGN KEY ("tenant_id","updated_by") REFERENCES "public"."tenant_memberships"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_add_schemes" ADD CONSTRAINT "onboarding_add_schemes_org_fk" FOREIGN KEY ("tenant_id","org_id") REFERENCES "public"."org_objects"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_public_codes" ADD CONSTRAINT "onboarding_public_codes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_public_codes" ADD CONSTRAINT "onboarding_public_codes_issued_by_fk" FOREIGN KEY ("tenant_id","issued_by") REFERENCES "public"."tenant_memberships"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_public_codes" ADD CONSTRAINT "onboarding_public_codes_revoked_by_fk" FOREIGN KEY ("tenant_id","revoked_by") REFERENCES "public"."tenant_memberships"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_public_codes" ADD CONSTRAINT "onboarding_public_code_scheme_fk" FOREIGN KEY ("tenant_id","scheme_id") REFERENCES "public"."onboarding_add_schemes"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_public_codes" ADD CONSTRAINT "onboarding_public_code_previous_fk" FOREIGN KEY ("tenant_id","previous_id") REFERENCES "public"."onboarding_public_codes"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "onboarding_add_scheme_name" ON "onboarding_add_schemes" USING btree ("tenant_id","name") WHERE NOT "onboarding_add_schemes"."archived";--> statement-breakpoint
CREATE INDEX "onboarding_add_scheme_org" ON "onboarding_add_schemes" USING btree ("tenant_id","org_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "onboarding_public_code_collection_active" ON "onboarding_public_codes" USING btree ("tenant_id") WHERE "onboarding_public_codes"."purpose" = 'collection_shared' AND "onboarding_public_codes"."revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "onboarding_public_code_add_active" ON "onboarding_public_codes" USING btree ("tenant_id","scheme_id") WHERE "onboarding_public_codes"."purpose" = 'add_pending' AND "onboarding_public_codes"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "onboarding_public_code_list" ON "onboarding_public_codes" USING btree ("tenant_id","purpose","issued_at","id");--> statement-breakpoint
SELECT enable_tenant_isolation('onboarding_add_schemes');--> statement-breakpoint
SELECT enable_tenant_isolation('onboarding_add_scheme_fields');--> statement-breakpoint
SELECT enable_tenant_isolation('onboarding_public_codes');--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON onboarding_add_schemes, onboarding_public_codes TO app_user;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON onboarding_add_scheme_fields TO app_user;
