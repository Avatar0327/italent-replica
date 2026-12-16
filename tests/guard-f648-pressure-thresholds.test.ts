import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { assertPageBudget, assertWarmedBudget } from './acceptance/support/f648-workload.js';

it('DEC-1220／DEC-1224：压力监测以固定的 8 页差值和 256 页单路余量执行', () => {
  const source = readFileSync(new URL('./acceptance/AC-360-F648-relation-pressure.test.ts', import.meta.url), 'utf8');
  expect(
    [...source.matchAll(/^const (APPROVED_PATH_GAP|APPROVED_SINGLE_PATH_HEADROOM) = (\d+);$/gm)].map(
      ([, key, value]) => [key, Number(value)],
    ),
  ).toEqual([
    ['APPROVED_PATH_GAP', 8],
    ['APPROVED_SINGLE_PATH_HEADROOM', 256],
  ]);
  expect(() => assertPageBudget('旧场景', { enabled: 356, disabled: 348 }, 100)).not.toThrow();
  expect(() => assertPageBudget('旧场景', { enabled: 356, disabled: 347 }, 100)).toThrow('两路之差');
  expect(() => assertPageBudget('旧场景', { enabled: 357, disabled: 357 }, 100)).toThrow('单路总页数');
  // DEC-1339：首读只受 baseline + 256 约束、不比两路之差；已预热读的两路之差仍 ≤ 8
  const warmed = [{ enabled: 356, disabled: 348 }];
  expect(() => assertWarmedBudget('新场景', [356, 300], warmed, 100)).not.toThrow();
  expect(() => assertWarmedBudget('新场景', [357, 300], warmed, 100)).toThrow('首读单路总页数');
  expect(() => assertWarmedBudget('新场景', [300], [{ enabled: 356, disabled: 347 }], 100)).toThrow('两路之差');
  expect(() => assertWarmedBudget('新场景', [300, 357], warmed, 100)).toThrow('首读单路总页数');
  expect(() => assertWarmedBudget('新场景', [300], [...warmed, { enabled: 356, disabled: 347 }], 100)).toThrow(
    '两路之差',
  );
  expect(() => assertWarmedBudget('新场景', [300], [{ enabled: 357, disabled: 357 }], 100)).toThrow('单路总页数');
});
