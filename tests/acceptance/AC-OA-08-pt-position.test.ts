/** DEC-1510③ 直接选已有职位，单行仅在测试应用挂载，审批走真实任务。 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { addDays, PART_TIME_BUTTONS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { editFromApproval } from '../../apps/api/src/modules/org-adjustment/approval-edit.js';
import { registerPartTimeRoutes } from '../../apps/api/src/modules/org-adjustment/part-time-routes.js';
import { ORG_ADJUSTMENT_PART_TIME_POLICIES } from '../../apps/api/src/modules/org-adjustment/policy.js';
import type { InstanceView } from './AC-APV-support.js';
import { OA_CONDITIONS, oaNodes } from './AC-OA-approval-support.js';
import { ALL, BASE, onlyPeople } from './AC-OA-head-support.js';
import { ptCrudWorld, type PtCrudWorld } from './AC-OA-pt-crud-support.js';
import { position } from './AC-OA-pt-position-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { tenantApi } from './support/tenant-api.js';

const testDb = useTestDb();
const approval = '/api/tenant/approval';
const pos = 'partTimeItems.positionId';
type Entry = '单行' | '审批';
type Change = { positionId: string } | { endDate: string };

async function task(w: PtCrudWorld, id: string) {
  const actor = await w.person('合成审批人', w.subject);
  const head = await w.person('合成负责人', w.subject);
  await w.setOrgRoles(w.subject, { hrbp: actor.employeeId, head: head.employeeId });
  const nodes = oaNodes([{ editableFields: [pos, 'partTimeItems.endDate'] }]);
  await w.publishedProcess({ approvalType: 'org_adjustment', conditions: OA_CONDITIONS, nodes });
  const submitted = await w.call('POST', `${BASE}/${id}/submit`, { ifMatch: (await w.state(id)).revision, body: {} });
  expect(submitted.status, await submitted.clone().text()).toBe(200);
  const list = await w.call('GET', `${approval}/instances?role=initiated&businessId=${id}`);
  const [instance] = ((await list.json()) as { items: InstanceView[] }).items;
  const detail = await w.call('GET', `${approval}/instances/${instance!.id}`, {}, actor.userId);
  const { revision, tasks } = (await detail.json()) as InstanceView;
  const url = `${approval}/tasks/${tasks.find((t) => t.status === 'pending')!.id}/edit`;
  return { url, revision, actor };
}

async function fixture(entry: Entry, start: 'add' | 'patch' | 'original' | 'replay' | 'moved' = 'add') {
  const w = await ptCrudWorld(testDb().db, 'pt-position');
  const id = await w.draft();
  const api = tenantApi(w.db, {
    authorize: w.authorize,
    clock: w.clock,
    routePolicies: [ORG_ADJUSTMENT_PART_TIME_POLICIES],
    tenantRoutes: [registerPartTimeRoutes],
  });
  const old = await position(w, start === 'moved' ? w.a : w.b);
  const original = start === 'original' || start === 'moved';
  const departmentId = start === 'original' || start === 'replay' ? w.b : w.a;
  const base = { operation: 1, employeeId: w.employeeId, departmentId };
  const add = entry === '单行' && (start === 'add' || start === 'replay');
  const row = add ? null : await w.added(id, { ...base, ...(original && { positionId: old.id }) });
  const pending = entry === '审批' ? await task(w, id) : null;
  const state = () => w.state(id);
  const before = await state();
  const send = (change: Change, idempotencyKey: string = randomUUID()) => {
    if (pending) {
      const [key, value] = Object.entries(change)[0]!;
      const fields = { ['partTimeItems.' + key]: [{ itemId: row!.id, value }] };
      const options = { ifMatch: pending.revision, idempotencyKey, body: { fields } };
      return w.call('POST', pending.url, options, pending.actor.userId);
    }
    const url = `${BASE}/${id}/part-time-items` + (row ? '/' + row.id : '');
    return api.request(row ? 'PATCH' : 'POST', url, {
      tenant: w.tenant.id,
      user: w.hr.id,
      ifMatch: before.revision,
      idempotencyKey,
      body: row ? change : { ...base, ...change },
    });
  };
  const narrow = () => {
    w.access.employment = onlyPeople(w.a, w.employeeId);
  };
  const endDate = addDays(w.head().effectiveDate, 1);
  return { w, id, pending, old, state, before, send, narrow, endDate, success: add ? 201 : 200 };
}

const bytes = async (res: Response) => [res.status, await res.text()];
const reason = (w: PtCrudWorld, key: string) =>
  w.inTenant(async (tx) =>
    resultRows(
      await tx.execute(sql`SELECT outcome,error_code,reason,http_status
        FROM audit_command_failures WHERE command_id=${key}`),
    ),
  );

for (const entry of ['单行', '审批'] as const) {
  const failure = entry === '单行' ? 404 : 400;

  it(`AC-OA-08 ${entry} 陌生、范围外、停用、到期同一步拒绝，失败审计同因`, async () => {
    const { w, send, state, before, narrow } = await fixture(entry);
    const outside = await position(w, w.b);
    const disabled = await position(w, w.a);
    const expired = await position(w, w.a);
    await disabled.next({ enabled: false });
    await expired.next({ stopDate: addDays(w.head().effectiveDate, -1) });
    narrow();
    const replies = [];
    const reasons = [];
    for (const positionId of [randomUUID(), outside.id, disabled.id, expired.id]) {
      const key = randomUUID();
      replies.push(await bytes(await send({ positionId }, key)));
      reasons.push(await reason(w, key));
    }
    expect(replies[0]![0]).toBe(failure);
    expect(replies).toEqual(Array(4).fill(replies[0]));
    expect(reasons[0]).toHaveLength(1);
    expect(reasons).toEqual(Array(4).fill(reasons[0]));
    expect(await state()).toEqual(before);
  });

  it(`AC-OA-08 ${entry} 新选职位不可达先于按钮、部门和职位字段 403`, async () => {
    const { w, send, state, before, narrow } = await fixture(entry, 'patch');
    const outside = await position(w, w.b);
    const valid = await position(w, w.a);
    narrow();
    const missing = await bytes(await send({ positionId: randomUUID() }));
    expect(missing[0]).toBe(failure);
    const button = entry === '单行' ? PART_TIME_BUTTONS.direct : 'EditApprovalIngApply';
    for (const [set, code] of [
      [w.access.deniedButtons, button],
      [w.access.deniedFields, 'departmentId'],
      ...(entry === '单行' ? [[w.access.deniedFields, pos] as const] : []),
      [w.access.deniedFields, 'positionId'],
    ] as const) {
      set.add(code);
      expect((await send({ positionId: valid.id })).status).toBe(403);
      expect(await bytes(await send({ positionId: outside.id }))).toEqual(missing);
      set.delete(code);
    }
    expect(await state()).toEqual(before);
  });

  it.each(['停用', '到期'])(`AC-OA-08 ${entry} 原职位%s仍能换掉或只改结束日，失去原部门范围则拒绝`, async (mode) => {
    for (const replace of [false, true]) {
      const { w, id, send, state, before, old, narrow, endDate } = await fixture(entry, 'original');
      await old.next(mode === '停用' ? { enabled: false } : { stopDate: addDays(w.head().effectiveDate, -1) });
      const change = replace ? { positionId: (await position(w, w.b)).id } : { endDate };
      const missing = await bytes(await send({ positionId: randomUUID() }));
      narrow();
      expect(await bytes(await send(change))).toEqual(missing);
      expect(missing[0]).toBe(failure);
      expect(await state()).toEqual(before);
      w.access.employment = ALL;
      // DEC-1595：到期后只改结束日仍会保留原职位，此时已无生效日归属。
      if (mode === '到期' && !replace) {
        const head = await w.stored(id);
        const rejected = await send(change);
        expect(rejected.status, await rejected.clone().text()).toBe(400);
        expect(await state()).toEqual(before);
        expect(await w.stored(id)).toEqual(head);
        continue;
      }
      const res = await send(change);
      expect(res.status, await res.clone().text()).toBe(200);
      expect((await state()).rows[0]).toMatchObject(change);
    }
  });

  it.each(['换部门', '停用'])(`AC-OA-08 ${entry} 首次成功后职位%s按原范围重放，收回原范围后拒绝`, async (mode) => {
    const { w, send, state, success, narrow } = await fixture(entry, 'replay');
    const chosen = await position(w, w.b);
    const key = randomUUID();
    const replay = () => send({ positionId: chosen.id }, key);
    const first = await replay();
    expect(first.status, await first.clone().text()).toBe(success);
    const reply = await first.json();
    const saved = await state();
    expect(saved.rows[0]?.positionId).toBe(chosen.id);
    // 目标部门仍是乙。换到第三个部门后保留甲乙，只收回新部门，重放不能解析现在的职位。
    await chosen.next(mode === '换部门' ? { orgId: w.subject } : { enabled: false });
    const scope = onlyPeople(w.a, w.employeeId);
    w.access.employment = { ...scope, terms: [...scope.terms!, ...onlyPeople(w.b, w.employeeId).terms!] };
    const kept = await replay();
    expect(kept.status, await kept.clone().text()).toBe(success);
    expect(await kept.json()).toEqual(reply);
    narrow();
    expect((await replay()).status).toBe(404);
    expect(await state()).toEqual(saved);
  });
}

it('DEC-1510④ 审批中心先验提交列，组织调整适配器内先验职位可达性再验申请单字段', async () => {
  const { w, id, pending, send, before, state, narrow } = await fixture('审批');
  const outside = await position(w, w.b);
  const valid = await position(w, w.a);
  narrow();
  w.access.deniedFields.add(pos);
  const blocked = await bytes(await send({ positionId: randomUUID() }));
  expect(blocked[0]).toBe(403);
  expect(await bytes(await send({ positionId: outside.id }))).toEqual(blocked);
  const ctx = {
    tenantId: w.tenant.id,
    userId: pending!.actor.userId,
    timezone: w.tenant.timezone,
    now: w.clock(),
    commandId: randomUUID(),
    expectedRevision: before.revision,
    exitEditAuthorize: w.authorize,
  };
  const edit = (value: string) =>
    w.inTenant((tx) => editFromApproval(tx, ctx, id, { [pos]: [{ itemId: before.rows[0]!.id, value }] }));
  await expect(edit(valid.id)).rejects.toMatchObject({ status: 403 });
  await expect(edit(outside.id)).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
  expect(await state()).toEqual(before);
});

// DEC-1595：旧职在合法建行（审批则在提交）后才移到乙，甲始终是兼职目标。
for (const entry of ['单行', '审批'] as const) {
  it.each(['停用', '到期'])(
    `AC-OA-08 ${entry} 仅撤原职位移入的乙，%s后换职和改结束日仍与陌生职位同形`,
    async (mode) => {
      const { w, send, state, before, old, narrow, endDate } = await fixture(entry, 'moved');
      const replacement = await position(w, w.a);
      const patch = mode === '停用' ? { enabled: false } : { stopDate: addDays(w.head().effectiveDate, -1) };
      await old.next({ orgId: w.b, ...patch });
      const missing = await bytes(await send({ positionId: randomUUID() }));
      expect(missing[0]).toBe(entry === '单行' ? 404 : 400);
      narrow();
      expect.soft(await bytes(await send({ endDate }))).toEqual(missing);
      expect(await bytes(await send({ positionId: replacement.id }))).toEqual(missing);
      expect(await state()).toEqual(before);
    },
  );

  it.each(['换部门', '停用'])(`AC-OA-08 ${entry} 新职位%s后重放换职，只撤首次旧职的乙仍拒绝`, async (mode) => {
    const { w, send, state, old, narrow } = await fixture(entry, 'moved');
    await old.next({ orgId: w.b });
    const chosen = await position(w, w.a);
    const key = randomUUID();
    const replay = () => send({ positionId: chosen.id }, key);
    const first = await replay();
    expect(first.status, await first.clone().text()).toBe(200);
    const reply = await first.json();
    const saved = await state();
    expect(saved.rows[0]).toMatchObject({ departmentId: w.a, positionId: chosen.id });

    // 当前两个职位都不在乙。重放若重新查版本，会漏掉首次旧侧的乙。
    await old.next({ orgId: w.a });
    await chosen.next(mode === '换部门' ? { orgId: w.subject } : { enabled: false });
    const a = onlyPeople(w.a, w.employeeId);
    const b = onlyPeople(w.b, w.employeeId);
    w.access.employment = { ...a, orgIds: [w.a, w.b], terms: [...a.terms!, ...b.terms!] };
    const retained = await replay();
    expect(retained.status).toBe(200);
    expect(await retained.json()).toEqual(reply);
    narrow();
    expect((await replay()).status).toBe(404);
    expect(await state()).toEqual(saved);
  });
}
