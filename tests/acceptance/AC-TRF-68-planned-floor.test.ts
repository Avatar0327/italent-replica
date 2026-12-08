/**
 * AC-TRF-68（F-036 S5′ 第 2 轮 P2-1，DEC-943 U1、设计 §6.6）：在途候选的下界取 L 的原计划位置（计划日 + 操作序号），
 * 不是 L 的实际执行日。转正不顺延：计划日 10-08 的转正草稿，在 10-05 计划、10-10 才落地的 L 之后，仍是候选。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { activationWorld } from './AC-TRF-activation-support.js';
import { installProbationSeeds } from './AC-EMP-support.js';

const database = useTestDb();

async function scene(label: string, draftDate: string) {
  const w = await activationWorld(database().db, label);
  await installProbationSeeds(w.db, w.session.tenant.id);
  const { employee } = await w.hired('转正员工', { probation: true });
  const revision = async () => (await w.session.getEmployee(employee.id)).revision;
  const late = await w.session.business(
    employee.id,
    { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-05', fields: { departmentId: w.to.id } },
    await revision(),
  );
  // 草稿显式把部门写成调出部门（等于 L 的变动前值），模拟保存后仍停在旧值的在途单据。
  const draft = await w.session.business(
    employee.id,
    {
      kind: 'regularization',
      mode: 'application',
      effectiveDate: draftDate,
      probationResult: 'normal',
      fields: { departmentId: w.from.id },
    },
    await revision(),
  );
  return { w, late, draft };
}

describe('AC-TRF-68 候选下界取原计划位置（P2-1）', () => {
  it('定时更新：计划日晚于 L 原计划日、早于实际执行日的转正草稿，部门等于变动前值，被替换成 L 的值', async () => {
    const { w, late, draft } = await scene('f036-s5p-68-floor-in', '2026-10-08');
    expect((await w.business(draft.id)).fields).toMatchObject({ departmentId: w.from.id, place: '原地点' });
    expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ failed: [], errors: [] });
    expect((await w.business(late.id)).activation).toMatchObject({ status: 'effective' });
    // 草稿状态与计划日不变，只有部门被替换；其余字段保持。
    expect(await w.business(draft.id)).toMatchObject({
      status: 'draft',
      effectiveDate: '2026-10-08',
      fields: { departmentId: w.to.id, place: '原地点' },
    });
  });

  it('对照：计划日早于 L 原计划日的转正草稿排在 L 之前，不是候选，部门保持', async () => {
    const { w, late, draft } = await scene('f036-s5p-68-floor-before', '2026-10-04');
    expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ failed: [], errors: [] });
    expect((await w.business(late.id)).activation).toMatchObject({ status: 'effective' });
    expect((await w.business(draft.id)).fields).toMatchObject({ departmentId: w.from.id, place: '原地点' });
  });
});
