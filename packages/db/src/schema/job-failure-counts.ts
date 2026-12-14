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
    // 最近一次成功推进的时间槽；failSlot 是最近一次登记失败的槽。两列分开，同槽的成功与失败才互不吞掉
    // （DEC-1300、DEC-1306）：同一（任务、租户、槽）的失败在这一行上原子登记，只计一次
    lastSlot: bigint('last_slot', { mode: 'number' }),
    failSlot: bigint('fail_slot', { mode: 'number' }),
    // 本槽成功清零前的计数：同槽的真实失败晚到时从它接着加 1，不因成功先到而丢掉此前的连续失败（DEC-1310）
    clearedCount: bigint('cleared_count', { mode: 'number' }),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.job] }), check('job_failure_counts_valid', sql`${t.count} >= 0`)],
);

// 平台扫描可能在取得租户列表之前失败，单独计数，保持租户表的标准隔离策略。
export const platformJobFailureCounts = pgTable(
  'platform_job_failure_counts',
  {
    job: text('job').primaryKey(),
    count: bigint('count', { mode: 'number' }).notNull(),
    lastSlot: bigint('last_slot', { mode: 'number' }),
    failSlot: bigint('fail_slot', { mode: 'number' }),
    // 本槽成功清零前的计数：同槽的真实失败晚到时从它接着加 1，不因成功先到而丢掉此前的连续失败（DEC-1310）
    clearedCount: bigint('cleared_count', { mode: 'number' }),
  },
  (t) => [check('platform_job_failure_counts_valid', sql`${t.count} >= 0`)],
);
