import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { endWorld } from './AC-INTERN-end-support.js';
import { approveTask, landingState } from './AC-ORG-38-support.js';

const database = useTestDb();

it('AC-EXIT-F036-01 迟到结束实习先拒绝原区间，失败前没有改期或来源写入', async () => {
  const { db } = database();
  const w = await endWorld(db, 'f036-late-intern-end');
  const { employee } = await w.hire('迟到结束实习合成员工', 'intern');
  const regularization = await w.applyRegularization(employee.id, '2026-10-22');
  const exit = await w.terminateOk(employee.id, { endDate: '2026-10-20', confirmed: true });
  expect(exit.status).toBe('approved');
  await approveTask(db, w.session.tenant.id, regularization, '2026-10-23T01:00:00Z');
  expect(await w.statusOf(regularization)).toBe('effective');

  const state = () => landingState(db, w.session.tenant.id, employee.id);
  const before = await state();
  expect(await w.runScheduler('2026-10-25T01:00:00Z')).toMatchObject({ activated: [], failed: [exit.id], errors: [] });
  expect(await w.attempts(exit.id)).toEqual([{ outcome: 'failed', reason: 'REBUILD_REQUIRED' }]);
  expect((await w.audits(exit.id, 'employment.activation.failed')).map(({ after }) => after)).toMatchObject([
    {
      reason: 'REBUILD_REQUIRED',
      detail: {
        plannedEffectiveDate: '2026-10-21',
        executionDate: '2026-10-25',
        blockers: [expect.objectContaining({ id: regularization })],
      },
    },
  ]);
  expect(await state()).toEqual(before);
});
