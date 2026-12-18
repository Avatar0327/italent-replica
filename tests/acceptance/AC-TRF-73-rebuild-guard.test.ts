import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('AC-TRF-73 applyRebuildPlan 只能从经过三项授权检查的目标集合发起写入', () => {
  const source = readFileSync(
    new URL('../../apps/api/src/modules/employment/late-rebuild-input.ts', import.meta.url),
    'utf8',
  );
  const apply = source.slice(source.indexOf('export async function applyRebuildPlan'));
  // S5′：授权循环抽成 authorizeTargets（函数长度），语义不变：写入只取经过三项授权检查的目标集合。
  const authorize = source.slice(
    source.indexOf('async function authorizeTargets'),
    source.indexOf('export async function applyRebuildPlan'),
  );
  expect(authorize).toMatch(
    /await requireRebuildTarget\(tx, ctx, actor, target, step\);\s*authorized.set\(step.id, target\)/,
  );
  expect(apply).toMatch(/const authorizedTargets = await authorizeTargets\(/);
  expect(apply).toMatch(/await applyTarget\(tx, ctx, business, authorizedTargets.get\(step.id\)!, step\)/);
  expect(source.match(/\bawait applyTarget\(/g)).toHaveLength(1);
  expect(source.match(/\bawait requireRebuildTarget\(/g)).toHaveLength(1);
  expect(apply.indexOf('await authorizeTargets(')).toBeLessThan(apply.indexOf('await applyTarget('));
});
