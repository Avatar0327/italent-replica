import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('AC-TRF-73 applyRebuildPlan 只能从经过三项授权检查的目标集合发起写入', () => {
  const source = readFileSync(
    new URL('../../apps/api/src/modules/employment/late-rebuild-input.ts', import.meta.url),
    'utf8',
  );
  const apply = source.slice(source.indexOf('export async function applyRebuildPlan'));
  expect(apply).toMatch(
    /await requireRebuildTarget\(tx, ctx, actor, target, step\);\s*authorizedTargets.set\(step.id, target\)/,
  );
  expect(apply).toMatch(/await applyTarget\(tx, ctx, business, authorizedTargets.get\(step.id\)!, step\)/);
  expect(source.match(/\bawait applyTarget\(/g)).toHaveLength(1);
  expect(apply.indexOf('await requireRebuildTarget(')).toBeLessThan(apply.indexOf('await applyTarget('));
});
