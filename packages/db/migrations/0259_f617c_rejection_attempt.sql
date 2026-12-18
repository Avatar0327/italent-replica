ALTER TABLE "command_rejections_in_flight" ADD COLUMN "attempt_id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "command_rejections_in_flight" DROP CONSTRAINT "command_rejections_in_flight_pk";
--> statement-breakpoint
ALTER TABLE "command_rejections_in_flight" ADD CONSTRAINT "command_rejections_in_flight_pk" PRIMARY KEY("tenant_id","actor_user_id","command_id","attempt_id");