CREATE TABLE "employee_import_mappings" (
	"tenant_id" uuid NOT NULL,
	"source_code" text NOT NULL,
	"employee_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employee_import_mappings_tenant_id_source_code_pk" PRIMARY KEY("tenant_id","source_code"),
	CONSTRAINT "employee_import_mappings_employee" UNIQUE("tenant_id","employee_id")
);
--> statement-breakpoint
ALTER TABLE "employee_import_mappings" ADD CONSTRAINT "employee_import_mappings_employee_fk"
  FOREIGN KEY ("tenant_id","employee_id")
  REFERENCES "public"."employment_employees"("tenant_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "employee_import_mappings" ADD CONSTRAINT "employee_import_mappings_batch_fk"
  FOREIGN KEY ("tenant_id","batch_id")
  REFERENCES "public"."exit_import_batches"("tenant_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
-- F-645 §4、§8.4：租户隔离，映射只允许首次插入。
SELECT enable_tenant_isolation('employee_import_mappings');
--> statement-breakpoint
GRANT SELECT, INSERT ON employee_import_mappings TO app_user;
