#!/usr/bin/env node
// 刷新 scripts/ci/test-durations.<kind>.json（F-716，DEC-1230③）：从 CI 分片日志里读 vitest 的逐文件耗时。
// 用法与口径见 scripts/ci/README.md。多份日志里同一文件取平均（PG 组把超级用户片与 app_owner 片一起喂进来）。
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// 去掉 ANSI 颜色后的行形如：“<时间戳>  ✓ tests/acceptance/AC-X.test.ts (16 tests) 17101ms”；失败文件以 ❯ / × 起头
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const LINE = /^\S+Z\s+(?:✓|❯|×)\s+(\S+\.test\.ts)\s+\([^)]*\)\s+(\d+)ms\b/;
// 整个文件被跳过（如只在真 PG 上跑的 *-pg 文件在 PGlite 组）不打印耗时，只剩导入成本；记一个很小的名义值，
// 免得它们落到“未登记文件按中位数估计”里被高估
const SKIPPED = /^\S+Z\s+↓\s+(\S+\.test\.ts)\s+\(/;
export const SKIPPED_MS = 100;

/** 从一份 vitest 日志文本取 {文件: 毫秒}；同一文件在同一份日志里出现多次时累加。 */
export function parseVitestLog(text) {
  const out = {};
  for (const raw of text.split('\n')) {
    const line = raw.replace(ANSI, '').trimEnd();
    const m = LINE.exec(line);
    if (m) out[m[1]] = (out[m[1]] ?? 0) + Number(m[2]);
    const skipped = m ? null : SKIPPED.exec(line);
    if (skipped) out[skipped[1]] = (out[skipped[1]] ?? 0) + SKIPPED_MS;
  }
  return out;
}

/** 多份日志合并：每个文件取各份日志耗时的平均值（四舍五入到毫秒）。 */
export function mergeSamples(samples) {
  const sums = new Map();
  for (const sample of samples) {
    for (const [file, ms] of Object.entries(sample)) {
      const cur = sums.get(file) ?? { total: 0, n: 0 };
      sums.set(file, { total: cur.total + ms, n: cur.n + 1 });
    }
  }
  const files = {};
  for (const file of [...sums.keys()].sort()) {
    const { total, n } = sums.get(file);
    files[file] = Math.round(total / n);
  }
  return files;
}

/** 输出格式：一行一个文件，便于 diff 与人工核对。 */
export function formatDurations(kind, sources, files) {
  const rows = Object.entries(files).map(([f, ms]) => `    ${JSON.stringify(f)}: ${ms}`);
  const head = [
    '{',
    '  "version": 1,',
    `  "kind": ${JSON.stringify(kind)},`,
    '  "unit": "ms",',
    `  "source": ${JSON.stringify(sources)},`,
    '  "files": {',
  ];
  return `${head.join('\n')}\n${rows.join(',\n')}\n  }\n}\n`;
}

function main(argv) {
  const [, , ...args] = argv;
  const kindIdx = args.indexOf('--kind');
  const outIdx = args.indexOf('--out');
  const srcIdx = args.indexOf('--source');
  const kind = kindIdx >= 0 ? args[kindIdx + 1] : '';
  const out = outIdx >= 0 ? args[outIdx + 1] : '';
  const source = srcIdx >= 0 ? args[srcIdx + 1] : 'CI 分片日志';
  const flagValues = new Set([kindIdx + 1, outIdx + 1, srcIdx + 1]);
  const logs = args.filter((a, i) => !a.startsWith('--') && !flagValues.has(i));
  if (!['pglite', 'pg'].includes(kind) || !out || logs.length === 0) {
    console.error('用法：refresh-durations.mjs --kind pglite|pg --out <json> [--source <说明>] <日志文件...>');
    process.exit(2);
  }
  const files = mergeSamples(logs.map((p) => parseVitestLog(readFileSync(p, 'utf8'))));
  writeFileSync(out, formatDurations(kind, source, files));
  console.error(`${kind}：${Object.keys(files).length} 个文件，来自 ${logs.length} 份日志 → ${out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv);
