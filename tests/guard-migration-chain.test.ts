/**
 * CI 守卫（F-591）：迁移目录自身的完整性，不依赖数据库。
 * 1. 每个迁移 SQL 都有 journal 条目（反过来 journal 条目也要有 SQL）；
 * 2. 每个 journal 条目都有 NNNN_snapshot.json，且 prevId 链连续：第 i 条的 prevId 等于第 i-1 条快照的 id。
 * 起因：merge:main 在本分支迁移号已排在 main 之后时丢过 journal 条目、快照 prevId 仍指向旧快照（#817），
 * 而 guard-migration-snapshot / guard-schema-snapshot-drift 只看“最新快照”，都没拦住。
 * 夹具在临时目录里造，通过命令行脚本 scripts/check-migration-chain.mjs 判红 / 判绿。
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const REPO = path.resolve(import.meta.dirname, '..');
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Fixture {
  journal?: string[];
  sql?: string[];
  /** 快照 [文件号, id, prevId]；默认每条 journal 一份、链连续 */
  snapshots?: [number, string, string][];
}
const pad = (n: number) => String(n).padStart(4, '0');

function build(fixture: Fixture) {
  const dir = mkdtempSync(path.join(tmpdir(), 'migration-chain-'));
  roots.push(dir);
  mkdirSync(path.join(dir, 'meta'));
  const journal = fixture.journal ?? ['0000_init', '0001_a', '0002_b'];
  const entries = journal.map((tag, i) => ({ idx: Number(tag.slice(0, 4)), version: '7', when: 100 + i, tag }));
  writeFileSync(path.join(dir, 'meta/_journal.json'), JSON.stringify({ version: '7', entries }));
  for (const tag of fixture.sql ?? journal) writeFileSync(path.join(dir, `${tag}.sql`), 'SELECT 1;\n');
  const snapshots =
    fixture.snapshots ??
    entries.map((e, i): [number, string, string] => [
      e.idx,
      `id-${e.idx}`,
      i === 0 ? 'root' : `id-${entries[i - 1]!.idx}`,
    ]);
  for (const [n, id, prevId] of snapshots)
    writeFileSync(path.join(dir, `meta/${pad(n)}_snapshot.json`), JSON.stringify({ id, prevId }));
  return dir;
}

function check(dir?: string) {
  const run = spawnSync(process.execPath, ['scripts/check-migration-chain.mjs', ...(dir ? [dir] : [])], {
    cwd: REPO,
    encoding: 'utf8',
  });
  return { status: run.status, out: `${run.stdout}${run.stderr}` };
}

describe('守卫：迁移 journal 条目齐全、snapshot prevId 链连续（F-591）', () => {
  it('当前仓库的迁移目录通过', () => {
    const result = check();
    expect(result.status, result.out).toBe(0);
    expect(result.out).toContain('迁移目录完整');
  });

  it('夹具完好：通过', () => {
    const result = check(build({}));
    expect(result.status, result.out).toBe(0);
    expect(result.out).toContain('迁移目录完整');
  });

  it('缺 journal 条目：判红并写明缺哪个 SQL 文件（#817 症状）', () => {
    const result = check(build({ journal: ['0000_init', '0001_a'], sql: ['0000_init', '0001_a', '0002_b'] }));
    expect(result.status).toBe(1);
    expect(result.out).toContain('0002_b.sql 没有对应的 journal 条目');
  });

  it('journal 条目没有 SQL 文件：判红', () => {
    const result = check(build({ sql: ['0000_init', '0001_a'] }));
    expect(result.status).toBe(1);
    expect(result.out).toContain('journal 条目 0002_b 没有对应的 SQL 文件 0002_b.sql');
  });

  it('snapshot prevId 断链：判红并写明文件名与期望 / 实际 id（#817 症状）', () => {
    const result = check(
      build({
        snapshots: [
          [0, 'id-0', 'root'],
          [1, 'id-1', 'id-0'],
          [2, 'id-2', 'id-0'],
        ],
      }),
    );
    expect(result.status).toBe(1);
    expect(result.out).toContain(
      'meta/0002_snapshot.json 的 prevId 断链：期望 id-1（meta/0001_snapshot.json 的 id），实际 id-0',
    );
  });

  it('journal 条目缺快照文件：判红', () => {
    const result = check(
      build({
        snapshots: [
          [0, 'id-0', 'root'],
          [1, 'id-1', 'id-0'],
        ],
      }),
    );
    expect(result.status).toBe(1);
    expect(result.out).toContain('缺少 meta/0002_snapshot.json');
  });

  it('快照 id 重复 / 自环（两条新迁移：第一条沿用前驱 id，两条 prevId 都填前驱 id）：判红并写明文件名与 id', () => {
    // 相邻比较都通过（0002.prevId = id-1 = 0001.id；0003.prevId = id-1 = 0002.id），drizzle 却会报两份快照指向同一父快照
    const result = check(
      build({
        journal: ['0000_init', '0001_a', '0002_b', '0003_c'],
        snapshots: [
          [0, 'id-0', 'root'],
          [1, 'id-1', 'id-0'],
          [2, 'id-1', 'id-1'],
          [3, 'id-1', 'id-1'],
        ],
      }),
    );
    expect(result.status, result.out).toBe(1);
    expect(result.out).toContain('meta/0002_snapshot.json 的 id id-1 与 meta/0001_snapshot.json 重复');
    expect(result.out).toContain('meta/0002_snapshot.json 自环：prevId 等于自身 id id-1');
    expect(result.out).toContain('meta/0003_snapshot.json 的 id id-1 与 meta/0001_snapshot.json 重复');
  });
});
