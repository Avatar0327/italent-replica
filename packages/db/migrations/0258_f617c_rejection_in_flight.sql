CREATE TABLE "command_rejections_in_flight" (
	"tenant_id" uuid NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"command_id" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "command_rejections_in_flight_pk" PRIMARY KEY("tenant_id","actor_user_id","command_id")
);
--> statement-breakpoint
ALTER TABLE "command_rejections_in_flight" ADD CONSTRAINT "command_rejections_in_flight_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
SELECT enable_tenant_isolation('command_rejections_in_flight');
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON command_rejections_in_flight TO app_user;
