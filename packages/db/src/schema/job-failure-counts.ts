import { sql } from 'drizzle-orm';
import { bigint, check, pgTable, primaryKey, text, uuid } from 'drizzle-orm/pg-core';
import { tenants } from './tenancy.js';

export const jobFailureCounts = pgTable(
  'job_failure_counts',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    job: text('job').notNull(),
    count: bigint('count', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.job] }), check('job_failure_counts_valid', sql`${t.count} >= 0`)],
);

// 平台扫描可能在取得租户列表之前失败，单独计数，保持租户表的标准隔离策略。
export const platformJobFailureCounts = pgTable(
  'platform_job_failure_counts',
  { job: text('job').primaryKey(), count: bigint('count', { mode: 'number' }).notNull() },
  (t) => [check('platform_job_failure_counts_valid', sql`${t.count} >= 0`)],
);
