CREATE TABLE "onboarding_add_auth_attempts" (
	"tenant_id" uuid NOT NULL,
	"scheme_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"failures" integer NOT NULL,
	"locked_until" timestamp with time zone,
	CONSTRAINT "onboarding_add_auth_attempts_tenant_id_scheme_id_fingerprint_pk" PRIMARY KEY("tenant_id","scheme_id","fingerprint"),
	CONSTRAINT "onboarding_add_auth_attempt_failures" CHECK ("onboarding_add_auth_attempts"."failures" > 0)
);
--> statement-breakpoint
CREATE TABLE "onboarding_add_challenges" (
	"tenant_id" uuid NOT NULL,
	"scheme_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"code_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"digest" text NOT NULL,
	"policy_version" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"proof_digest" text NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"delivery" text NOT NULL,
	CONSTRAINT "onboarding_add_challenges_tenant_id_digest_pk" PRIMARY KEY("tenant_id","digest"),
	CONSTRAINT "onboarding_add_challenge_delivery" CHECK ("onboarding_add_challenges"."delivery" IN ('unknown','sent','failed'))
);
--> statement-breakpoint
CREATE TABLE "onboarding_add_sessions" (
	"tenant_id" uuid NOT NULL,
	"scheme_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"code_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"digest" text NOT NULL,
	"policy_version" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "onboarding_add_sessions_tenant_id_digest_pk" PRIMARY KEY("tenant_id","digest")
);
--> statement-breakpoint
ALTER TABLE "onboarding_add_auth_attempts" ADD CONSTRAINT "onboarding_add_auth_attempt_scheme_fk" FOREIGN KEY ("tenant_id","scheme_id") REFERENCES "public"."onboarding_add_schemes"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_add_challenges" ADD CONSTRAINT "onboarding_add_challenge_code_fk" FOREIGN KEY ("tenant_id","code_id") REFERENCES "public"."onboarding_public_codes"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_add_challenges" ADD CONSTRAINT "onboarding_add_challenge_scheme_fk" FOREIGN KEY ("tenant_id","scheme_id") REFERENCES "public"."onboarding_add_schemes"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_add_sessions" ADD CONSTRAINT "onboarding_add_session_code_fk" FOREIGN KEY ("tenant_id","code_id") REFERENCES "public"."onboarding_public_codes"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_add_sessions" ADD CONSTRAINT "onboarding_add_session_scheme_fk" FOREIGN KEY ("tenant_id","scheme_id") REFERENCES "public"."onboarding_add_schemes"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "onboarding_add_challenge_tenant_window" ON "onboarding_add_challenges" USING btree ("tenant_id","issued_at");--> statement-breakpoint
CREATE INDEX "onboarding_add_challenge_channel_window" ON "onboarding_add_challenges" USING btree ("tenant_id","scheme_id","fingerprint","issued_at");--> statement-breakpoint
CREATE INDEX "onboarding_add_session_expiry" ON "onboarding_add_sessions" USING btree ("tenant_id","expires_at");
--> statement-breakpoint
SELECT enable_tenant_isolation('onboarding_add_auth_attempts');
--> statement-breakpoint
SELECT enable_tenant_isolation('onboarding_add_challenges');
--> statement-breakpoint
SELECT enable_tenant_isolation('onboarding_add_sessions');
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON onboarding_add_auth_attempts, onboarding_add_challenges TO app_user;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON onboarding_add_sessions TO app_user;
