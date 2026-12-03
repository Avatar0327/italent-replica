CREATE TABLE "employment_propagation_commands" (
	"tenant_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigint DEFAULT nextval('employment_origin_seq') NOT NULL,
	"employee_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"trigger" text NOT NULL,
	"source_business_id" uuid NOT NULL,
	"source_version_no" integer NOT NULL,
	"source_record_id" uuid,
	"source_point_date" date NOT NULL,
	"source_point_order" integer NOT NULL,
	"until_date" date,
	"until_order" integer,
	"changes" jsonb NOT NULL,
	"config" jsonb NOT NULL,
	"target_count" integer NOT NULL,
	"command_id" text,
	"actor_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employment_propagation_commands_kind_check" CHECK ("employment_propagation_commands"."kind" IN ('forward-update', 'status-propagate')),
	CONSTRAINT "employment_propagation_commands_trigger_check" CHECK ("employment_propagation_commands"."trigger" IN ('record-edit', 'materialize', 'import', 'rehire-seniority', 'late-execution', 'regularization', 'entry-completion', 'probation-adjustment')),
	CONSTRAINT "employment_propagation_commands_target_count_check" CHECK ("employment_propagation_commands"."target_count" >= 0),
	CONSTRAINT "employment_propagation_commands_until_check" CHECK (("employment_propagation_commands"."until_date" IS NULL) = ("employment_propagation_commands"."until_order" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "employment_propagation_commands" ADD CONSTRAINT "employment_propagation_commands_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employment_propagation_commands" ADD CONSTRAINT "employment_propagation_commands_business_fk" FOREIGN KEY ("tenant_id","employee_id","source_business_id") REFERENCES "public"."employment_business_objects"("tenant_id","employee_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employment_propagation_commands" ADD CONSTRAINT "employment_propagation_commands_version_fk" FOREIGN KEY ("tenant_id","source_business_id","source_version_no") REFERENCES "public"."employment_payload_versions"("tenant_id","business_id","version_no") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employment_propagation_commands" ADD CONSTRAINT "employment_propagation_commands_record_fk" FOREIGN KEY ("tenant_id","employee_id","source_record_id") REFERENCES "public"."employment_records"("tenant_id","employee_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "employment_propagation_commands_employee_seq" ON "employment_propagation_commands" USING btree ("tenant_id","employee_id","seq");
--> statement-breakpoint
SELECT enable_tenant_isolation('employment_propagation_commands');
--> statement-breakpoint
GRANT SELECT, INSERT ON employment_propagation_commands TO app_user;
--> statement-breakpoint
CREATE TRIGGER employment_propagation_commands_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON employment_propagation_commands
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_audit_mutation();
