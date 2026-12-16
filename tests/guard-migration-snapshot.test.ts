/**
 * CI 守卫（AGENTS.md §1 迁移规则）：手写迁移不能让 drizzle 元数据与真实库结构脱节。
 * 1. 用 drizzle-kit 按最新快照在临时 schema 里重建每个已登记的命名空间，与跑完全部迁移的结构逐项比对
 *    列（类型、可空、默认值）、主键 / 唯一 / 外键 / 检查约束定义、索引定义——两边都由 PostgreSQL
 *    规范化输出，名字相同但定义不同也能查出；否则下次 db:generate 会重复建、错改或删不存在的对象；
 * 2. journal 的 when 必须严格递增，否则 drizzle 迁移器会跳过时间戳倒挂的迁移。
 * 快照不含的对象不在本守卫范围：RLS 启用与策略表达式由 guard-rls 守卫；EXCLUDE 约束、触发器、
 * 函数、授权只存在于手写迁移，靠各模块的行为测试覆盖。
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { migrationsFolder, sql, type Tx } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { type DrizzleSnapshotJSON, generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { describe, expect, it, vi } from 'vitest';

// F-501：本文件每条库结构比对要在事务里重建整套影子 schema，PGlite 在高负载 / CI 分片下越过全局 30 秒；
// 文件级放宽到 120 秒（已知最大 30.5 秒 × 4，只作用于本文件，不动全局上限）。
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const testDb = useTestDb();
const metaDir = join(migrationsFolder, 'meta');
const SNAPSHOT_SCHEMA = 'guard_snapshot';

/**
 * 历史遗留：0013 的 when 早于 0012。改写历史 when 会让停在 0013 的库重跑非幂等迁移，
 * 而已跳过 0013 的库照样补不上（PR #36 Codex 复审），故保持原值；其余迁移不得再倒挂。
 */
const KNOWN_INVERTED = ['0013_employment_rls_timeline'];

function rowsOf<T>(result: unknown): T[] {
  // postgres-js 直接返回数组，PGlite 返回 { rows }
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

function latestSnapshot(): DrizzleSnapshotJSON {
  const files = readdirSync(metaDir)
    .filter((f) => f.endsWith('_snapshot.json'))
    .sort();
  return JSON.parse(readFileSync(join(metaDir, files.at(-1) as string), 'utf8'));
}

/** Drizzle 快照只登记唯一键；延迟属性由手写迁移声明补入期望 schema，不读取实际库来推导期望。 */
function deferredUniqueStatements(statements: string[]): string[] {
  const declarations = readdirSync(migrationsFolder)
    .filter((file) => file.endsWith('.sql'))
    .flatMap((file) => [
      ...readFileSync(join(migrationsFolder, file), 'utf8').matchAll(
        /ADD CONSTRAINT\s+"?(\w+)"?\s+UNIQUE\s*\([^)]*\)\s+(DEFERRABLE(?:\s+INITIALLY\s+(?:DEFERRED|IMMEDIATE))?)/g,
      ),
    ]);
  return statements.map((statement) => {
    for (const declaration of declarations) {
      const constraint = new RegExp(`CONSTRAINT "${declaration[1]}" UNIQUE(?: NULLS NOT DISTINCT)?\\([^)]*\\)`, 'g');
      statement = statement.replace(constraint, `$& ${declaration[2]!.replace(/\s+/g, ' ')}`);
    }
    return statement;
  });
}

/** 某个 schema 下全部表的结构，按 PostgreSQL 规范化文本输出；EXCLUDE 约束及其索引不在快照里，不计入。 */
async function structureOf(tx: Tx, schema: string, shared = 'public'): Promise<string[]> {
  // 比对侧优先解析各自的 public 表，默认值引用的原始函数仍从 public 解析。
  await tx.execute(sql`SET LOCAL search_path = ${sql.identifier(schema)}, ${sql.identifier(shared)}, public`);
  const rows = rowsOf<{ o: string }>(
    await tx.execute(sql`
      SELECT 'column ' || c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
             || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
             || COALESCE(' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid), '') AS "o"
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
      UNION ALL
      SELECT 'constraint ' || c.relname || ' ' || k.conname || ' ' || pg_get_constraintdef(k.oid)
        FROM pg_constraint k
        JOIN pg_class c ON c.oid = k.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ${schema} AND k.contype IN ('p', 'u', 'f', 'c')
      UNION ALL
      SELECT 'index ' || i.tablename || ' ' || i.indexname || ' '
             || regexp_replace(i.indexdef, ' INDEX \\S+ ON \\S+ USING ', ' USING ')
        FROM pg_indexes i
       WHERE i.schemaname = ${schema}
         AND NOT EXISTS (
           SELECT 1 FROM pg_constraint x JOIN pg_namespace n ON n.oid = x.connamespace
            WHERE n.nspname = ${schema} AND x.contype = 'x' AND x.conname = i.indexname
         )`),
  );
  return rows.map((r) => r.o).sort();
}

const layout = latestSnapshot();
const shadowSchemas = Object.keys(layout.schemas).map((name, index) => ({
  name,
  shadow: `${SNAPSHOT_SCHEMA}_${index}`,
}));

let expected: Promise<string[]> | undefined;
/** 最新快照对应的建表语句（F-501：快照文件在进程内不变，几条用例共用一份，不重复生成）。 */
function expectedStatements(): Promise<string[]> {
  return (expected ??= generateMigration(generateDrizzleJson({}), layout).then(deferredUniqueStatements));
}

function moveToShadow(statement: string) {
  let result = statement.replaceAll('"public".', `"${SNAPSHOT_SCHEMA}".`);
  for (const { name, shadow } of shadowSchemas) {
    result = result
      .replaceAll(`"${name}".`, `"${shadow}".`)
      .replace(`CREATE SCHEMA "${name}"`, `CREATE SCHEMA "${shadow}"`);
  }
  return result;
}

/** 在一个事务里比对后整体回滚；mutate 用于证明守卫本身有效。 */
async function structureDiff(mutate?: (tx: Tx) => Promise<void>) {
  const statements = await expectedStatements();
  return testDb()
    .db.transaction(async (tx) => {
      await mutate?.(tx);
      await tx.execute(sql`CREATE SCHEMA ${sql.identifier(SNAPSHOT_SCHEMA)}`);
      // 快照建表引用的函数（如 is_valid_iana_timezone）仍在 public，按 search_path 解析。
      await tx.execute(sql`SET LOCAL search_path = ${sql.identifier(SNAPSHOT_SCHEMA)}, public`);
      for (const statement of statements) await tx.execute(sql.raw(moveToShadow(statement)));

      const onlyInDatabase: string[] = [];
      const onlyInSnapshot: string[] = [];
      for (const { name, shadow } of [{ name: 'public', shadow: SNAPSHOT_SCHEMA }, ...shadowSchemas]) {
        const database = await structureOf(tx, name);
        const snapshot = await structureOf(tx, shadow, SNAPSHOT_SCHEMA);
        onlyInDatabase.push(...database.filter((row) => !snapshot.includes(row)));
        onlyInSnapshot.push(...snapshot.filter((row) => !database.includes(row)));
      }
      throw Object.assign(new Error('rollback'), { diff: { onlyInDatabase, onlyInSnapshot } });
    })
    .catch((e: { diff?: { onlyInDatabase: string[]; onlyInSnapshot: string[] } }) => {
      if (!e.diff) throw e;
      return e.diff;
    });
}

describe('守卫：迁移后的库结构与 drizzle 最新快照一致', () => {
  it('列、约束、索引的定义逐项一致', async () => {
    expect(await structureDiff()).toEqual({ onlyInDatabase: [], onlyInSnapshot: [] });
  });

  it('守卫本身有效：名字不变、只改定义也会被查出来', async () => {
    const diff = await structureDiff(async (tx) => {
      await tx.execute(sql`ALTER TABLE tenants ALTER COLUMN name DROP NOT NULL`);
      await tx.execute(sql`CREATE INDEX guard_canary ON tenants (name)`);
    });
    expect(diff.onlyInDatabase).toEqual([
      'column tenants.name text',
      'index tenants guard_canary CREATE USING btree (name)',
    ]);
    expect(diff.onlyInSnapshot).toEqual(['column tenants.name text NOT NULL']);
  });

  it('F-648 私有 schema 的差异参与比对，和 public 一起回滚', async () => {
    const diff = await structureDiff(async (tx) => {
      await tx.execute(sql`CREATE INDEX guard_private_canary ON f648_relation.objects (object_id)`);
    });
    expect(diff.onlyInDatabase).toEqual(['index objects guard_private_canary CREATE USING btree (object_id)']);
    expect(diff.onlyInSnapshot).toEqual([]);
  });

  it('journal 的 when 严格递增（已知历史例外除外）', () => {
    const { entries } = JSON.parse(readFileSync(join(metaDir, '_journal.json'), 'utf8')) as {
      entries: { tag: string; when: number }[];
    };
    const inverted = entries.filter((e, i) => i > 0 && e.when <= (entries[i - 1] as { when: number }).when);
    expect(inverted.map((e) => e.tag)).toEqual(KNOWN_INVERTED);
  });

  it('每个迁移 SQL 都有 journal 条目、snapshot prevId 链连续（F-591；夹具见 guard-migration-chain.test.ts）', () => {
    const run = spawnSync(process.execPath, ['scripts/check-migration-chain.mjs'], {
      cwd: join(migrationsFolder, '../../..'),
      encoding: 'utf8',
    });
    expect(`${run.stdout}${run.stderr}`).toContain('迁移目录完整');
    expect(run.status).toBe(0);
  });

  it('守卫本身有效：排序唯一约束的延迟属性被改坏也会被查出来', async () => {
    const diff = await structureDiff(async (tx) => {
      await tx.execute(sql`ALTER TABLE succession_risk_levels DROP CONSTRAINT succession_risk_levels_order`);
      await tx.execute(sql`ALTER TABLE succession_risk_levels ADD CONSTRAINT succession_risk_levels_order
        UNIQUE (tenant_id, display_order) NOT DEFERRABLE`);
    });
    const constraint =
      'constraint succession_risk_levels succession_risk_levels_order UNIQUE (tenant_id, display_order)';
    expect(diff.onlyInDatabase.filter((row) => row.startsWith('constraint succession_risk_levels '))).toEqual([
      constraint,
    ]);
    expect(diff.onlyInSnapshot.filter((row) => row.startsWith('constraint succession_risk_levels '))).toEqual([
      `${constraint} DEFERRABLE INITIALLY DEFERRED`,
    ]);
  });
});
