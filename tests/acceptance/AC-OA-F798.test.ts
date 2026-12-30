/** F-798，DEC-1585③ / 1591。只在测试应用挂载兼职写入口，整单与审批走原路由。 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { addDays, PART_TIME_BUTTONS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { bumpPartTimeRevision } from '../../apps/api/src/modules/employment/part-time/store.js';
import { registerPartTimeRoutes } from '../../apps/api/src/modules/org-adjustment/part-time-routes.js';
import { ORG_ADJUSTMENT_PART_TIME_POLICIES } from '../../apps/api/src/modules/org-adjustment/policy.js';
import { deactivationWorld, type DeactivationWorld } from './AC-OA-33-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { ALL, BASE, only, onlyPeople } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { insertPartTimeRecord } from './AC-PT-support.js';
import { tenantApi } from './support/tenant-api.js';

const db = useTestDb();
const dept = 'partTimeItems.departmentId';
const pos = 'partTimeItems.positionId';
const reason = 'VALIDATION_FAILED';
const full = '职位必须属于任职部门';
const generic = '有无权查看的内容未通过校验';
const views = [
  { label: '均可见', hidden: [] },
  { label: '仅职位', hidden: [dept] },
  { label: '仅部门', hidden: [pos] },
  { label: '均隐藏', hidden: [dept, pos] },
];

async function setup() {
  const editableFields = [dept, pos, 'effectiveDate', 'positionItems.orgId'];
  const w = await deactivationWorld(db().db, 'f798', { nodes: oaNodes([{ editableFields }]) });
  const { id, effectiveDate } = w.view;
  const api = tenantApi(w.db, {
    authorize: w.authorize,
    clock: w.clock,
    routePolicies: [ORG_ADJUSTMENT_PART_TIME_POLICIES],
    tenantRoutes: [registerPartTimeRoutes],
  });
  const employeeId = await w.staff(w.a);
  const position = await w.position(w.b, '合成兼职岗');
  const base = { operation: 1, employeeId };
  const body = { ...base, departmentId: w.b, positionId: position.id };
  const url = `${BASE}/${id}`;
  const send = async (payload: object, itemId?: string, idempotencyKey = randomUUID(), revision?: number) =>
    api.request(itemId ? 'PATCH' : 'POST', url + '/part-time-items' + (itemId ? '/' + itemId : ''), {
      tenant: w.tenant.id,
      user: w.hr.id,
      body: payload,
      ifMatch: revision ?? (await w.revisionOf(id)),
      idempotencyKey,
    });
  const save = async (payload: object = body) => saved(await send(payload));
  const move = () => w.editPosition(position.id, { orgId: w.src, effectiveDate });
  const addPosition = async (org: object) =>
    saved(
      await w.call('POST', url + '/position-items', {
        ifMatch: await w.revisionOf(id),
        body: { adjustType: 1, name: '合成单内岗', postId: w.post.id, ...org },
      }),
    );
  const changePosition = async (itemId: string) =>
    ok(
      await w.call('PATCH', url + '/position-items/' + itemId, {
        ifMatch: await w.revisionOf(id),
        body: { orgId: w.src },
      }),
    );
  return { w, id, effectiveDate, employeeId, position, base, body, send, save, move, addPosition, changePosition };
}

async function ok(res: Response, status = 200) {
  expect(res.status, await res.clone().text()).toBe(status);
}

async function saved(res: Response) {
  await ok(res, 201);
  return ((await res.json()) as { items: [{ id: string }] }).items[0].id;
}

function snapshot(w: DeactivationWorld) {
  return w.inTenant(async (tx) =>
    resultRows(
      await tx.execute(sql`SELECT to_jsonb(a) AS head,
      (SELECT jsonb_agg(p ORDER BY seq) FROM org_adjustment_part_time_items p WHERE adjustment_id=a.id) AS rows,
      (SELECT jsonb_agg(i ORDER BY id) FROM approval_instances i WHERE business_id=a.id) AS approvals,
      (SELECT count(*) FROM audit_events WHERE action LIKE 'org-adjustment.%') AS audits
      FROM org_adjustments a WHERE a.id=${w.view.id}`),
    ),
  );
}

function issue(itemId: string, field = 'positionId', visible = true) {
  return {
    section: 'partTime',
    itemId,
    seq: 1,
    reason,
    message: visible ? full : generic,
    ...(visible && { fields: { [field]: full } }),
  };
}

async function rejected(
  w: DeactivationWorld,
  send: () => Promise<Response>,
  { itemId, field = 'positionId', visible = true }: { itemId?: string; field?: string; visible?: boolean } = {},
) {
  const before = await snapshot(w);
  const res = await send();
  await ok(res, 400);
  const text = await res.text();
  const detail = itemId ? { items: [issue(itemId, field, visible)] } : visible ? { fields: { [field]: full } } : {};
  expect(JSON.parse(text).error).toEqual({
    code: reason,
    message: visible ? full : generic,
    details: { reason, ...detail },
  });
  expect(await snapshot(w)).toEqual(before);
  return text;
}

async function noDetails(w: DeactivationWorld, text: string, positionId: string) {
  expect(text).not.toMatch(/职位|部门|position|department|"fields?"|合成兼职岗|合成单内岗/i);
  for (const value of [w.b, w.src, positionId, (await w.orgAt(w.b))!.name, (await w.orgAt(w.src))!.name])
    expect(text).not.toContain(value);
}

it.each(views)('AC-OA-F798 V1/4/10 新增错配，$label，失败审计统一原因码', async ({ hidden }) => {
  const { w, send, body, position } = await setup();
  w.access.hiddenFields = new Set(hidden);
  const key = randomUUID();
  const add = () => send({ ...body, departmentId: w.src }, undefined, key);
  const text = await rejected(w, add, { visible: !hidden.length });
  if (hidden.length) await noDetails(w, text, position.id);
  const failures = await w.inTenant(async (tx) =>
    resultRows(await tx.execute(sql`SELECT error_code,reason FROM audit_command_failures WHERE command_id=${key}`)),
  );
  expect(failures).toEqual([{ error_code: reason, reason }]);
});

it('AC-OA-F798 V1/2 只改部门被拒，同批换成相符的职位可保存', async () => {
  const { w, save, send } = await setup();
  const item = await save();
  const other = await w.position(w.src, '合成新岗');
  await rejected(w, () => send({ departmentId: w.src }, item));
  const patch = { departmentId: w.src, positionId: other.id };
  const res = await send(patch, item);
  await ok(res);
  expect(await res.json()).toMatchObject({ items: [{ id: item, ...patch }] });
});

it('AC-OA-F798 V1/7 转移行的职位换部门，单行刷新拒绝，提交优先报基线冲突，整单刷新后只报错配', async () => {
  const { w, id, body, save, move, employeeId, effectiveDate } = await setup();
  const tenantId = w.tenant.id;
  const partTimeRecordId = await w.inTenant((tx) =>
    insertPartTimeRecord(tx, {
      tenantId,
      employeeId,
      departmentId: w.a,
      startDate: addDays(effectiveDate, -3),
      endDate: null,
    }),
  );
  const itemId = await save({ ...body, operation: 3, partTimeRecordId });
  await move();
  await w.inTenant((tx) => bumpPartTimeRevision(tx, { tenantId }, { id: partTimeRecordId, employeeId, revision: 1 }));
  const conflict = await w.submit(id);
  await ok(conflict, 409);
  expect(await conflict.json()).toMatchObject({
    error: { details: { items: [{ itemId, reason: 'ORG_ADJUSTMENT_BASELINE_CHANGED' }] } },
  });
  await rejected(w, () => w.rebaseItem(id, itemId, undefined, 'partTime'));
  await ok(await w.rebaseAll(id));
  expect((await w.checked(id)).errors).toEqual([issue(itemId)]);
});

it('AC-OA-F798 V3 目标是本单新增组织，正式职位不匹配', async () => {
  const { w, id, base, position, send } = await setup();
  const departmentItemId = (await w.item(id, newOrg(w.b))).items[0]!.id;
  await rejected(w, () => send({ ...base, departmentItemId, positionId: position.id }));
});

it.each(['正式部门', '本单新增部门'])('AC-OA-F798 V3 职位明细与%s按同类 ID 比较', async (target) => {
  const { w, id, base, send, save, addPosition } = await setup();
  const orgItemId = target === '正式部门' ? undefined : (await w.item(id, newOrg(w.b))).items[0]!.id;
  const positionItemId = await addPosition(orgItemId ? { orgItemId } : { orgId: w.b });
  const draft = { ...base, positionItemId };
  const other = orgItemId
    ? { departmentItemId: (await w.item(id, newOrg(w.b))).items[0]!.id }
    : { departmentId: w.src };
  await rejected(w, () => send({ ...draft, ...other }), { field: 'positionItemId' });
  await save({ ...draft, ...(orgItemId ? { departmentItemId: orgItemId } : { departmentId: w.b }) });
  expect((await w.checked(id)).valid).toBe(true);
});

it.each(views)('AC-OA-F798 V3/4/7/8 职位明细改挂后重放、刷新和整单检查，$label', async ({ hidden }) => {
  const { w, id, base, send, addPosition, changePosition } = await setup();
  const positionItemId = await addPosition({ orgId: w.b });
  const revision = await w.revisionOf(id);
  const key = randomUUID();
  const add = () => send({ ...base, departmentId: w.b, positionItemId }, undefined, key, revision);
  const first = await add();
  const itemId = await saved(first.clone());
  await changePosition(positionItemId);
  const before = await snapshot(w);
  const replay = await add();
  await ok(replay, 201);
  expect(await replay.json()).toEqual(await first.json());
  expect(await snapshot(w)).toEqual(before);
  await ok(await w.rebaseAll(id));
  w.access.hiddenFields = new Set(hidden);
  const field = 'positionItemId';
  const visible = !hidden.length;
  const error = await rejected(w, () => w.rebaseItem(id, itemId, undefined, 'partTime'), { field, visible });
  const checked = await w.checked(id);
  expect(checked.errors).toEqual([issue(itemId, field, visible)]);
  const submit = await rejected(w, () => w.submit(id), { itemId, field, visible });
  if (!visible) await noDetails(w, error + JSON.stringify(checked) + submit, positionItemId);
});

it('AC-OA-F798 V3/9 范围外与不存在同一 404，先于字段、按钮、调整范围和归属', async () => {
  const { w, employeeId, base, body, addPosition, send } = await setup();
  const ref = await addPosition({ orgId: w.src });
  const target = { ...base, departmentId: w.b };
  const missing = async (input: object) => {
    const res = await send({ ...target, ...input });
    await ok(res, 404);
    return res.text();
  };
  w.access.org = only(w.a, w.b, w.subject);
  expect(await missing({ positionItemId: ref })).toEqual(await missing({ positionItemId: randomUUID() }));
  w.access.org = ALL;
  w.access.employment = onlyPeople(w.a, employeeId);
  w.access.deniedFields.add(pos);
  w.access.deniedButtons.add(PART_TIME_BUTTONS.direct);
  const request = { ...body, departmentId: w.a };
  expect(await missing(request)).toEqual(await missing({ ...request, positionId: randomUUID() }));
  w.access.employment = ALL;
  await ok(await send(request), 403);
  w.access.deniedFields.clear();
  await ok(await send(request), 403);
  w.access.deniedButtons.clear();
  const outside = await send({ ...body, departmentId: w.subject });
  await ok(outside, 400);
  expect(await outside.json()).toMatchObject({ error: { details: { reason: 'ORG_ADJUSTMENT_OUT_OF_RANGE' } } });
});

it.each(views)('AC-OA-F798 V4/5 保存后职位换部门，检查与提交均列出兼职行，$label', async ({ hidden }) => {
  const { w, id, position, save, move } = await setup();
  const itemId = await save();
  await move();
  w.access.hiddenFields = new Set(hidden);
  const visible = !hidden.length;
  const checked = await w.checked(id);
  expect(checked).toMatchObject({ valid: false, errors: [issue(itemId, 'positionId', visible)] });
  const text = await rejected(w, () => w.submit(id), { itemId, visible });
  if (!visible) await noDetails(w, JSON.stringify(checked) + text, position.id);
});

it('AC-OA-F798 V5 最新版到期，旧版仍覆盖生效日也不能回退', async () => {
  const { w, id, position, save, effectiveDate } = await setup();
  const itemId = await save();
  await w.editPosition(position.id, {
    effectiveDate: addDays(effectiveDate, -2),
    stopDate: addDays(effectiveDate, -1),
  });
  expect((await w.checked(id)).errors).toEqual([issue(itemId)]);
  await rejected(w, () => w.submit(id), { itemId });
});

it('AC-OA-F798 V5 原职位停用但仍属该部门，改结束日与提交均允许', async () => {
  const { w, id, position, save, send, effectiveDate } = await setup();
  const itemId = await save();
  await w.editPosition(position.id, { effectiveDate, enabled: false });
  expect(await w.enabledOf(position.id)).toBe(false);
  await ok(await send({ endDate: addDays(effectiveDate, 1) }, itemId));
  expect((await w.checked(id)).valid).toBe(true);
  await w.submitted(id);
});

it.each(['重提', '同意'])('AC-OA-F798 V5 %s前职位转出，按行拒绝', async (action) => {
  const { w, id, save, move } = await setup();
  const itemId = await save();
  await w.submitted(id);
  if (action === '重提') await w.acted(id, w.hrbp, 'reject');
  await move();
  const send = () => (action === '重提' ? w.instanceAction(id, 'resubmit') : w.act(id, w.hrbp, 'approve'));
  await rejected(w, send, { itemId });
});

it.each([true, false])('AC-OA-F798 V6 审批编辑只改部门，职位可见=%s', async (visible) => {
  const { w, id, save } = await setup();
  const itemId = await save();
  await w.submitted(id);
  if (!visible) w.access.hiddenByUser.set(w.hrbp.userId, new Set([pos]));
  const fields = { [dept]: [{ itemId, value: w.src }] };
  await rejected(w, () => w.act(id, w.hrbp, 'edit', { fields }), { itemId, visible });
});

it.each(['转入', '转出'])('AC-OA-F798 V6 审批同批改期并选职位，按新生效日判定%s', async (change) => {
  const { w, id, save, effectiveDate } = await setup();
  const itemId = await save();
  const next = addDays(effectiveDate, 2);
  const incoming = change === '转入';
  const selected = await w.position(incoming ? w.src : w.b, '合成改期岗');
  await w.editPosition(selected.id, { effectiveDate: next, orgId: incoming ? w.b : w.src });
  await w.submitted(id);
  const fields = { effectiveDate: next, [pos]: [{ itemId, value: selected.id }] };
  const edit = () => w.act(id, w.hrbp, 'edit', { fields });
  if (!incoming) return void (await rejected(w, edit, { itemId }));
  await ok(await edit());
  expect((await w.stored(id))!.effective_date).toBe(next);
  expect((await w.checked(id)).valid).toBe(true);
});

it('AC-OA-F798 V6 审批同批改职位明细所属部门，按候选明细列兼职行问题', async () => {
  const { w, id, save, base, addPosition } = await setup();
  const ref = await addPosition({ orgId: w.b });
  const itemId = await save({ ...base, departmentId: w.b, positionItemId: ref });
  await w.submitted(id);
  const fields = { 'positionItems.orgId': [{ itemId: ref, value: w.src }] };
  await rejected(w, () => w.act(id, w.hrbp, 'edit', { fields }), { itemId, field: 'positionItemId' });
});

it.each(['新建', '修改', '单行刷新'])('AC-OA-F798 V8 %s成功后职位换部门，同键回首次结果，库不变', async (action) => {
  const { w, id, body, move, send, save, base, position } = await setup();
  const item = action === '新建' ? undefined : await save(action === '修改' ? { ...base, departmentId: w.b } : body);
  const revision = await w.revisionOf(id);
  const key = randomUUID();
  const replay = () =>
    action === '单行刷新'
      ? w.call('POST', `${BASE}/${id}/items/partTime/${item}/rebase`, {
          ifMatch: revision,
          idempotencyKey: key,
          body: {},
        })
      : send(item ? { positionId: position.id } : body, item, key, revision);
  const first = await replay();
  await ok(first, action === '新建' ? 201 : 200);
  await move();
  const before = await snapshot(w);
  const again = await replay();
  await ok(again, first.status);
  expect(await again.json()).toEqual(await first.json());
  expect(await snapshot(w)).toEqual(before);
});

async function refreshFixture() {
  const { w, id, employeeId, effectiveDate, base, save, send } = await setup();
  const position = await w.position(w.a, '合成刷新职位');
  const itemId = await save({ ...base, departmentId: w.a, positionId: position.id });
  const revision = await w.revisionOf(id);
  const move = () => w.editPosition(position.id, { effectiveDate, orgId: w.b });
  const refresh = (row = itemId, idempotencyKey = randomUUID()) =>
    w.call('POST', `${BASE}/${id}/items/partTime/${row}/rebase`, { ifMatch: revision, idempotencyKey, body: {} });
  const patch = () => send({ endDate: addDays(effectiveDate, 1) }, itemId);
  const a = onlyPeople(w.a, employeeId);
  const b = onlyPeople(w.b, employeeId);
  const both = { ...a, orgIds: [w.a, w.b], terms: [...a.terms!, ...b.terms!] };
  return { w, itemId, revision, position, effectiveDate, move, refresh, patch, a, both };
}

it.each(['仅撤乙', '另撤职位字段写权', '另撤兼职按钮'])(
  'AC-OA-F798 R1 职位移至乙后%s，单行刷新与修改、刷新陌生行逐字同一 404',
  async (mode) => {
    const { w, move, patch, refresh, a, both } = await refreshFixture();
    await move();
    w.access.employment = a;
    if (mode === '另撤职位字段写权') w.access.deniedFields.add(pos);
    if (mode === '另撤兼职按钮') w.access.deniedButtons.add(PART_TIME_BUTTONS.direct);
    const before = await snapshot(w);
    const bytes = async (res: Response) => [res.status, await res.text()];
    const missing = await bytes(await refresh(randomUUID()));
    expect(missing).toEqual([404, '{"error":{"code":"NOT_FOUND","message":"组织调整明细不存在"}}']);
    expect(await bytes(await patch())).toEqual(missing);
    expect(await bytes(await refresh())).toEqual(missing);
    if (mode !== '仅撤乙') {
      w.access.employment = both;
      await ok(await refresh(), 403);
    }
    expect(await snapshot(w)).toEqual(before);
  },
);

it('AC-OA-F798 R1 职位移至乙，甲乙均可达时单行刷新仍按职位字段报 400', async () => {
  const { w, move, refresh, both } = await refreshFixture();
  await move();
  w.access.employment = both;
  await rejected(w, refresh);
});

it('AC-OA-F798 R1 只见甲时单行刷新合规行成功，职位移出后原键原版本仍回首次结果', async () => {
  const { w, itemId, revision, move, refresh, a } = await refreshFixture();
  w.access.employment = a;
  const key = randomUUID();
  const first = await refresh(itemId, key);
  await ok(first);
  const body = await first.json();
  expect(body).toMatchObject({ revision: revision + 1, items: [{ id: itemId }] });
  expect(first.headers.get('etag')).toBe(`"${revision + 1}"`);
  const replay = async () => {
    const before = await snapshot(w);
    const res = await refresh(itemId, key);
    await ok(res);
    expect(res.headers.get('etag')).toBe(first.headers.get('etag'));
    expect(await res.json()).toStrictEqual(body);
    expect(await snapshot(w)).toEqual(before);
  };
  await replay();
  await move();
  await replay();
});

it.each(['停用', '到期'])('AC-OA-F798 R1 单行刷新原职位%s，范围内仍按生效日归属处理', async (mode) => {
  const { w, position, effectiveDate, refresh, a } = await refreshFixture();
  w.access.employment = a;
  if (mode === '停用') {
    await w.editPosition(position.id, { effectiveDate, enabled: false });
    await ok(await refresh());
  } else {
    await w.editPosition(position.id, {
      effectiveDate: addDays(effectiveDate, -2),
      stopDate: addDays(effectiveDate, -1),
    });
    await rejected(w, refresh);
  }
});
