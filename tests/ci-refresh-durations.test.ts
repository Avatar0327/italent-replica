/**
 * F-716 refresh 片（DEC-1241）：scripts/ci/refresh-durations.mjs 的回归测试。
 * 全部走 CLI：断言退出码非 0 且旧 JSON 逐字节保留（写表必须在全部校验之后）。
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

function refresh(...logs: string[]) {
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
  return { status: r.status, after: readFileSync(out, 'utf8') };
}

function expectRejected(r: ReturnType<typeof refresh>) {
  expect(r.status).not.toBe(0);
  expect(r.after).toBe(OLD);
}

describe('对照：合法日志照常写表', () => {
  it('普通行与 --logHeapUsage 的 “N MB heap used” 后缀都能解析', () => {
    const heap = `${row('tests/a.test.ts', '375ms')} 85 MB heap used`;
    const r = refresh(log(heap, row('tests/b.test.ts', '20ms'), summary(2)));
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
  ])('%s', (_label, text) => expectRejected(refresh(text)));

  it('多份日志只要一份漂移就整体失败', () => {
    expectRejected(
      refresh(log(row('tests/a.test.ts', '5ms'), summary(1)), log(row('tests/c.test.ts', '1.25s'), summary(1))),
    );
  });
});

describe('耗时必须是完整匹配的非负安全整数（汇总数仍吻合也不得写表）', () => {
  it.each([
    ['尾随垃圾 375ms/s', '375ms/s'],
    ['超出安全整数 9007199254740993ms', '9007199254740993ms'],
    ['309 位数字加 ms（会变成 Infinity）', `${'9'.repeat(309)}ms`],
  ])('%s', (_label, dur) => {
    expectRejected(refresh(log(row('tests/a.test.ts', dur), row('tests/b.test.ts', '20ms'), summary(2))));
  });

  it('同一文件多行累加后超出安全整数', () => {
    expectRejected(refresh(log(row('tests/a.test.ts', MAX), row('tests/a.test.ts', MAX), summary(1))));
  });

  it('多份日志求和超出安全整数', () => {
    expectRejected(refresh(...[1, 2, 3].map(() => log(row('tests/a.test.ts', MAX), summary(1)))));
  });

  it('同一文件先合法 25ms 再非法 375ms/s，汇总数仍吻合（Sol r3 P2）', () => {
    expectRejected(refresh(log(row('tests/a.test.ts', '25ms'), row('tests/a.test.ts', '375ms/s'), summary(1))));
  });

  it('同一文件先非法再合法、中间夹别的文件，同样失败', () => {
    const text = log(
      row('tests/a.test.ts', '1.25s'),
      row('tests/b.test.ts', '20ms'),
      row('tests/a.test.ts', '25ms'),
      summary(2),
    );
    expectRejected(refresh(text));
  });

  it('结果行没有耗时部分也算形状像结果行，直接报错', () => {
    expectRejected(refresh(log(row('tests/a.test.ts', '25ms'), `${TS}  ❯ tests/a.test.ts (0 test)`, summary(1))));
  });
});
