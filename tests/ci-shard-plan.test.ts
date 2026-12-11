/**
 * F-716（DEC-1230③）：scripts/ci/shard-plan.mjs 与 scripts/ci/refresh-durations.mjs 的回归测试。
 * 重点：各片清单并集 = 全集、两两不相交（不漏跑、不重跑）；耗时 JSON 没登记的新文件兜底；PG 组剔除 F-043 race；
 * 工作流接线的核对随 workflow 一起在第 2 片。
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { createVitest } from 'vitest/node';
import {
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

// ---- 第 2 轮（Sol r1 P1 / P2）：以 Vitest 自己的发现结果为准，不复用生产枚举 ----

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const scratch: string[] = [];
afterAll(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** 直接用 Vitest Node API 取“真正会被跑”的文件（可选再套一个文件过滤，与命令行过滤同一套匹配）。 */
async function vitestSelects(root: string, filters: string[] = []): Promise<string[]> {
  const ctx = await createVitest('test', { root, watch: false, run: true });
  try {
    const specs = await ctx.globTestSpecifications(filters);
    return [...new Set(specs.map((s) => path.relative(root, s.moduleId).split(path.sep).join('/')))].sort();
  } finally {
    await ctx.close();
  }
}

/** 造一个最小仓库：include 与根配置同形，另放 Vitest 能发现、但“手写目录遍历”会漏的两类文件。 */
function makeFixture(extra: Record<string, string> = {}): string {
  // realpath：macOS 的临时目录是符号链接，Vitest 返回真实路径，不统一会让相对路径变成 ../..
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'shard-fixture-')));
  scratch.push(root);
  const include = ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts', 'tests/**/*.test.ts'];
  const config = `export default { test: { include: ${JSON.stringify(include)} } };\n`;
  const body = "import { it } from 'vitest';\nit('x', () => {});\n";
  writeFileSync(path.join(root, 'vitest.config.mjs'), config);
  const files = {
    'tests/a.test.ts': body,
    'packages/p/src/x.test.ts': body,
    'apps/q/src/y.test.ts': body,
    'tests/dist/new.test.ts': body,
    'tests/acceptance/AC-360-F043-race-pg.test.ts': body,
    ...extra,
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
  symlinkSync(path.join(root, 'tests/a.test.ts'), path.join(root, 'tests/linked-probe.test.ts'));
  return root;
}

describe('枚举必须与 Vitest 实际清单一致（P1）', () => {
  it('Vitest 能发现 dist 目录与符号链接形式的测试，枚举不得漏掉', async () => {
    const root = makeFixture();
    const actual = await vitestSelects(root);
    expect(actual).toContain('tests/dist/new.test.ts');
    expect(actual).toContain('tests/linked-probe.test.ts');
    expect(listTestFiles(root)).toEqual(actual);
  });

  it('pg 组：同一份清单只多剔除 F-043 race 文件', async () => {
    const root = makeFixture();
    const actual = (await vitestSelects(root)).filter((f) => f !== RACE_FILE);
    expect(listTestFiles(root, 'pg')).toEqual(actual);
    expect(listTestFiles(root, 'pglite')).toContain(RACE_FILE);
  });

  it('真实仓库：两组枚举都等于 Vitest 自己发现的清单', async () => {
    const actual = await vitestSelects(REPO_ROOT);
    expect(listTestFiles(REPO_ROOT, 'pglite')).toEqual(actual);
    expect(listTestFiles(REPO_ROOT, 'pg')).toEqual(actual.filter((f) => f !== RACE_FILE));
  });
});

describe('文件名含换行 / 控制字符：失败即关，不得拆成两条（Sol r2 P2）', () => {
  const SHARD = fileURLToPath(new URL('../scripts/ci/shard-plan.mjs', import.meta.url));
  const body = "import { it } from 'vitest';\nit('x', () => {});\n";

  /** 造含控制字符文件名的夹具；文件系统不支持这种文件名时返回 null，由用例明确跳过（不得空绿）。 */
  function controlNameFixture(name: string): string | null {
    try {
      return makeFixture({ [name]: body });
    } catch {
      return null;
    }
  }

  describe('夹具自身创建失败必须让用例失败，不得当作“文件系统不支持”而空绿（Sol r3 P2）', () => {
    it('临时目录创建失败（TMPDIR 指向不存在的目录）：controlNameFixture 抛错，不返回 null', () => {
      const saved = process.env.TMPDIR;
      process.env.TMPDIR = path.join(realpathSync(tmpdir()), `no-such-dir-${process.pid}`);
      try {
        expect(() => controlNameFixture('tests/ci-nl-probe.test.ts\nci-nl-suffix.test.ts')).toThrow();
      } finally {
        if (saved === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = saved;
      }
    });

    it('目标文件创建失败但原因不是“不支持该文件名”（父路径是普通文件，ENOTDIR / EEXIST）：抛错', () => {
      expect(() => controlNameFixture('tests/a.test.ts/probe\n.test.ts')).toThrow();
    });
  });

  it.each([
    ['换行', 'tests/ci-nl-probe.test.ts\nci-nl-suffix.test.ts'],
    ['回车', 'tests/ci-cr-probe.test.ts\rci-cr-suffix.test.ts'],
    ['制表符', 'tests/ci-tab-probe\t.test.ts'],
  ])('夹具里放一个文件名含%s的测试：Vitest 发现它，枚举与 CLI 都必须报错', async (label, name) => {
    const root = controlNameFixture(name);
    if (root === null) {
      console.warn(`跳过：文件系统不支持含${label}的文件名`);
      return;
    }
    const actual = await vitestSelects(root);
    expect(actual).toContain(name); // 前提：Vitest 确实把它当作一个文件
    expect(() => listTestFiles(root, 'pglite')).toThrow(/控制字符/);
    const r = spawnSync(process.execPath, [SHARD, '--kind', 'pglite', '--shard', '1', '--of', '2', '--root', root], {
      encoding: 'utf8',
    });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/控制字符/);
  });
});

describe('子串碰撞按 Vitest 的过滤规则（含大小写折叠）（P2）', () => {
  it('Vitest 用一个路径过滤时，大小写折叠后会连带选中另一个文件；脚本必须检出', async () => {
    const body = "import { it } from 'vitest';\nit('x', () => {});\n";
    const root = makeFixture({ 'tests/AC-Probe.test.ts': body, 'tests/nested/tests/ac-probe.test.ts': body });
    expect(await vitestSelects(root, ['tests/AC-Probe.test.ts'])).toHaveLength(2);
    expect(findSubstringCollisions(listTestFiles(root)).length).toBeGreaterThan(0);
  });

  it('归一化后同名（仅大小写不同）与互为子串两种情况都检出，互不相干的不误报', () => {
    expect(findSubstringCollisions(['tests/A.test.ts', 'tests/a.test.ts']).length).toBeGreaterThan(0);
    expect(findSubstringCollisions(['tests/AC-Probe.test.ts', 'tests/nested/tests/ac-probe.test.ts'])).toHaveLength(1);
    expect(findSubstringCollisions(['tests/a.test.ts', 'tests/b.test.ts'])).toEqual([]);
  });
});

describe('刷新脚本遇到日志格式漂移必须失败且保留旧 JSON（P2）', () => {
  const SCRIPT = fileURLToPath(new URL('../scripts/ci/refresh-durations.mjs', import.meta.url));
  const TS = '2026-12-11T09:08:14.3100673Z';
  const OLD = '{"version":1,"kind":"pglite","files":{"tests/old.test.ts":1}}\n';
  const row = (file: string, dur: string) => `${TS}  \u001b[32m✓\u001b[39m ${file} (3 tests) ${dur}`;
  const summary = (n: number) => `${TS}  Test Files  ${n} passed (${n})`;

  function refresh(logs: string[]) {
    const dir = mkdtempSync(path.join(tmpdir(), 'refresh-'));
    scratch.push(dir);
    const out = path.join(dir, 'out.json');
    writeFileSync(out, OLD);
    const paths = logs.map((text, i) => {
      const p = path.join(dir, `log${i}.log`);
      writeFileSync(p, text);
      return p;
    });
    const r = spawnSync(process.execPath, [SCRIPT, '--kind', 'pglite', '--out', out, ...paths], { encoding: 'utf8' });
    return { status: r.status, stderr: r.stderr, after: readFileSync(out, 'utf8') };
  }

  const good = [row('tests/a.test.ts', '375ms'), row('tests/b.test.ts', '20ms'), summary(2)].join('\n');

  it('对照组：格式正常的日志照常写表', () => {
    const r = refresh([good]);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.after).files).toEqual({ 'tests/a.test.ts': 375, 'tests/b.test.ts': 20 });
  });

  it('单行漂移（375ms 变成 1.25s）：汇总数与解析数对不上，退出非 0，旧 JSON 不变', () => {
    const drift = [row('tests/a.test.ts', '1.25s'), row('tests/b.test.ts', '20ms'), summary(2)].join('\n');
    const r = refresh([drift]);
    expect(r.status).not.toBe(0);
    expect(r.after).toBe(OLD);
  });

  it('整份漂移：一行都解析不出时退出非 0，不写空表', () => {
    const drift = [row('tests/a.test.ts', '1.25s'), row('tests/b.test.ts', '2s'), summary(2)].join('\n');
    const r = refresh([drift]);
    expect(r.status).not.toBe(0);
    expect(r.after).toBe(OLD);
  });

  it('缺少 Test Files 汇总行：退出非 0', () => {
    const r = refresh([good.split('\n').slice(0, 2).join('\n')]);
    expect(r.status).not.toBe(0);
    expect(r.after).toBe(OLD);
  });

  it('多份日志里只要有一份漂移就整体失败', () => {
    const drift = [row('tests/c.test.ts', '1.25s'), summary(1)].join('\n');
    const r = refresh([good, drift]);
    expect(r.status).not.toBe(0);
    expect(r.after).toBe(OLD);
  });

  it('路径不在仓库测试目录内或含 ..：退出非 0', () => {
    const bad = [row('../outside/x.test.ts', '5ms'), summary(1)].join('\n');
    const r = refresh([bad]);
    expect(r.status).not.toBe(0);
    expect(r.after).toBe(OLD);
  });
  describe('汇总数吻合时，非法耗时也不得写表（Sol r2 P2）', () => {
    const withBad = (dur: string) =>
      [row('tests/a.test.ts', dur), row('tests/b.test.ts', '20ms'), summary(2)].join('\n');

    it.each([
      ['尾随垃圾 375ms/s', '375ms/s'],
      ['超出安全整数 9007199254740993ms', '9007199254740993ms'],
      ['309 位数字加 ms（会变成 Infinity）', `${'9'.repeat(309)}ms`],
    ])('%s：退出非 0，旧 JSON 逐字节保留', (_label, dur) => {
      const r = refresh([withBad(dur)]);
      expect(r.status).not.toBe(0);
      expect(r.after).toBe(OLD);
    });

    it('同一文件多行累加后超出安全整数：退出非 0，旧 JSON 不变', () => {
      const big = '9007199254740991ms';
      const log = [row('tests/a.test.ts', big), row('tests/a.test.ts', big), summary(1)].join('\n');
      const r = refresh([log]);
      expect(r.status).not.toBe(0);
      expect(r.after).toBe(OLD);
    });

    it('多份日志求和超出安全整数：退出非 0，旧 JSON 不变', () => {
      const one = [row('tests/a.test.ts', '9007199254740991ms'), summary(1)].join('\n');
      const r = refresh([one, one, one]);
      expect(r.status).not.toBe(0);
      expect(r.after).toBe(OLD);
    });

    it('对照：Vitest 带 --logHeapUsage 的合法后缀仍可解析', () => {
      const heap = `${row('tests/a.test.ts', '375ms')} 85 MB heap used`;
      const r = refresh([[heap, row('tests/b.test.ts', '20ms'), summary(2)].join('\n')]);
      expect(r.status).toBe(0);
      expect(JSON.parse(r.after).files).toEqual({ 'tests/a.test.ts': 375, 'tests/b.test.ts': 20 });
    });
  });
});
