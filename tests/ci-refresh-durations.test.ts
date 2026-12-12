/**
 * F-716 refresh 片（DEC-1241）：scripts/ci/refresh-durations.mjs 的回归测试。
 * 全部走 CLI：断言退出码非 0 且旧 JSON 逐字节保留（写表必须在全部校验之后）。
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { SKIPPED_MS, mergeSamples, parseVitestLog } from '../scripts/ci/refresh-durations.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/ci/refresh-durations.mjs', import.meta.url));
const TS = '2026-12-11T09:08:14.3100673Z';
const OLD = '{"version":1,"kind":"pglite","files":{"tests/old.test.ts":1}}\n';
const MAX = '9007199254740991ms';
const scratch: string[] = [];
afterAll(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })));

const row = (file: string, dur: string) => `${TS}  \u001b[32m✓\u001b[39m ${file} (3 tests) ${dur}`;
const summary = (n: number) => `${TS}  Test Files  ${n} passed (${n})`;
const log = (...lines: string[]) => lines.join('\n');

// 写盘故障注入：只在测试进程外的子进程里用 --import 预加载补丁，生产脚本与真实 CLI 路径不变。
// 补丁让 fs.writeFileSync 先写下 12 字节再抛 ENOSPC（模拟写到一半磁盘满），并留标记文件证明故障确实触发。
const FAULT_PRELOAD = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const real = fs.writeFileSync;
fs.writeFileSync = (p, data) => {
  real(p, String(data).slice(0, 12));
  real(process.env.FAULT_MARKER, 'fired');
  throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
};
// 双故障：FAULT_RM=1 时清理（rmSync）也失败（EROFS）且不真删，临时文件会留在目录里
if (process.env.FAULT_RM) {
  fs.rmSync = () => {
    throw Object.assign(new Error('EROFS: read-only file system, unlink'), { code: 'EROFS' });
  };
}
syncBuiltinESMExports();
`;

function refresh(logs: string[], opts: { fault?: boolean; rmFault?: boolean; outName?: string } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'refresh-'));
  scratch.push(dir);
  const out = path.join(dir, opts.outName ?? 'out.json');
  writeFileSync(out, OLD);
  const paths = logs.map((text, i) => {
    const p = path.join(dir, `log${i}.log`);
    writeFileSync(p, text);
    return p;
  });
  const before = readdirSync(dir).sort();
  const marker = path.join(dir, 'fault.marker');
  const preload = path.join(dir, 'fault-preload.mjs');
  if (opts.fault) writeFileSync(preload, FAULT_PRELOAD);
  const nodeArgs = opts.fault ? ['--import', pathToFileURL(preload).href] : [];
  const r = spawnSync(process.execPath, [...nodeArgs, SCRIPT, '--kind', 'pglite', '--out', out, ...paths], {
    encoding: 'utf8',
    env: { ...process.env, FAULT_MARKER: marker, ...(opts.rmFault ? { FAULT_RM: '1' } : {}) },
  });
  // 预加载与标记文件是测试自己放的，对比目录时不算
  const leftovers = readdirSync(dir)
    .filter((f) => f !== 'fault.marker' && f !== 'fault-preload.mjs')
    .sort();
  return {
    status: r.status,
    stderr: r.stderr,
    after: readFileSync(out, 'utf8'),
    faultFired: existsSync(marker),
    strayFiles: leftovers.filter((f) => !before.includes(f)),
  };
}

function expectRejected(r: ReturnType<typeof refresh>) {
  expect(r.status).toBe(1);
  expect(r.after).toBe(OLD);
}

describe('对照：合法日志照常写表', () => {
  it('普通行与 --logHeapUsage 的 “N MB heap used” 后缀都能解析', () => {
    const heap = `${row('tests/a.test.ts', '375ms')} 85 MB heap used`;
    const r = refresh([log(heap, row('tests/b.test.ts', '20ms'), summary(2))]);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.after).files).toEqual({ 'tests/a.test.ts': 375, 'tests/b.test.ts': 20 });
  });

  it('解析：失败行与整文件跳过行；多份取平均', () => {
    const text = log(
      row('tests/a.test.ts', '1200ms'),
      `${TS}  ❯ tests/b.test.ts (2 tests | 1 failed) 300ms`,
      `${TS}  ↓ tests/c-pg.test.ts (13 tests | 13 skipped)`,
      `${TS}      ✓ 子用例不是文件行 933ms`,
    );
    expect(parseVitestLog(text)).toEqual({
      'tests/a.test.ts': 1200,
      'tests/b.test.ts': 300,
      'tests/c-pg.test.ts': SKIPPED_MS,
    });
    expect(mergeSamples([{ 'tests/a.test.ts': 1000 }, { 'tests/a.test.ts': 2000 }])).toEqual({
      'tests/a.test.ts': 1500,
    });
  });
});

describe('日志格式漂移：退出非 0，旧 JSON 逐字节保留', () => {
  it.each([
    ['单行漂移（375ms 变成 1.25s）', log(row('tests/a.test.ts', '1.25s'), row('tests/b.test.ts', '20ms'), summary(2))],
    ['整份漂移', log(row('tests/a.test.ts', '1.25s'), row('tests/b.test.ts', '2s'), summary(2))],
    ['缺 Test Files 汇总', log(row('tests/a.test.ts', '375ms'))],
    ['路径越界', log(row('../outside/x.test.ts', '5ms'), summary(1))],
    ['汇总数对不上', log(row('tests/a.test.ts', '375ms'), summary(2))],
  ])('%s', (_label, text) => expectRejected(refresh([text])));

  it('多份日志只要一份漂移就整体失败', () => {
    expectRejected(
      refresh([log(row('tests/a.test.ts', '5ms'), summary(1)), log(row('tests/c.test.ts', '1.25s'), summary(1))]),
    );
  });
});

describe('耗时必须是完整匹配的非负安全整数（汇总数仍吻合也不得写表）', () => {
  it.each([
    ['尾随垃圾 375ms/s', '375ms/s'],
    ['超出安全整数 9007199254740993ms', '9007199254740993ms'],
    ['309 位数字加 ms（会变成 Infinity）', `${'9'.repeat(309)}ms`],
  ])('%s', (_label, dur) => {
    expectRejected(refresh([log(row('tests/a.test.ts', dur), row('tests/b.test.ts', '20ms'), summary(2))]));
  });

  it('同一文件多行累加后超出安全整数', () => {
    expectRejected(refresh([log(row('tests/a.test.ts', MAX), row('tests/a.test.ts', MAX), summary(1))]));
  });

  it('多份日志求和超出安全整数', () => {
    expectRejected(refresh([1, 2, 3].map(() => log(row('tests/a.test.ts', MAX), summary(1)))));
  });

  it('同一文件先合法 25ms 再非法 375ms/s，汇总数仍吻合（Sol r3 P2）', () => {
    expectRejected(refresh([log(row('tests/a.test.ts', '25ms'), row('tests/a.test.ts', '375ms/s'), summary(1))]));
  });

  it('同一文件先非法再合法、中间夹别的文件，同样失败', () => {
    const text = log(
      row('tests/a.test.ts', '1.25s'),
      row('tests/b.test.ts', '20ms'),
      row('tests/a.test.ts', '25ms'),
      summary(2),
    );
    expectRejected(refresh([text]));
  });

  it('结果行没有耗时部分也算形状像结果行，直接报错', () => {
    expectRejected(refresh([log(row('tests/a.test.ts', '25ms'), `${TS}  ❯ tests/a.test.ts (0 test)`, summary(1))]));
  });
});

describe('Sol r1：平均值精确取整、写盘原子、跳过行同样校验', () => {
  it('三份日志 …330 / …330 / …331 的平均是 …330（浮点除法会多写 1ms）', () => {
    const base = 3002399751580330;
    const logs = [base, base, base + 1].map((ms) => log(row('tests/a.test.ts', `${ms}ms`), summary(1)));
    const r = refresh(logs);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.after).files).toEqual({ 'tests/a.test.ts': base });
  });

  it('恰好一半时仍向上取整（与旧口径一致）', () => {
    expect(mergeSamples([{ 'tests/a.test.ts': 1 }, { 'tests/a.test.ts': 2 }])).toEqual({ 'tests/a.test.ts': 2 });
    expect(mergeSamples([{ 'tests/a.test.ts': 4 }, { 'tests/a.test.ts': 4 }, { 'tests/a.test.ts': 5 }])).toEqual({
      'tests/a.test.ts': 4,
    });
  });

  it('写到一半磁盘满：退出 1，旧表逐字节不变，不留临时文件', () => {
    const r = refresh([log(row('tests/a.test.ts', '25ms'), summary(1))], { fault: true });
    expect(r.faultFired).toBe(true);
    expect(r.status).toBe(1);
    expect(r.after).toBe(OLD);
    expect(r.strayFiles).toEqual([]);
  });

  it('双故障：写入 ENOSPC 后清理又 EROFS，CLI 退出 1，报告仍含原始 ENOSPC 与残留临时文件路径，旧表不变', () => {
    const r = refresh([log(row('tests/a.test.ts', '25ms'), summary(1))], { fault: true, rmFault: true });
    expect(r.faultFired).toBe(true);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/ENOSPC/);
    expect(r.strayFiles).toHaveLength(1);
    expect(r.stderr).toContain(r.strayFiles[0]);
    expect(r.after).toBe(OLD);
  });

  it('长目标名：220 字节合法 .json 文件名照常写表，目录无残留（临时名与目标名长度无关）', () => {
    const outName = `${'x'.repeat(215)}.json`;
    expect(Buffer.byteLength(outName)).toBe(220);
    const r = refresh([log(row('tests/a.test.ts', '25ms'), summary(1))], { outName });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.after).files).toEqual({ 'tests/a.test.ts': 25 });
    expect(r.strayFiles).toEqual([]);
  });

  it('--out 含符号链接后接 ..：临时文件与目标同目录，不按字面折叠 ..（Sol r3 P2）', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'refresh-'));
    scratch.push(dir);
    // nm/pkg -> ../real/pkg/sub，故 nm/pkg/../../scripts/t.json 实指 real/scripts/t.json；
    // 字面折叠成 scripts/t.json 的话，cwd 下并没有 scripts 目录
    mkdirSync(path.join(dir, 'real/pkg/sub'), { recursive: true });
    mkdirSync(path.join(dir, 'real/scripts'));
    mkdirSync(path.join(dir, 'nm'));
    symlinkSync('../real/pkg/sub', path.join(dir, 'nm/pkg'));
    const target = path.join(dir, 'real/scripts/t.json');
    writeFileSync(target, OLD);
    writeFileSync(path.join(dir, 'a.log'), log(row('tests/a.test.ts', '25ms'), summary(1)));
    const r = spawnSync(
      process.execPath,
      [SCRIPT, '--kind', 'pglite', '--out', 'nm/pkg/../../scripts/t.json', 'a.log'],
      { cwd: dir, encoding: 'utf8' },
    );
    expect(r.status).toBe(0);
    expect(JSON.parse(readFileSync(target, 'utf8')).files).toEqual({ 'tests/a.test.ts': 25 });
    expect(readdirSync(path.join(dir, 'real/scripts'))).toEqual(['t.json']);
    expect(existsSync(path.join(dir, 'scripts'))).toBe(false);
  });

  it('跳过行也在累加点校验：同文件先 MAX 再跳过行（+100ms）直接报错', () => {
    const text = log(row('tests/a.test.ts', MAX), `${TS}  ↓ tests/a.test.ts (13 tests | 13 skipped)`);
    expect(() => parseVitestLog(text)).toThrow(/不是非负安全整数/);
  });
});
