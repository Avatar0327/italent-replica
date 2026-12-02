import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { base, restricted, world } from './support/integration-plans-world.js';

const database = useTestDb();

it('F-586 视图动作与写入口同权限，离职撤销计划和未完成任务', async () => {
  const fixture = await world(database, 'be16-3b-exit');
  const person = await fixture.hire('融入离职员工', fixture.orgB);
  const plan = await fixture.start(person.cycleId, fixture.orgB);
  const detail = () => fixture.get(`/plans/${plan.id}`).then(fixture.json);
  expect((await detail()).availableActions, '进行中计划应声明可撤销动作').toContain('terminate');

  const denied = restricted(fixture, { employment: [fixture.orgB], plan: [] });
  const outOfScope = await denied.request('POST', `${base}/plans/${plan.id}/terminate`, {
    ...fixture.as,
    ifMatch: plan.revision,
    body: {},
  });
  expect(outOfScope.status).toBe(404);
  await fixture.business(person.employeeId, {
    kind: 'leave',
    mode: 'direct',
    lastWorkDate: '2026-11-20',
    fields: {},
  });
  expect(await fixture.taskRows(plan.id)).toEqual([expect.objectContaining({ status: 'terminated' })]);
  expect((await detail()).availableActions).toEqual([]);
  const restart = await fixture.api.request('POST', `${base}/plans/${plan.id}/restart`, {
    ...fixture.as,
    ifMatch: plan.revision + 1,
    body: {},
  });
  expect(restart.status).toBe(409);
});
