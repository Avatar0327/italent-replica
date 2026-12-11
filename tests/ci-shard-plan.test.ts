/**
 * F-716（DEC-1230③）：scripts/ci/shard-plan.mjs 与 scripts/ci/refresh-durations.mjs 的回归测试。
 * 重点：各片清单并集 = 全集、两两不相交（不漏跑、不重跑）；耗时 JSON 没登记的新文件兜底；PG 组剔除 F-043 race；
 * 工作流接线的核对随 workflow 一起在第 2 片。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  INCLUDE_ROOTS,
  RACE_FILE,
  assertSafePaths,
  estimate,
  findSubstringCollisions,
  listTestFiles,
  loadDurations,
  median,
  planShards,
  selectShard,
} from '../scripts/ci/shard-plan.mjs';
import { SKIPPED_MS, formatDurations, mergeSamples, parseVitestLog } from '../scripts/ci/refresh-durations.mjs';

const files = listTestFiles();

describe('分片：全集 / 不相交 / 确定性', () => {
  const recorded = { 'tests/a.test.ts': 500, 'tests/b.test.ts': 300, 'tests/c.test.ts': 300, 'tests/d.test.ts': 100 };
  const sample = ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts', 'tests/d.test.ts', 'tests/new.test.ts'];

  it('合成数据：并集等于全集且两两不相交', () => {
    const bins = planShards(sample, recorded, 3);
    const all = bins.flatMap((b) => b.files);
    expect([...all].sort()).toEqual([...sample].sort());
    expect(new Set(all).size).toBe(all.length);
  });

  it.each([
    ['pglite', 8],
    ['pg', 6],
  ] as const)('真实仓库 %s 组 %i 片：并集 = 全集、不相交、无空片', (kind, count) => {
    const recorded = loadDurations(kind);
    const pool = kind === 'pg' ? files.filter((f) => f !== RACE_FILE) : files;
    const picked = Array.from({ length: count }, (_, i) => selectShard({ kind, shard: i + 1, count, files, recorded }));
    const all = picked.flatMap((p) => p.files);
    expect([...all].sort()).toEqual([...pool].sort());
    expect(new Set(all).size).toBe(all.length);
    for (const p of picked) expect(p.files.length).toBeGreaterThan(0);
  });

  it('同一输入两次结果完全一致；与输入顺序无关', () => {
    const a = planShards(sample, recorded, 2);
    const b = planShards([...sample].reverse(), recorded, 2);
    expect(b).toEqual(a);
  });

  it('LPT 均衡：最重片不超过平均值加最大单个文件', () => {
    const recorded = loadDurations('pglite');
    const bins = planShards(files, recorded, 8);
    const items = estimate(files, recorded);
    const total = items.reduce((s, i) => s + i.ms, 0);
    const maxItem = Math.max(...items.map((i) => i.ms));
    expect(Math.max(...bins.map((b) => b.totalMs))).toBeLessThanOrEqual(total / 8 + maxItem);
  });

  it('片数非法或序号越界时报错', () => {
    expect(() => planShards(sample, recorded, 0)).toThrow();
    expect(() => selectShard({ kind: 'pglite', shard: 4, count: 3, files: sample, recorded })).toThrow();
    expect(() => selectShard({ kind: 'pglite', shard: 0, count: 3, files: sample, recorded })).toThrow();
  });
});

describe('新文件兜底与 race 排除', () => {
  it('耗时 JSON 里没有的文件按登记表中位数估计，且仍被装进某一片', () => {
    const recorded = { 'tests/a.test.ts': 100, 'tests/b.test.ts': 300, 'tests/c.test.ts': 900 };
    expect(median(Object.values(recorded))).toBe(300);
    const items = estimate(['tests/a.test.ts', 'tests/new.test.ts'], recorded);
    expect(items).toEqual([
      { file: 'tests/a.test.ts', ms: 100 },
      { file: 'tests/new.test.ts', ms: 300 },
    ]);
    const bins = planShards(['tests/a.test.ts', 'tests/new.test.ts'], recorded, 1);
    expect(bins[0]?.files).toContain('tests/new.test.ts');
  });

  it('耗时 JSON 里多出的已删除文件被忽略，不进清单', () => {
    const bins = planShards(['tests/a.test.ts'], { 'tests/a.test.ts': 1, 'tests/gone.test.ts': 99999 }, 2);
    expect(bins.flatMap((b) => b.files)).toEqual(['tests/a.test.ts']);
  });

  it('pg 组剔除 F-043 race 文件，pglite 组保留', () => {
    expect(files).toContain(RACE_FILE);
    const pg = Array.from({ length: 6 }, (_, i) =>
      selectShard({ kind: 'pg', shard: i + 1, count: 6, files, recorded: loadDurations('pg') }),
    ).flatMap((p) => p.files);
    expect(pg).not.toContain(RACE_FILE);
    const pglite = Array.from({ length: 8 }, (_, i) =>
      selectShard({ kind: 'pglite', shard: i + 1, count: 8, files, recorded: loadDurations('pglite') }),
    ).flatMap((p) => p.files);
    expect(pglite).toContain(RACE_FILE);
  });
});

describe('文件枚举与安全检查', () => {
  it('include 范围与 vitest.config.ts 一致', () => {
    // tests 的 tsconfig 不含根目录配置文件，按文本读取 include 数组
    const text = readFileSync(fileURLToPath(new URL('../vitest.config.ts', import.meta.url)), 'utf8');
    const body = /include:\s*\[([^\]]+)\]/.exec(text)?.[1] ?? '';
    const include = [...body.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(include.length).toBe(3);
    expect(INCLUDE_ROOTS.map((r) => `${r.pattern}/**/*.test.ts`).sort()).toEqual([...include].sort());
  });

  it('枚举结果都落在 include 范围内，且已跟踪的测试文件一个不少', () => {
    const inScope = (f: string) =>
      /^(packages|apps)\/[^/]+\/src\/.+\.test\.ts$/.test(f) || /^tests\/.+\.test\.ts$/.test(f);
    for (const f of files) expect(inScope(f), f).toBe(true);
    expect(files).toEqual([...files].sort());
    expect(files.length).toBeGreaterThan(2000);
  });

  it('当前仓库所有测试路径可安全作为命令行过滤参数，且互不为子串', () => {
    expect(() => assertSafePaths(files)).not.toThrow();
    expect(findSubstringCollisions(files)).toEqual([]);
  });

  it('含空白 / 通配符的路径被拒绝；互为子串的路径被检出', () => {
    expect(() => assertSafePaths(['tests/a b.test.ts'])).toThrow();
    expect(() => assertSafePaths(['tests/a*.test.ts'])).toThrow();
    expect(findSubstringCollisions(['tests/a.test.ts', 'tests/x/tests/a.test.ts'])).toHaveLength(1);
  });
});

describe('耗时 JSON', () => {
  it.each(['pglite', 'pg'] as const)('%s 登记表格式正确，且覆盖绝大多数现存文件', (kind) => {
    const recorded = loadDurations(kind);
    for (const ms of Object.values(recorded)) expect(Number.isInteger(ms) && ms >= 0).toBe(true);
    const missing = files.filter((f) => !(f in recorded) && !(kind === 'pg' && f === RACE_FILE));
    // 新文件不在登记表里是正常的（按中位数兜底）；这里只防登记表整体失效（如被清空）
    expect(missing.length).toBeLessThan(files.length * 0.5);
  });

  it('从 vitest 日志解析耗时：通过 / 失败 / 整文件跳过，多份日志取平均', () => {
    const ts = '2026-12-11T09:08:14.3100673Z';
    const log = [
      `${ts}  \u001b[32m✓\u001b[39m tests/a.test.ts (3 tests) 1200ms`,
      `${ts}  ❯ tests/b.test.ts (2 tests | 1 failed) 300ms`,
      `${ts}  ↓ tests/c-pg.test.ts (13 tests | 13 skipped)`,
      `${ts}      ✓ 子用例不是文件行 933ms`,
      'Test Files  3 passed',
    ].join('\n');
    expect(parseVitestLog(log)).toEqual({
      'tests/a.test.ts': 1200,
      'tests/b.test.ts': 300,
      'tests/c-pg.test.ts': SKIPPED_MS,
    });
    const merged = mergeSamples([{ 'tests/a.test.ts': 1000 }, { 'tests/a.test.ts': 2000, 'tests/z.test.ts': 5 }]);
    expect(merged).toEqual({ 'tests/a.test.ts': 1500, 'tests/z.test.ts': 5 });
    expect(JSON.parse(formatDurations('pg', '测试', merged)).files).toEqual(merged);
  });
});
