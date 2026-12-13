CREATE TABLE "job_failure_counts" (
	"tenant_id" uuid NOT NULL,
	"job" text NOT NULL,
	"count" bigint NOT NULL,
	CONSTRAINT "job_failure_counts_tenant_id_job_pk" PRIMARY KEY("tenant_id","job"),
	CONSTRAINT "job_failure_counts_valid" CHECK ("job_failure_counts"."count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "platform_job_failure_counts" (
	"job" text PRIMARY KEY NOT NULL,
	"count" bigint NOT NULL,
	CONSTRAINT "platform_job_failure_counts_valid" CHECK ("platform_job_failure_counts"."count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "job_failure_counts" ADD CONSTRAINT "job_failure_counts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
SELECT enable_tenant_isolation('job_failure_counts');
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON job_failure_counts TO app_user;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON platform_job_failure_counts TO app_platform;
