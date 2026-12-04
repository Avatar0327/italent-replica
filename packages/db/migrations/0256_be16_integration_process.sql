CREATE TABLE "onboarding_integration_process_bindings" (
	"tenant_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"launch_no" integer NOT NULL,
	"approval_type" text NOT NULL,
	"business_type" text NOT NULL,
	"business_id" uuid NOT NULL,
	"approval_instance_id" uuid NOT NULL,
	"approval_receipt_revision" integer,
	"approval_receipt_result" text,
	CONSTRAINT "onboarding_process_binding_pk" PRIMARY KEY("tenant_id","task_id","launch_no"),
	CONSTRAINT "onboarding_process_binding_instance" UNIQUE("tenant_id","approval_instance_id"),
	CONSTRAINT "onboarding_process_binding_business" UNIQUE("tenant_id","business_type","business_id"),
	CONSTRAINT "onboarding_process_binding_launch" CHECK ("onboarding_integration_process_bindings"."launch_no" > 0),
	CONSTRAINT "onboarding_process_binding_receipt" CHECK (("onboarding_integration_process_bindings"."approval_receipt_revision" IS NULL) = ("onboarding_integration_process_bindings"."approval_receipt_result" IS NULL)
        AND ("onboarding_integration_process_bindings"."approval_receipt_revision" IS NULL OR "onboarding_integration_process_bindings"."approval_receipt_revision" > 0)
        AND ("onboarding_integration_process_bindings"."approval_receipt_result" IS NULL OR "onboarding_integration_process_bindings"."approval_receipt_result" IN ('completed', 'discarded')))
);
--> statement-breakpoint
ALTER TABLE "onboarding_integration_task_pool" DROP CONSTRAINT "onboarding_integration_pool_action";--> statement-breakpoint
ALTER TABLE "onboarding_integration_task_pool" ADD COLUMN "process_approval_type" text;--> statement-breakpoint
ALTER TABLE "onboarding_integration_process_bindings" ADD CONSTRAINT "onboarding_process_binding_task_fk" FOREIGN KEY ("tenant_id","task_id") REFERENCES "public"."onboarding_integration_tasks"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_integration_process_bindings" ADD CONSTRAINT "onboarding_process_binding_instance_fk" FOREIGN KEY ("tenant_id","approval_instance_id") REFERENCES "public"."approval_instances"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_integration_task_pool" ADD CONSTRAINT "onboarding_integration_pool_action" CHECK (("onboarding_integration_task_pool"."category" = 'probation_assessment'
        AND "onboarding_integration_task_pool"."assessment_type" IS NOT NULL AND "onboarding_integration_task_pool"."assessment_type" IN ('probation', 'regularization')
        AND "onboarding_integration_task_pool"."assessment_name" IS NOT NULL AND char_length(btrim("onboarding_integration_task_pool"."assessment_name")) BETWEEN 1 AND 100
        AND "onboarding_integration_task_pool"."form_fields" IS NULL AND "onboarding_integration_task_pool"."process_approval_type" IS NULL)
        OR ("onboarding_integration_task_pool"."category" <> 'probation_assessment' AND "onboarding_integration_task_pool"."assessment_type" IS NULL AND "onboarding_integration_task_pool"."assessment_name" IS NULL
        AND (("onboarding_integration_task_pool"."form_fields" IS NOT NULL AND jsonb_typeof("onboarding_integration_task_pool"."form_fields") = 'array'
          AND "onboarding_integration_task_pool"."process_approval_type" IS NULL)
        OR ("onboarding_integration_task_pool"."form_fields" IS NULL AND "onboarding_integration_task_pool"."process_approval_type" IS NOT NULL
          AND char_length(btrim("onboarding_integration_task_pool"."process_approval_type")) > 0))));--> statement-breakpoint

SELECT enable_tenant_isolation('onboarding_integration_process_bindings');
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON onboarding_integration_process_bindings TO app_user;
