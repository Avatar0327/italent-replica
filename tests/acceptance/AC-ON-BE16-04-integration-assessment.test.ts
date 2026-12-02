import {
  employmentCycles,
  eq,
  onboardingIntegrationAssignees,
  onboardingIntegrationTasks,
  withTenant,
} from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { startEmploymentActivationScheduler } from '../../apps/api/src/modules/employment/activation-scheduler.js';
import { assessmentWorld } from './AC-PB-BE15b1-support.js';
import { base, day } from './support/integration-plans-world.js';

const database = useTestDb();

it.each(['probation', 'regularization'] as const)(
  'AC-ON-BE16-04 %s 真实考核审批经生产轮询收口，重复办理和轮询不重复写',
  async (type) => {
    const { db } = database();
    const w = await assessmentWorld(db, `integration-${type}`);
    const person = await w.probationer('融入考核员工');
    const run = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, w.tenant.id, fn);
    const read = async (planId: string) =>
      (
        await run((tx) =>
          tx.select().from(onboardingIntegrationTasks).where(eq(onboardingIntegrationTasks.planId, planId)),
        )
      )[0]!;
    const [cycle] = await run((tx) =>
      tx.select().from(employmentCycles).where(eq(employmentCycles.employeeId, person.employeeId)),
    );
    const post = async (path: string, body: unknown, revision = 0, commandId?: string) =>
      w.request(w.hr.id, 'POST', path, {
        ifMatch: revision,
        body,
        ...(commandId ? { idempotencyKey: commandId } : {}),
      });
    const created = async (path: string, body: unknown) => {
      const response = await post(path, body);
      expect(response.status, await response.clone().text()).toBe(201);
      return (await response.json()) as { id: string };
    };
    const pool = await created(`${base}/task-pool`, {
      code: 'INTEGRATION_PB',
      name: '融入考核',
      category: 'probation_assessment',
      action: { type: 'assessment', assessmentType: type, name: '融入冻结考核' },
    });
    await created(`${base}/schemes`, {
      name: { 'zh-CN': '融入考核方案' },
      orgIds: [w.department],
      stages: [
        {
          name: '考核',
          start: day(1),
          due: day(30),
          tasks: [
            {
              poolTaskId: pool.id,
              start: day(1),
              due: day(30),
              assignee: { type: 'member', id: w.hr.id },
              employeeVisible: true,
              reminder: { mode: 'inherit' },
            },
          ],
        },
      ],
    });
    const plan = await created(`${base}/plans`, { staffId: cycle!.id });
    const task = await read(plan.id);
    const path = `/api/tenant/onboarding/my/integration/tasks/${task.id}/complete`;
    const commandId = `integration-assessment-${type}`;
    const launch = () => post(path, { values: {} }, task.revision, commandId);
    const launched = await launch();
    expect(launched.status, '融入办理应发起真实考核审批').toBe(200);
    const receipt = (await launched.json()) as { status: string; revision: number };
    expect(receipt).toMatchObject({ status: 'processing', revision: task.revision + 1 });
    expect(await (await launch()).json()).toEqual(receipt);
    const linked = (await read(plan.id)) as typeof task & { assessmentId: string };
    expect(linked.status).toBe('open');
    expect(await w.get(linked.assessmentId)).toMatchObject({
      employeeId: person.employeeId,
      assessmentType: type,
      assessmentName: '融入冻结考核',
      status: 'in_review',
    });
    expect(await w.instance(linked.assessmentId)).toMatchObject({ approvalType: `${type}_assessment` });
    await w.complete(linked.assessmentId, person, { managerRating: 'meets' });
    expect((await read(plan.id)).status).toBe('open');
    const errors: unknown[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      await startEmploymentActivationScheduler(db, { clock: w.clock, onError: (error) => errors.push(error) }).stop();
    }
    expect(errors).toEqual([]);
    expect(await read(plan.id)).toMatchObject({ status: 'completed', revision: task.revision + 2 });
    expect(
      await run((tx) =>
        tx.select().from(onboardingIntegrationAssignees).where(eq(onboardingIntegrationAssignees.taskId, task.id)),
      ),
    ).toEqual([expect.objectContaining({ active: false })]);
  },
);
