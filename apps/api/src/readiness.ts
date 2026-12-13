import { type Db, migrationsFolder, sql } from '@italent/db';
import { readMigrationFiles } from 'drizzle-orm/migrator';

// 只缓存随发布包固定的版本。早期迁移的时间戳不严格递增，两边都按时间排序。
let expected: { stamp: string; hash: string }[] | undefined;

async function migrationsMatch(db: Db): Promise<boolean> {
  const versions = (expected ??= readMigrationFiles({ migrationsFolder })
    .sort((a, b) => a.folderMillis - b.folderMillis)
    .map(({ folderMillis, hash }) => ({ stamp: String(folderMillis), hash })));
  if (!versions.length) return false;
  const applied = await db
    .select({ stamp: sql<string>`created_at::text`, hash: sql<string>`hash` })
    .from(sql`drizzle.__drizzle_migrations`)
    .orderBy(sql`created_at`)
    .limit(versions.length + 1);
  return (
    applied.length === versions.length &&
    applied.every((row, i) => row.stamp === versions[i]!.stamp && row.hash === versions[i]!.hash)
  );
}

/** 同一应用共用在途查询。超时后保持未就绪，直到查询结束，避免连接故障耗尽连接池。 */
export function readinessProbe(db?: Db) {
  let pending: Promise<boolean> | undefined;
  return () => {
    if (!db) return false;
    return (pending ??= new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 3000);
      void migrationsMatch(db)
        .then(resolve, () => resolve(false))
        .finally(() => {
          clearTimeout(timer);
          pending = undefined;
        });
    }));
  };
}
