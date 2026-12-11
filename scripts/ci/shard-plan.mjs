#!/usr/bin/env node
// 按耗时均衡的测试分片（F-716，DEC-1230③）：把 vitest include 范围内的全部测试文件按 test-durations.<kind>.json
// 用 LPT（最长耗时优先，装进当前最空的一片）装成 N 片，只输出第 K 片的文件清单，由 ci.yml 交给 vitest 只跑这些文件。
// 取代 vitest 自带的 --shard=K/N（按路径哈希切，各片耗时悬殊）。用法与刷新方法见 scripts/ci/README.md。
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DURATION_FILES = { pglite: 'test-durations.pglite.json', pg: 'test-durations.pg.json' };

// F-043 真 PG 并发用例由 test-pg-race 作业单独跑（带重试），PG 两组分片都不跑它；PGlite 组照旧包含
export const RACE_FILE = 'tests/acceptance/AC-360-F043-race-pg.test.ts';

// 与 vitest.config.ts 的 test.include 保持一致（tests/ci-shard-plan.test.ts 逐项对照，改一边另一边必红）
export const INCLUDE_ROOTS = [
  { pattern: 'packages/*/src', base: 'packages', sub: 'src' },
  { pattern: 'apps/*/src', base: 'apps', sub: 'src' },
  { pattern: 'tests', base: '', sub: 'tests' },
];
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);

function walk(dir, rel, out) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const abs = path.join(dir, e.name);
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) walk(abs, r, out);
    else if (e.isFile() && e.name.endsWith('.test.ts')) out.push(r);
  }
}

// 把 “packages/*/src” 这类带一层通配的 include 展开成具体目录
function startDirs(root, base, sub) {
  if (!base) return [sub];
  const children = readdirSync(path.join(root, base), { withFileTypes: true }).filter((e) => e.isDirectory());
  return children.map((c) => `${base}/${c.name}/${sub}`);
}

/** 全部测试文件（相对仓库根、正斜杠、已排序）。 */
export function listTestFiles(root = ROOT) {
  const out = [];
  for (const { base, sub } of INCLUDE_ROOTS) {
    for (const rel of startDirs(root, base, sub)) {
      try {
        walk(path.join(root, rel), rel, out);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
  }
  return out.sort();
}

export function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/** 每个文件的估计耗时；登记表里没有的新文件按登记表中位数估计（保证不漏跑，也不让新文件被当成 0）。 */
export function estimate(files, recorded) {
  const fallback = median(Object.values(recorded));
  return files.map((file) => ({ file, ms: Object.hasOwn(recorded, file) ? recorded[file] : fallback }));
}

/** LPT 装箱：返回 count 片，每片是已排序的文件清单；同耗时按路径排，结果对同一输入完全确定。 */
export function planShards(files, recorded, count) {
  if (!Number.isInteger(count) || count < 1) throw new Error(`片数必须是正整数：${count}`);
  const items = estimate(files, recorded).sort((a, b) => b.ms - a.ms || (a.file < b.file ? -1 : 1));
  const bins = Array.from({ length: count }, () => ({ total: 0, files: [] }));
  for (const item of items) {
    let best = bins[0];
    for (const bin of bins) if (bin.total < best.total) best = bin;
    best.total += item.ms;
    best.files.push(item.file);
  }
  return bins.map((b) => ({ totalMs: b.total, files: b.files.sort() }));
}

/** 取第 shard 片（从 1 起）；kind=pg 时先剔除 F-043 race 文件。 */
export function selectShard({ kind, shard, count, files, recorded }) {
  if (!Number.isInteger(shard) || shard < 1 || shard > count) throw new Error(`分片序号越界：${shard}/${count}`);
  const pool = kind === 'pg' ? files.filter((f) => f !== RACE_FILE) : files;
  const plan = planShards(pool, recorded, count);
  return { ...plan[shard - 1], all: plan, poolSize: pool.length };
}

export function loadDurations(kind, dir = path.dirname(fileURLToPath(import.meta.url))) {
  if (!Object.hasOwn(DURATION_FILES, kind)) throw new Error(`未知分片类别：${kind}（应为 pglite 或 pg）`);
  const data = JSON.parse(readFileSync(path.join(dir, DURATION_FILES[kind]), 'utf8'));
  if (data.version !== 1 || data.kind !== kind || typeof data.files !== 'object') throw new Error('耗时 JSON 格式不符');
  return data.files;
}

// 清单经 shell 词拆分后作为 vitest 的文件过滤参数：路径里不得有空白与通配 / 引号，否则会漏跑或多跑
const SAFE_PATH = /^[A-Za-z0-9_./@+-]+$/;
export function assertSafePaths(files) {
  const bad = files.filter((f) => !SAFE_PATH.test(f));
  if (bad.length > 0) throw new Error(`测试文件路径含空白或特殊字符，无法作为命令行过滤参数：${bad.join(', ')}`);
}

/**
 * vitest 的文件过滤是“路径包含该子串”：若某测试文件的路径是另一个测试文件路径的子串，
 * 跑前者的过滤会连带跑到后者，造成重跑。出现这种情况宁可让 CI 报错，也不静默重跑。
 */
export function findSubstringCollisions(files) {
  const hits = [];
  for (const a of files) for (const b of files) if (a !== b && b.includes(a)) hits.push([a, b]);
  return hits;
}

function arg(name, args) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function summarize(kind, shard, count, sel) {
  const sec = (ms) => `${(ms / 1000).toFixed(0)}s`;
  const heaviest = Math.max(...sel.all.map((p) => p.totalMs));
  const head = `按耗时分片（${kind}）：本片 ${shard}/${count}，${sel.files.length} 个文件，共 ${sel.poolSize} 个`;
  const lines = sel.all.map((p, i) => `  片 ${i + 1}/${count}：${p.files.length} 个文件，估计 ${sec(p.totalMs)}`);
  return [`${head}；最重片估计 ${sec(heaviest)}`, ...lines].join('\n');
}

function main(args) {
  const kind = arg('--kind', args) ?? '';
  const shard = Number(arg('--shard', args));
  const count = Number(arg('--of', args));
  const files = listTestFiles();
  assertSafePaths(files);
  const collisions = findSubstringCollisions(files);
  if (collisions.length > 0) throw new Error(`测试文件路径互为子串：${JSON.stringify(collisions.slice(0, 3))}`);
  const sel = selectShard({ kind, shard, count, files, recorded: loadDurations(kind) });
  if (sel.files.length === 0) throw new Error('本片没有文件：片数大于文件数？');
  const text = summarize(kind, shard, count, sel);
  console.error(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  process.stdout.write(`${sel.files.join('\n')}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exit(1);
  }
}
