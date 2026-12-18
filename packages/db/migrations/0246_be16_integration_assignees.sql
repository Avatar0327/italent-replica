CREATE TABLE "onboarding_integration_assignees" (
	"tenant_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "onboarding_integration_assignees_pk" PRIMARY KEY("tenant_id","task_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "onboarding_integration_assignees" ADD CONSTRAINT "onboarding_integration_assignees_task_fk" FOREIGN KEY ("tenant_id","task_id") REFERENCES "public"."onboarding_integration_tasks"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_integration_assignees" ADD CONSTRAINT "onboarding_integration_assignees_member_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."tenant_memberships"("tenant_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "onboarding_integration_assignees_inbox" ON "onboarding_integration_assignees" USING btree ("tenant_id","user_id","task_id") WHERE "onboarding_integration_assignees"."active";
--> statement-breakpoint
SELECT enable_tenant_isolation('onboarding_integration_assignees');
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON onboarding_integration_assignees TO app_user;
