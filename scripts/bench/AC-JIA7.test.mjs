import assert from 'node:assert/strict';
import test from 'node:test';
import { summarize } from './stats.mjs';

test('甲-7 按最近秩统计耗时，保留每轮 SQL 数的范围', () => {
  const samples = Array.from({ length: 20 }, (_, i) => ({ ms: 20 - i, queries: 30 + i }));
  assert.deepEqual(summarize(samples), { n: 20, p50: 10, p95: 19, max: 20, sql: [30, 49] });
  assert.deepEqual(summarize(samples.slice(-3)), { n: 3, p50: 2, p95: 3, max: 3, sql: [47, 49] });
});

test('甲-7 空样本、计时无效或漏计 SQL 不出基准', () => {
  assert.throws(() => summarize([]));
  assert.throws(() => summarize([{ ms: NaN, queries: 1 }]));
  assert.throws(() => summarize([{ ms: 1, queries: 0 }]));
});
