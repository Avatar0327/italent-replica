import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { activationWorld } from './AC-TRF-activation-support.js';
const database = useTestDb();
it('DEC-195 迟到批准尚待前序时也改为批准日，调度保持原计划顺序', async () => {
  const w = await activationWorld(database().db, 'f017-r2-pending');
  const person = await w.hired();
  const earlier = await w.approve(
    await w.apply(person.employee.id, '2026-10-05', { place: '前序' }),
    '2026-10-01T02:00:00Z',
  );
  const later = await w.approve(
    await w.apply(person.employee.id, '2026-10-06', { place: '后序' }),
    '2026-10-08T01:00:00Z',
  );
  expect(later).toMatchObject({ status: 'approved', effectiveDate: '2026-10-08' });
  // F-036 S5′（设计 §10.2 去掉条件 b）：前序的区间 [10-05, 10-09) 含已批准未落地的后序（原计划 10-06）时，
  // 在途申请是向后更新的候选，前序自动重建后直接落地，不再记需重建；两笔仍按原计划日排序。
  expect(await w.runScheduler('2026-10-09T01:00:00Z')).toMatchObject({
    failed: [],
    activated: [earlier.id, later.id],
    errors: [],
  });
  expect((await w.session.records(person.employee.id, '2026-10-09')).map((r) => r.id)).toEqual([
    person.hire.id,
    earlier.id,
    later.id,
  ]);
  expect(
    (await w.auditEvents(later.id))
      .filter((e) => e.action === 'employment.transfer.rescheduled')
      .map((e) => e.after?.originalEffectiveDate),
  ).toContain('2026-10-06');
});

it.each(['2026-10-01', '2026-10-08'])('DEC-195 三笔迟到申请按原计划传播字段（A 于 %s 批准）', async (approvalDate) => {
  const w = await activationWorld(database().db, `f017-r3-${approvalDate}`);
  const person = await w.hired();
  const c = await w.approve(await w.apply(person.employee.id, '2026-10-04', {}), '2026-10-01T02:00:00Z');
  const b = await w.approve(
    await w.apply(person.employee.id, '2026-10-06', { place: '原地点' }),
    '2026-10-01T03:00:00Z',
  );
  const a = await w.approve(
    await w.apply(person.employee.id, '2026-10-05', { place: 'A' }),
    `${approvalDate}T04:00:00Z`,
  );
  // F-036 S5′（去掉条件 b）：C 的区间含在途的 A、B，C 自动重建后直接落地；B 随后落地。A 排在 C 的落地之后，
  // 属于同周期内第二次重建（设计 §10.2 条件 g），仍记需重建——这一半留给 S6′，A 落地后的三笔传播见文末 todo。
  expect(await w.runScheduler('2026-10-09T01:00:00Z')).toMatchObject({
    failed: [a.id],
    activated: [c.id, b.id],
    errors: [],
  });
  expect(await w.business(a.id)).toMatchObject({
    status: 'approved',
    activation: { status: 'failed', failureReason: 'REBUILD_REQUIRED' },
  });
  for (const target of [c, b]) {
    expect(await w.business(target.id)).toMatchObject({ status: 'effective', effectiveDate: '2026-10-09' });
  }
  expect((await w.session.records(person.employee.id, '2026-10-09')).map((r) => r.id)).toEqual([
    person.hire.id,
    c.id,
    b.id,
  ]);
});

// 原断言（S5′ 之前）：HR 依次重试 A、C 后三者 [hire, C, A, B] 按原计划日排序、B 的工作地随 A 向后传播为 'A'、
// B 只有一条 forward-update 审计。A 在 C 之后的第二次重建属于 S6′（条件 g），S6′ 落地后恢复这条断言。
it.todo('DEC-195 三笔迟到申请按原计划传播字段：C 落地后 A 经第二次重建落地（F-036 S6′）');
