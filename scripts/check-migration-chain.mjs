// F-591：迁移目录完整性检查（命令行 + 守卫测试共用，不碰数据库）。
//   node scripts/check-migration-chain.mjs [迁移目录，默认 packages/db/migrations]
// 1. 每个迁移 SQL 都有 journal 条目，每个 journal 条目都有 SQL；
// 2. 每个 journal 条目都有 meta/NNNN_snapshot.json，且 prevId 链连续（第 i 条的 prevId = 第 i-1 条快照的 id）。
// 失败信息写明缺哪个文件 / 哪处 prevId 断链（文件名与期望 / 实际 id）。
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 历史遗留：这两条是手写迁移，当时没生成快照文件；drizzle 的 prevId 链直接跳过它们
 * （0010 的 prevId 指 0008 的 id、0016 的 prevId 指 0014 的 id）。其余迁移缺快照一律判红。
 */
export const KNOWN_NO_SNAPSHOT = ['0009_org_versioned_code', '0015_employment_outbox_payload_version'];

const pad4 = (idx) => String(idx).padStart(4, '0');

/** 返回问题清单（空 = 完整）。 */
export function checkMigrationChain(dir) {
  const problems = [];
  const journal = JSON.parse(readFileSync(path.join(dir, 'meta/_journal.json'), 'utf8'));
  const tags = new Set(journal.entries.map((e) => e.tag));
  const sqlFiles = readdirSync(dir).filter((f) => f.endsWith('.sql'));
  for (const file of sqlFiles.sort())
    if (!tags.has(file.slice(0, -4)))
      problems.push(`${file} 没有对应的 journal 条目（meta/_journal.json 缺 ${file.slice(0, -4)}）`);
  let prev;
  for (const { idx, tag } of journal.entries) {
    if (!sqlFiles.includes(`${tag}.sql`)) problems.push(`journal 条目 ${tag} 没有对应的 SQL 文件 ${tag}.sql`);
    const file = `meta/${pad4(idx)}_snapshot.json`;
    if (!existsSync(path.join(dir, file))) {
      if (!KNOWN_NO_SNAPSHOT.includes(tag)) {
        problems.push(`journal 条目 ${tag} 缺少 ${file}`);
        prev = undefined;
      }
      continue;
    }
    const snapshot = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
    if (prev && snapshot.prevId !== prev.snapshot.id)
      problems.push(`${file} 的 prevId 断链：期望 ${prev.snapshot.id}（${prev.file} 的 id），实际 ${snapshot.prevId}`);
    prev = { file, snapshot };
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const dir = path.resolve(process.argv[2] ?? path.join(root, 'packages/db/migrations'));
  const problems = checkMigrationChain(dir);
  if (problems.length) {
    console.error(`迁移目录不完整（${problems.length} 处）：\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }
  console.log('迁移目录完整：每个 SQL 都有 journal 条目，snapshot prevId 链连续。');
}
