CREATE TABLE "import_audit_links" (
	"tenant_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"sheet" text NOT NULL,
	"row_no" integer NOT NULL,
	"seq" integer NOT NULL,
	"audit_event_id" uuid NOT NULL,
	"target_type" text NOT NULL,
	"target_id" uuid NOT NULL,
	CONSTRAINT "import_audit_links_tenant_id_batch_id_sheet_row_no_seq_pk" PRIMARY KEY("tenant_id","batch_id","sheet","row_no","seq"),
	CONSTRAINT "import_audit_links_row_no" CHECK ("import_audit_links"."row_no" >= 1)
);
--> statement-breakpoint
CREATE TABLE "import_row_results" (
	"tenant_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"sheet" text NOT NULL,
	"row_no" integer NOT NULL,
	"source_code" text,
	"row_hash" text,
	"resolved_refs_hash" text,
	"stage" text,
	"block_no" integer,
	"status" text DEFAULT 'pending' NOT NULL,
	"conflict_kind" text,
	"decision" text,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"target_id" uuid,
	"target_revision" integer,
	"target_fingerprint" text,
	"unit_key" text,
	"rollback_cause" text,
	"gate_class" text,
	"gate_source" text,
	"cause_row_no" integer,
	"errors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "import_row_results_tenant_id_batch_id_sheet_row_no_pk" PRIMARY KEY("tenant_id","batch_id","sheet","row_no"),
	CONSTRAINT "import_row_results_row_no" CHECK ("import_row_results"."row_no" >= 1 AND "import_row_results"."cause_row_no" >= 1),
	CONSTRAINT "import_row_results_status" CHECK ("import_row_results"."status" IN ('pending','succeeded','overwritten','skipped','already_done','failed',
        'not_executed','succeeded_with_warning')),
	CONSTRAINT "import_row_results_decision" CHECK ("import_row_results"."decision" IS NULL OR ("import_row_results"."conflict_kind" IS NOT NULL AND "import_row_results"."decision" IN ('skip','overwrite'))),
	CONSTRAINT "import_row_results_rollback" CHECK ("import_row_results"."rollback_cause" IN ('DATA','SYSTEM')),
	CONSTRAINT "import_row_results_gate_class" CHECK ("import_row_results"."gate_class" IN ('transfer','regularization')),
	CONSTRAINT "import_row_results_gate_source" CHECK ("import_row_results"."gate_source" IN ('transfer_request','regularization_request',
        'probation_assessment','regularization_assessment')),
	CONSTRAINT "import_row_results_errors" CHECK (jsonb_typeof("import_row_results"."errors") = 'array')
);
--> statement-breakpoint
CREATE TABLE "import_sheet_chunks" (
	"tenant_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"sheet" text NOT NULL,
	"chunk_no" integer NOT NULL,
	"rows" jsonb,
	"row_count" integer NOT NULL,
	CONSTRAINT "import_sheet_chunks_tenant_id_batch_id_sheet_chunk_no_pk" PRIMARY KEY("tenant_id","batch_id","sheet","chunk_no"),
	CONSTRAINT "import_sheet_chunks_number" CHECK ("import_sheet_chunks"."chunk_no" >= 1 AND "import_sheet_chunks"."row_count" >= 1),
	CONSTRAINT "import_sheet_chunks_length" CHECK ("import_sheet_chunks"."rows" IS NULL OR jsonb_array_length("import_sheet_chunks"."rows") = "import_sheet_chunks"."row_count")
);
--> statement-breakpoint
ALTER TABLE "exit_import_batches" DROP CONSTRAINT "exit_import_batches_status";--> statement-breakpoint
ALTER TABLE "exit_import_batches" DROP CONSTRAINT "exit_import_batches_total";--> statement-breakpoint
ALTER TABLE "exit_import_batches" DROP CONSTRAINT "exit_import_batches_expires";--> statement-breakpoint
ALTER TABLE "exit_import_batches" ADD COLUMN "kind" text DEFAULT 'exit' NOT NULL;--> statement-breakpoint
ALTER TABLE "exit_import_batches" ADD COLUMN "resume_of" uuid;--> statement-breakpoint
ALTER TABLE "exit_import_batches" ADD COLUMN "file_hash" text;--> statement-breakpoint
ALTER TABLE "exit_import_batches" ADD COLUMN "sheet_manifest" jsonb;--> statement-breakpoint
ALTER TABLE "exit_import_batches" ADD COLUMN "precheck_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "exit_import_batches" ADD COLUMN "conflict_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "exit_import_batches" ADD COLUMN "skipped_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "exit_import_batches" ADD COLUMN "overwritten_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "exit_import_batches" ADD COLUMN "stopped_at_stage" text;--> statement-breakpoint
ALTER TABLE "import_audit_links" ADD CONSTRAINT "import_audit_links_batch_fk" FOREIGN KEY ("tenant_id","batch_id") REFERENCES "public"."exit_import_batches"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_row_results" ADD CONSTRAINT "import_row_results_batch_fk" FOREIGN KEY ("tenant_id","batch_id") REFERENCES "public"."exit_import_batches"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "import_sheet_chunks" ADD CONSTRAINT "import_sheet_chunks_batch_fk" FOREIGN KEY ("tenant_id","batch_id") REFERENCES "public"."exit_import_batches"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "import_row_results_status_idx" ON "import_row_results" USING btree ("tenant_id","batch_id","status");--> statement-breakpoint
CREATE INDEX "import_row_results_target_idx" ON "import_row_results" USING btree ("tenant_id","target_id");--> statement-breakpoint
ALTER TABLE "exit_import_batches" ADD CONSTRAINT "exit_import_batches_resume_fk" FOREIGN KEY ("tenant_id","resume_of") REFERENCES "public"."exit_import_batches"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "exit_import_batches_active_tenant" ON "exit_import_batches" USING btree ("tenant_id") WHERE "exit_import_batches"."kind" = 'tenant' AND "exit_import_batches"."status" IN ('uploading','prechecking','prechecked','queued','running');--> statement-breakpoint
ALTER TABLE "exit_import_batches" ADD CONSTRAINT "exit_import_batches_kind" CHECK ("exit_import_batches"."kind" IN ('exit','onboard','assignment','tenant'));--> statement-breakpoint
ALTER TABLE "exit_import_batches" ADD CONSTRAINT "exit_import_batches_import_counts" CHECK ("exit_import_batches"."conflict_count" >= 0 AND "exit_import_batches"."skipped_count" >= 0 AND "exit_import_batches"."overwritten_count" >= 0);--> statement-breakpoint
ALTER TABLE "exit_import_batches" ADD CONSTRAINT "exit_import_batches_status" CHECK ("exit_import_batches"."status" IN ('uploading','prechecking','prechecked','queued','running',
        'completed','failed','stopped','expired'));--> statement-breakpoint
ALTER TABLE "exit_import_batches" ADD CONSTRAINT "exit_import_batches_total" CHECK ("exit_import_batches"."total" BETWEEN CASE WHEN "exit_import_batches"."status" IN ('uploading','expired') THEN 0 ELSE 1 END
        AND CASE WHEN "exit_import_batches"."kind" = 'tenant' THEN 20000 ELSE 1000 END);--> statement-breakpoint
ALTER TABLE "exit_import_batches" ADD CONSTRAINT "exit_import_batches_expires" CHECK ("exit_import_batches"."expires_at" IS NULL OR "exit_import_batches"."status" IN ('completed','failed','stopped','expired'));
--> statement-breakpoint
-- F-645 §8.4：统一启用 FORCE RLS 和租户策略。审计关联仅追加，暂存块和行结果需更新。
SELECT enable_tenant_isolation('import_sheet_chunks');
--> statement-breakpoint
SELECT enable_tenant_isolation('import_row_results');
--> statement-breakpoint
SELECT enable_tenant_isolation('import_audit_links');
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON import_sheet_chunks, import_row_results TO app_user;
--> statement-breakpoint
GRANT SELECT, INSERT ON import_audit_links TO app_user;
