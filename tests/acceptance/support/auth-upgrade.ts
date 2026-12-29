import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrationsFolder, type DbHandle } from '@italent/db';

// DEC-1559：逐字比较函数定义时，升级只走到被测迁移。与 migrateBefore 一样按标签后缀定位。
export async function migrateThrough(migrate: DbHandle['migrate'], suffix: string) {
  const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta', '_journal.json'), 'utf8')) as {
    entries: { tag: string }[];
  };
  const end = journal.entries.findIndex(({ tag }) => tag.endsWith(suffix));
  if (end < 0) throw new Error(`没有标签以 ${suffix} 结尾的迁移`);
  const entries = journal.entries.slice(0, end + 1);
  const folder = mkdtempSync(join(tmpdir(), 'italent-auth-upgrade-'));
  try {
    mkdirSync(join(folder, 'meta'));
    writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
    for (const { tag } of entries) copyFileSync(join(migrationsFolder, `${tag}.sql`), join(folder, `${tag}.sql`));
    await migrate(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
