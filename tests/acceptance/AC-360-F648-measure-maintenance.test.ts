/**
 * F-648 第 15 轮（DEC-1323）：页数计量窗口内不得有 autovacuum / autoanalyze 插进来。
 * CI 的 PostgreSQL 超级用户分片保持 autovacuum 默认开启：成对的两次计量之间，若后台对租户私有读页表（f648_relation.p_*）、
 * 关系块表等做了统计或清理，后到的一路会多读 pg_statistic（约 5 页），极端时规划器按新统计改走另一种扫描，
 * 两路之差就超过固定的 8 页（第 14 轮 CI：4500 档 39、1501 档 11）。夹具原先只关了两张派生表的 autovacuum。
 * 本文件只守卫“计量前业务表已冻结后台维护”这个条件；页差的阈值守卫在 tests/guard-f648-pressure-thresholds.test.ts。
 * 合成数据，不含真实人员。
 */
import { sql } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { fullAccess, world360 } from './AC-360-support.js';
import { measureExecution } from './support/f648-pressure.js';

const database = useTestDb();

const frozen = (alias: string) => `coalesce(${alias}.reloptions, '{}') @> ARRAY['autovacuum_enabled=false']`;

it.skipIf(testDbMode() !== 'pg')(
  'AC-360-F648-measure：开始页数计量时，业务表与租户私有读页表（含其 TOAST）都已关闭 autovacuum',
  async () => {
    const { db } = database();
    await world360(db, 'f648mm', { access: fullAccess() });
    await measureExecution(db, (origin) => origin.execute(sql`SELECT 1`));
    const raw = await db.execute(
      sql.raw(`
      SELECT n.nspname || '.' || c.relname AS name FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'f648_relation') AND c.relkind = 'r' AND NOT ${frozen('c')}
      UNION ALL
      SELECT 'toast of ' || n.nspname || '.' || c.relname FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_class t ON t.oid = c.reltoastrelid
      WHERE n.nspname IN ('public', 'f648_relation') AND c.relkind = 'r' AND NOT ${frozen('t')}`),
    );
    const open = ((Array.isArray(raw) ? raw : (raw as { rows: unknown[] }).rows) as { name: string }[]).map(
      (r) => r.name,
    );
    expect(open, '仍会被 autovacuum 选中的业务表').toEqual([]);
    const privateTables = await db.execute(sql`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'f648_relation' AND c.relname LIKE 'p\\_%' AND c.relkind = 'r'`);
    expect((privateTables as unknown as unknown[]).length, '至少有一张租户私有读页表在守卫范围内').toBeGreaterThan(0);
  },
  300_000,
);
