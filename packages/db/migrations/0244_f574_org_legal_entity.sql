CREATE TABLE "org_legal_entity_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"version_no" integer NOT NULL,
	"previous_version_id" uuid,
	"company_id" uuid NOT NULL,
	"start_date" date NOT NULL,
	"stop_date" date DEFAULT '9999-12-31' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_legal_entity_versions_tenant_id" UNIQUE("tenant_id","id"),
	CONSTRAINT "org_legal_entity_versions_tenant_org_id" UNIQUE("tenant_id","org_id","id"),
	CONSTRAINT "org_legal_entity_versions_tenant_org_version" UNIQUE("tenant_id","org_id","version_no"),
	CONSTRAINT "org_legal_entity_versions_version_positive" CHECK ("org_legal_entity_versions"."version_no" > 0),
	CONSTRAINT "org_legal_entity_versions_dates_valid" CHECK ("org_legal_entity_versions"."stop_date" >= "org_legal_entity_versions"."start_date")
);
--> statement-breakpoint
ALTER TABLE "org_legal_entity_versions" ADD CONSTRAINT "org_legal_entity_versions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_legal_entity_versions" ADD CONSTRAINT "org_legal_entity_versions_org_fk" FOREIGN KEY ("tenant_id","org_id") REFERENCES "public"."org_objects"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_legal_entity_versions" ADD CONSTRAINT "org_legal_entity_versions_previous_fk" FOREIGN KEY ("tenant_id","org_id","previous_version_id") REFERENCES "public"."org_legal_entity_versions"("tenant_id","org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_legal_entity_versions" ADD CONSTRAINT "org_legal_entity_versions_company_fk" FOREIGN KEY ("tenant_id","company_id") REFERENCES "public"."contract_companies"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "org_legal_entity_versions_as_of" ON "org_legal_entity_versions" USING btree ("tenant_id","org_id","start_date","version_no");
--> statement-breakpoint
-- F-574：部门法人归属租户隔离（与 0008 组织表同口径）；版本只允许追加，连接角色也不得覆盖历史。
SELECT enable_tenant_isolation('org_legal_entity_versions');
--> statement-breakpoint
GRANT SELECT, INSERT ON org_legal_entity_versions TO app_user;
--> statement-breakpoint
CREATE TRIGGER org_legal_entity_versions_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON org_legal_entity_versions
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_audit_mutation();
