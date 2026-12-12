#!/usr/bin/env node
// 刷新 scripts/ci/test-durations.<kind>.json（F-716，DEC-1230③）：从 CI 分片日志里读 vitest 的逐文件耗时。
// 用法与口径见 scripts/ci/README.md。多份日志里同一文件取平均（PG 组把超级用户片与 app_owner 片一起喂进来）。
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// 去掉 ANSI 颜色后的行形如：“<时间戳>  ✓ tests/acceptance/AC-X.test.ts (16 tests) 17101ms”；失败文件以 ❯ / × 起头
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
// 先认“形状”：时间戳 + 标记 + 测试文件路径 + (括号)，凡长这样的都是逐文件结果行，括号之后整段交给 DURATION 判；
// 不能让“耗时不合法”的行因为没匹配上而被当成普通行丢掉（同一文件另有合法行时汇总数仍吻合，会静默写表）
const RESULT_ROW = /^\S+Z\s+(?:✓|❯|×)\s+(\S+\.test\.ts)\s+\([^)]*\)(.*)$/;
// 耗时段必须完整匹配：只允许 vitest --logHeapUsage 的“N MB heap used”后缀，其余尾随内容（375ms/s 等）都不认
const DURATION = /^\s+(\d+)ms(?:\s+\d+ MB heap used)?$/;
// 整个文件被跳过（如只在真 PG 上跑的 *-pg 文件在 PGlite 组）不打印耗时，只剩导入成本；记一个很小的名义值，
// 免得它们落到“未登记文件按中位数估计”里被高估
const SKIPPED = /^\S+Z\s+↓\s+(\S+\.test\.ts)\s+\(/;
export const SKIPPED_MS = 100;
// 汇总行形如“Test Files  274 passed | 21 skipped (295)”，括号里是该片文件总数；用它核对解析出的文件数，防日志格式漂移
const SUMMARY = /^\S+Z\s+Test Files\s+.*\((\d+)\)\s*$/;
// 与 shard-plan 的路径口径一致：只认仓库内的测试目录，且无 .. / 空白 / 通配符
const REPO_TEST_PATH = /^(?:tests|(?:packages|apps)\/[A-Za-z0-9_.-]+\/src)\/[A-Za-z0-9_./@+-]+\.test\.ts$/;

// 耗时（单行值、累加值、多份求和值、平均值）一律必须是非负安全整数；超界、舍入、Infinity、NaN 都抛错，不写表
function assertSafeMs(value, what) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${what} 不是非负安全整数：${value}`);
  return value;
}

// 普通结果行与跳过行共用的累加点：累加后必须仍是非负安全整数
function addMs(out, file, ms) {
  out[file] = assertSafeMs((out[file] ?? 0) + ms, `${file} 累加耗时`);
}

/** 从一份 vitest 日志文本取 {文件: 毫秒}；同一文件在同一份日志里出现多次时累加。 */
export function parseVitestLog(text) {
  const out = {};
  for (const raw of text.split('\n')) {
    const line = raw.replace(ANSI, '').trimEnd();
    const m = RESULT_ROW.exec(line);
    if (m) {
      const d = DURATION.exec(m[2]);
      if (!d) throw new Error(`${m[1]} 结果行的耗时写法不认：${JSON.stringify(m[2].trim().slice(0, 40))}`);
      addMs(out, m[1], assertSafeMs(Number(d[1]), `${m[1]} 耗时`));
    }
    const skipped = m ? null : SKIPPED.exec(line);
    if (skipped) addMs(out, skipped[1], SKIPPED_MS);
  }
  return out;
}

/**
 * 解析并核对一份日志：路径必须是仓库内测试路径；解析出的文件数必须等于“Test Files”汇总行括号里的总数。
 * 任何一行耗时写法变了（如 375ms → 1.25s）都会让两个数对不上，直接抛错，由调用方整体失败、不写表（Sol r1 P2）。
 */
export function parseVitestLogChecked(text, label = '日志') {
  const clean = text.split('\n').map((l) => l.replace(ANSI, '').trimEnd());
  const totals = clean.map((l) => SUMMARY.exec(l)).filter(Boolean);
  if (totals.length !== 1)
    throw new Error(`${label}：找到 ${totals.length} 行 Test Files 汇总，应为 1 行，日志不完整或格式已变`);
  const parsed = parseVitestLog(text);
  const bad = Object.keys(parsed).filter((f) => !REPO_TEST_PATH.test(f) || f.includes('..'));
  if (bad.length > 0) throw new Error(`${label}：路径不在仓库测试目录内：${bad.slice(0, 3).join(', ')}`);
  const expected = Number(totals[0][1]);
  const got = Object.keys(parsed).length;
  if (got !== expected) throw new Error(`${label}：汇总 ${expected} 个文件，只解析出 ${got} 个，日志行格式可能已变`);
  return parsed;
}

// 总和与份数都是安全整数：用整数商和余数做一次精确的“四舍五入（恰好一半向上）”，
// 不经浮点除法（3002399751580330 量级的 ⅓ 会被浮点舍成 .5 再多进 1ms）
function roundedMean(total, n) {
  const t = BigInt(total);
  const d = BigInt(n);
  const q = t / d;
  return Number(2n * (t % d) >= d ? q + 1n : q);
}

/** 多份日志合并：每个文件取各份日志耗时的平均值（四舍五入到毫秒）。 */
export function mergeSamples(samples) {
  const sums = new Map();
  for (const sample of samples) {
    for (const [file, ms] of Object.entries(sample)) {
      const cur = sums.get(file) ?? { total: 0, n: 0 };
      sums.set(file, {
        total: assertSafeMs(cur.total + assertSafeMs(ms, `${file} 耗时`), `${file} 求和耗时`),
        n: cur.n + 1,
      });
    }
  }
  const files = {};
  for (const file of [...sums.keys()].sort()) {
    const { total, n } = sums.get(file);
    files[file] = assertSafeMs(roundedMean(total, n), `${file} 平均耗时`);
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

/**
 * 原子写：先完整写同目录唯一临时文件再 rename 覆盖；任何一步失败都尽力清掉临时文件，旧文件字节不变。
 * 临时名固定短（.refresh-<pid>-<12 位十六进制>.tmp），与目标名长度无关，避免长目标名拼接后超 255 字节。
 * 清理自己也可能失败（如 EROFS）：只追加一行报告，仍原样抛出首次错误，不让清理异常掩盖原因。
 */
export function writeFileAtomic(target, text) {
  // 父路径取 target 去掉最后一段文件名后的原样前缀，不用 path.join / dirname：它们会在文件系统解析符号链接前折叠 ..，
  // 临时文件就会落到别的目录；原样前缀与 renameSync 看到的是同一条路径，保证同目录原子替换
  const prefix = target.slice(0, target.length - path.basename(target).length);
  const tmp = `${prefix}.refresh-${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, target);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch (cleanupErr) {
      console.error(`::warning::临时文件 ${tmp} 清理失败，需手工删除：${cleanupErr.message}`);
    }
    throw err;
  }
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
  const files = mergeSamples(logs.map((p) => parseVitestLogChecked(readFileSync(p, 'utf8'), p)));
  writeFileAtomic(out, formatDurations(kind, source, files));
  console.error(`${kind}：${Object.keys(files).length} 个文件，来自 ${logs.length} 份日志 → ${out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv);
  } catch (err) {
    // 先解析、核对完所有日志才写表，写表又是临时文件 + rename：这里抛错时旧 JSON 原样保留
    console.error(`::error::${err.message}`);
    process.exit(1);
  }
}
