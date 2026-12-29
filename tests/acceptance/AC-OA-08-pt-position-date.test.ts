/** DEC-1510③、DEC-1152：审批同批改期，直选职位新旧两侧各用自己的生效日。 */
import { randomUUID } from 'node:crypto';
import { jobPositionObjects, jobPositionVersions } from '@italent/db';
import { addDays } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { OA_CONDITIONS, oaNodes } from './AC-OA-approval-support.js';
import { BASE, onlyPeople } from './AC-OA-head-support.js';
import { ptCrudWorld } from './AC-OA-pt-crud-support.js';
import { seedPositionVersion } from './AC-OA-pt-position-support.js';

const testDb = useTestDb();
const approval = '/api/tenant/approval';
const end = 'partTimeItems.endDate';
const pos = 'partTimeItems.positionId';
const missing = '组织调整明细不存在或不能单独修改';
const denied = JSON.stringify({
  error: { code: 'VALIDATION_FAILED', message: missing, details: { fields: { partTimeItems: missing } } },
});

async function fixture(direction: '转入甲' | '转出甲') {
  const w = await ptCrudWorld(testDb().db, 'pt-position-date');
  const id = await w.draft();
  const date = w.head().effectiveDate;
  const effectiveDate = addDays(date, 3);
  const endDate = addDays(effectiveDate, 4);
  const positionId = randomUUID();
  await w.inTenant((tx) => tx.insert(jobPositionObjects).values({ tenantId: w.tenant.id, id: positionId }));
  const first = await seedPositionVersion(w, positionId, direction === '转入甲' ? w.b : w.a);
  const second = {
    ...first,
    id: randomUUID(),
    previousVersionId: first.id,
    versionNo: 2,
    startDate: addDays(date, 2),
    orgId: direction === '转入甲' ? w.a : w.b,
  };
  await w.inTenant((tx) => tx.insert(jobPositionVersions).values(second));
  const row = await w.added(id, { operation: 1, employeeId: w.employeeId, departmentId: w.a, positionId });
  const actor = await w.person('合成审批人', w.subject);
  const head = await w.person('合成负责人', w.subject);
  await w.setOrgRoles(w.subject, { hrbp: actor.employeeId, head: head.employeeId });
  const nodes = oaNodes([{ editableFields: ['effectiveDate', pos, end] }]);
  await w.publishedProcess({ approvalType: 'org_adjustment', conditions: OA_CONDITIONS, nodes });
  const submitted = await w.call('POST', `${BASE}/${id}/submit`, { ifMatch: (await w.state(id)).revision, body: {} });
  expect(submitted.status, await submitted.clone().text()).toBe(200);
  const list = await w.call('GET', `${approval}/instances?role=initiated&businessId=${id}`);
  const [instance] = ((await list.json()) as { items: InstanceView[] }).items;
  const detail = await w.call('GET', `${approval}/instances/${instance!.id}`, {}, actor.userId);
  const { revision, tasks } = (await detail.json()) as InstanceView;
  const url = `${approval}/tasks/${tasks.find((task) => task.status === 'pending')!.id}/edit`;
  const send = (fields: Record<string, unknown>, idempotencyKey = randomUUID()) =>
    w.call('POST', url, { ifMatch: revision, idempotencyKey, body: { fields } }, actor.userId);
  const fields = { effectiveDate, [end]: [{ itemId: row.id, value: endDate }] };
  const unknown = () => send({ ...fields, [pos]: [{ itemId: row.id, value: randomUUID() }] });
  const key = randomUUID();
  const edit = () => send(fields, key);
  const state = async () => ({ head: await w.stored(id), ...(await w.state(id)) });
  const narrow = () => {
    w.access.employment = onlyPeople(w.a, w.employeeId);
  };
  return { w, second, edit, unknown, narrow, state, effectiveDate, endDate, row };
}

for (const direction of ['转入甲', '转出甲'] as const) {
  it(`AC-OA-08 职位${direction}，只见甲的审批人同批改期和结束日与陌生职位同一 400`, async () => {
    const { narrow, state, unknown, edit } = await fixture(direction);
    const before = await state();
    narrow();
    const stranger = await unknown();
    expect([stranger.status, await stranger.text()]).toEqual([400, denied]);
    const response = await edit();
    expect([response.status, await response.text()]).toEqual([400, denied]);
    expect(await state()).toEqual(before);
  });
}

it('AC-OA-08 甲乙均可见时同批改期成功，重放复核首次两侧部门，收回改前乙后拒绝', async () => {
  const { w, second, edit, narrow, state, effectiveDate, endDate, row } = await fixture('转入甲');
  const a = onlyPeople(w.a, w.employeeId);
  const b = onlyPeople(w.b, w.employeeId);
  w.access.employment = { ...a, orgIds: [w.a, w.b], terms: [...a.terms!, ...b.terms!] };
  const before = await state();
  const first = await edit();
  expect(first.status, await first.clone().text()).toBe(200);
  const reply = await first.json();
  const saved = await state();
  expect(saved.head?.effective_date).toBe(effectiveDate);
  expect(saved.revision).toBe(before.revision + 1);
  expect(saved.rows).toEqual([{ ...row, endDate }]);
  // 再写一版，把改后日期的职位转到第三个部门。重放仍应只复核首次的乙与甲。
  await w.inTenant((tx) =>
    tx.insert(jobPositionVersions).values({
      ...second,
      id: randomUUID(),
      previousVersionId: second.id,
      versionNo: 3,
      startDate: effectiveDate,
      orgId: w.subject,
    }),
  );
  const replay = await edit();
  expect(replay.status, await replay.clone().text()).toBe(200);
  expect(await replay.json()).toEqual(reply);
  expect(await state()).toEqual(saved);
  narrow();
  expect((await edit()).status).toBe(404);
  expect(await state()).toEqual(saved);
});
