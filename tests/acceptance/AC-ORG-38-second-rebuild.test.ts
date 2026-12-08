/**
 * AC-ORG-38 第二次重建（F-036 S6′，设计 §6.3 末段、§6.8、DEC-1128 去掉条件 g）。
 * 夹具同 AC-ORG-38 首轮：入职 H（工作地原地点）、窗口内 O（10-07）、窗口外 O′（10-11）、L 之后的 O″（10-13），
 * HR 在 10-09 把 H 的工作地更正为“更正地点”。另一笔与工作地无关的迟到调动 L2（计划日 10-06）与 L 同周期。
 * 第二轮（L2 落地）的结果：值、载荷版本数、来源行都不因为再重建一次而增加；传播命令台账每笔迟到一条。
 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { edit, landingState, rename } from './AC-ORG-38-support.js';
import { activationWorld } from './AC-TRF-activation-support.js';

const database = useTestDb();

it('AC-ORG-38 第二次重建：同周期另一笔无关的迟到调动落地，组织调整的值、版本数、来源行都不再变', async () => {
  const { db } = database();
  const w = await activationWorld(db, 'f036-s6p-38-second');
  const { employee, hire } = await w.hired();
  const late = await w.approve(await w.apply(employee.id, '2026-10-05', {}), '2026-10-01T02:00:00Z');
  const other = await w.approve(await w.apply(employee.id, '2026-10-06', {}), '2026-10-01T03:00:00Z');
  const org = await rename(w, w.from, '2026-10-07');
  const next = await rename(w, org, '2026-10-11');
  await rename(w, next, '2026-10-13');
  const [inside, outside, later] = (await w.session.records(employee.id, '2026-10-13')).filter(
    ({ kind }) => kind === 'org_adjustment',
  );
  w.session.setNow('2026-10-09T01:00:00Z');
  await edit(w, hire.id, { place: '更正地点' });

  const state = () => landingState(db, w.session.tenant.id, employee.id);
  const before = await state();
  // L 先落地（第一次重建），L2 紧随其后（第二次重建）：两笔都自动落地，不再记需重建。
  expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({
    activated: [late.id, other.id],
    failed: [],
    errors: [],
  });
  const after = await state();
  expect(after.timeline.map(({ id }) => id)).toEqual([hire.id, inside!.id, late.id, other.id, outside!.id, later!.id]);
  for (const [record, predecessor] of [
    [inside!, hire],
    [outside!, other],
    [later!, outside!],
  ] as const) {
    expect.soft((await w.session.record(record.id)).fields, record.effectiveDate).toMatchObject({
      place: '更正地点',
      employType: 'internal',
    });
    // 只在第一次重建时各追加一个载荷版本；第二次重建把同样的值再算一遍，不新增版本。
    expect
      .soft(after.payloads.filter(({ id }) => id === record.id))
      .toHaveLength(before.payloads.filter(({ id }) => id === record.id).length + 1);
    expect
      .soft(after.origins.filter(({ id, field }) => id === record.id && field === 'preset:place').slice(-1))
      .toMatchObject([{ kind: 'copy', source: predecessor.id, value: '更正地点' }]);
    // 重建审计：每条组织调整两次重建只记各自真正改了值的那一次。
    expect
      .soft((await w.auditEvents(record.id)).filter(({ action }) => action === 'employment.org-adjustment.rebased'))
      .toHaveLength(1);
  }
  // 与工作地无关的 L2 不改任何字段，窗口外的 O′ 读到的前驱换成了 L2，但值不变。
  expect((await w.session.record(other.id)).fields.place).toBe('更正地点');
  // 传播命令台账：每笔迟到恰好一条，目标数 0。
  expect(after.commands.filter(({ trigger }) => trigger === 'late-execution')).toEqual([
    { source: late.id, trigger: 'late-execution', targets: 0 },
    { source: other.id, trigger: 'late-execution', targets: 0 },
  ]);
});
