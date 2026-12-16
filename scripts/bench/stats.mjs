import assert from 'node:assert/strict';

export function summarize(samples) {
  const n = samples.length;
  assert(
    n && samples.every(({ ms, queries }) => Number.isFinite(ms) && ms >= 0 && Number.isInteger(queries) && queries > 0),
  );
  const times = samples.map((s) => s.ms).sort((a, b) => a - b);
  const rank = (p) => +times[Math.ceil(n * p) - 1].toFixed(2);
  const counts = samples.map((s) => s.queries);
  return { n, p50: rank(0.5), p95: rank(0.95), max: rank(1), sql: [Math.min(...counts), Math.max(...counts)] };
}
