import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const directory = new URL('../../apps/api/src/modules/employment/', import.meta.url);
const files = readdirSync(directory, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ts'))
  .map((name) => [name, readFileSync(new URL(name, directory), 'utf8')] as const);

function callers(identifier: string) {
  const call = new RegExp(`\\b${identifier}\\s*\\(`);
  const declaration = new RegExp(`\\bfunction\\s+${identifier}\\s*\\(`);
  return files.flatMap(([file, source]) =>
    source
      .split('\n')
      .filter((line) => call.test(line) && !declaration.test(line))
      .map((line) => ({ file, line })),
  );
}

it('AC-TRF-74 改期和拒绝只能从落地模块调用', () => {
  for (const name of ['postponeLateTransfer', 'postponeLateExit', 'assertNoRebuildRequired']) {
    expect
      .soft(
        callers(name).map(({ file }) => file),
        name,
      )
      .not.toHaveLength(0);
    expect
      .soft(
        callers(name).map(({ file }) => file),
        name,
      )
      .toEqual(callers(name).map(() => 'late-rebuild.ts'));
  }
});

it('AC-TRF-74 原区间只在 beginLanding 改期前读取一次，区间拒绝函数没有事务参数', () => {
  expect(callers('lateWindowBlockers').map(({ file }) => file)).toEqual(['late-rebuild.ts']);
  const landing = files.find(([file]) => file === 'late-rebuild.ts')![1];
  const begin = landing.slice(landing.indexOf('function beginLanding'), landing.indexOf('function finishLanding'));
  expect(begin).toMatch(/lateWindowBlockers\([\s\S]*postponeLateTransfer\(/);
  const all = files.map(([, source]) => source).join('\n');
  expect(all.match(/function assertNoRebuildRequired\(([^)]*)\)/)?.[1]).not.toMatch(/\b(?:tx|Tx)\b/);
});

it('AC-TRF-74 系统身份只由定时生效队列构造', () => {
  const constructions = files.flatMap(([file, source]) =>
    source
      .split('\n')
      .filter((line) => /\{\s*kind:\s*'system'\s*\}/.test(line) && !line.includes('type RebuildActor'))
      .map((line) => ({ file, line })),
  );
  expect(constructions).toEqual([
    {
      file: 'activation-service.ts',
      line: expect.stringMatching(/trigger === 'scheduler'\s*\?\s*\{ kind: 'system' \}/),
    },
  ]);
});
