import { foreignKey, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { employmentEmployees } from './employment.js';
import { exitImportBatches } from './exit-import.js';

// F-645 §4、DEC-1563④：原系统编码按原文区分大小写，首次写入后保持不变。
export const employeeImportMappings = pgTable(
  'employee_import_mappings',
  {
    tenantId: uuid('tenant_id').notNull(),
    sourceCode: text('source_code').notNull(),
    employeeId: uuid('employee_id').notNull(),
    batchId: uuid('batch_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.sourceCode] }),
    unique('employee_import_mappings_employee').on(t.tenantId, t.employeeId),
    foreignKey({
      name: 'employee_import_mappings_employee_fk',
      columns: [t.tenantId, t.employeeId],
      foreignColumns: [employmentEmployees.tenantId, employmentEmployees.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'employee_import_mappings_batch_fk',
      columns: [t.tenantId, t.batchId],
      foreignColumns: [exitImportBatches.tenantId, exitImportBatches.id],
    }),
  ],
);
