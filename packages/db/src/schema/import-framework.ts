// F-645 §9.3：新 kind 共用的暂存、执行结果和审计关联。离职仍使用 exit_import_rows。
import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { exitImportBatches } from './exit-import.js';

const sheetKey = () => ({
  tenantId: uuid('tenant_id').notNull(),
  batchId: uuid('batch_id').notNull(),
  sheet: text('sheet').notNull(),
});

export const importSheetChunks = pgTable(
  'import_sheet_chunks',
  {
    ...sheetKey(),
    chunkNo: integer('chunk_no').notNull(),
    // 到期仅清空原始数据，保留块行数。
    rows: jsonb('rows'),
    rowCount: integer('row_count').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.batchId, t.sheet, t.chunkNo] }),
    foreignKey({
      name: 'import_sheet_chunks_batch_fk',
      columns: [t.tenantId, t.batchId],
      foreignColumns: [exitImportBatches.tenantId, exitImportBatches.id],
    }),
    check('import_sheet_chunks_number', sql`${t.chunkNo} >= 1 AND ${t.rowCount} >= 1`),
    check('import_sheet_chunks_length', sql`${t.rows} IS NULL OR jsonb_array_length(${t.rows}) = ${t.rowCount}`),
  ],
);

export const importRowResults = pgTable(
  'import_row_results',
  {
    ...sheetKey(),
    rowNo: integer('row_no').notNull(),
    sourceCode: text('source_code'),
    rowHash: text('row_hash'),
    resolvedRefsHash: text('resolved_refs_hash'),
    stage: text('stage'),
    blockNo: integer('block_no'),
    status: text('status').notNull().default('pending'),
    conflictKind: text('conflict_kind'),
    decision: text('decision'),
    decidedBy: uuid('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    targetId: uuid('target_id'),
    targetRevision: integer('target_revision'),
    targetFingerprint: text('target_fingerprint'),
    unitKey: text('unit_key'),
    rollbackCause: text('rollback_cause'),
    gateClass: text('gate_class'),
    gateSource: text('gate_source'),
    causeRowNo: integer('cause_row_no'),
    // §8.0 仅存事实，披露规则由读取方按当前权限投影。
    errors: jsonb('errors')
      .$type<{ column: string | null; reason: string }[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.batchId, t.sheet, t.rowNo] }),
    foreignKey({
      name: 'import_row_results_batch_fk',
      columns: [t.tenantId, t.batchId],
      foreignColumns: [exitImportBatches.tenantId, exitImportBatches.id],
    }),
    check('import_row_results_row_no', sql`${t.rowNo} >= 1 AND ${t.causeRowNo} >= 1`),
    check(
      'import_row_results_status',
      sql`${t.status} IN ('pending','succeeded','overwritten','skipped','already_done','failed',
        'not_executed','succeeded_with_warning')`,
    ),
    check(
      'import_row_results_decision',
      sql`${t.decision} IS NULL OR (${t.conflictKind} IS NOT NULL AND ${t.decision} IN ('skip','overwrite'))`,
    ),
    check('import_row_results_rollback', sql`${t.rollbackCause} IN ('DATA','SYSTEM')`),
    check('import_row_results_gate_class', sql`${t.gateClass} IN ('transfer','regularization')`),
    check(
      'import_row_results_gate_source',
      sql`${t.gateSource} IN ('transfer_request','regularization_request',
        'probation_assessment','regularization_assessment')`,
    ),
    check('import_row_results_errors', sql`jsonb_typeof(${t.errors}) = 'array'`),
    index('import_row_results_status_idx').on(t.tenantId, t.batchId, t.status),
    index('import_row_results_target_idx').on(t.tenantId, t.targetId),
  ],
);

export const importAuditLinks = pgTable(
  'import_audit_links',
  {
    ...sheetKey(),
    rowNo: integer('row_no').notNull(),
    seq: integer('seq').notNull(),
    auditEventId: uuid('audit_event_id').notNull(),
    targetType: text('target_type').notNull(),
    targetId: uuid('target_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.batchId, t.sheet, t.rowNo, t.seq] }),
    foreignKey({
      name: 'import_audit_links_batch_fk',
      columns: [t.tenantId, t.batchId],
      foreignColumns: [exitImportBatches.tenantId, exitImportBatches.id],
    }),
    check('import_audit_links_row_no', sql`${t.rowNo} >= 1`),
  ],
);
