/** F-795，DEC-1575①、DEC-1576：手工调动引用已有职位，按单据生效日判归属。 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { addDays } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { setup as headWorld, storedRows } from './AC-OA-02-05-support.js';
import { deactivationWorld, populatedWorld, type DeactivationWorld } from './AC-OA-33-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { BASE, expectError, only } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';
import { reader } from './AC-OA-read-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const db = useTestDb();
const POSITION = 'transferItems.positionId';
const DEPARTMENT = 'transferItems.departmentId';
const FULL = '职位必须属于任职部门';
const HIDDEN = '有无权查看的内容未通过校验';

async function setup(label: string) {
  const w = await deactivationWorld(db().db, label, {
    nodes: oaNodes([{ editableFields: [DEPARTMENT, POSITION] }]),
  });
  const { id, effectiveDate } = w.view;
  const employee = await w.staff(w.a);
  const position = await w.position(w.b, '合成目标职位');
  const body = (orgId = w.b) => w.transferBody(employee, { orgId }, { positionId: position.id });
  const save = async () => (await w.transfer(id, body())).items[0]!.id;
  const move = (date = effectiveDate) => w.editPosition(position.id, { effectiveDate: date, orgId: w.src });
  return { w, id, employee, position, body, save, move };
}

// 拒绝时整行、基线、单据和审批版本都不变，不能留下明细审计。
async function snapshot(w: DeactivationWorld) {
  const { id } = w.view;
  return w.inTenant(async (tx) =>
    resultRows(
      await tx.execute(sql`SELECT to_jsonb(a) AS head,
        (SELECT jsonb_agg(t ORDER BY seq) FROM org_adjustment_transfer_items t WHERE adjustment_id=a.id) AS rows,
        (SELECT jsonb_agg(i ORDER BY id) FROM approval_instances i WHERE business_id=a.id) AS approvals,
        (SELECT count(*) FROM audit_events WHERE object_type='org-adjustment-transfer-item'
          AND coalesce(after->>'adjustmentId', before->>'adjustmentId')=a.id::text) AS audits
      FROM org_adjustments a WHERE a.id=${id}`),
    ),
  );
}

async function rejected(w: DeactivationWorld, send: () => Promise<Response>, visible = true) {
  const before = await snapshot(w);
  const res = await send();
  const text = await res.text();
  expect(res.status, text).toBe(400);
  expect(await snapshot(w)).toEqual(before);
  const { error } = JSON.parse(text);
  expect(error).toMatchObject({ code: 'VALIDATION_FAILED', message: visible ? FULL : HIDDEN });
  if (visible) expect(text).toContain('positionId');
  return text;
}

it('AC-OA-F795 V1 审批编辑只换部门，原职位不属于新部门，400 且审批版本不变', async () => {
  const { w, id, save } = await setup('f795-edit');
  const itemId = await save();
  await w.submitted(id);
  const fields = { [DEPARTMENT]: [{ itemId, value: w.src }] };
  await rejected(w, () => w.act(id, w.hrbp, 'edit', { fields }));
});

it('AC-OA-F795 V1 单行刷新时已有职位换了部门，400 且不接纳新基线', async () => {
  const { w, id, employee, save, move } = await setup('f795-row');
  const itemId = await save();
  await move();
  await w.inTenant((tx) => tx.execute(sql`UPDATE employment_employees SET revision=revision+1 WHERE id=${employee}`));
  await rejected(w, () => w.rebaseItem(id, itemId, undefined, 'transfer'));
});

it('AC-OA-F795 V1 新建时职位在生效日当天换部门，以当天版本拒绝原部门、接受新部门', async () => {
  const { w, id, move, body } = await setup('f795-add');
  await move();
  await rejected(w, () => w.addTransfer(id, body()));
  await w.transfer(id, body(w.src));
});

it('AC-OA-F795 V1 生效日后才换部门，按生效日版本允许新建和提交', async () => {
  const { w, id, move, save } = await setup('f795-later');
  await move(addDays(w.view.effectiveDate, 1));
  await save();
  await w.submitted(id);
});

const views = [
  { label: '全可见', hide: [] },
  { label: '仅职位', hide: [DEPARTMENT] },
  { label: '仅部门', hide: [POSITION] },
  { label: '均隐藏', hide: [POSITION, DEPARTMENT] },
];

async function noDetails(text: string, w: DeactivationWorld, position: { id: string; name: string }) {
  expect(text).not.toMatch(/职位|部门|position|department|"fields?"/i);
  for (const value of [
    position.id,
    position.name,
    w.b,
    w.src,
    (await w.orgAt(w.b))!.name,
    (await w.orgAt(w.src))!.name,
  ])
    expect(text).not.toContain(value);
}

it.each(views)('AC-OA-F795 V1/V2/V8 修改只传部门，保留原职位，$label', async ({ label, hide }) => {
  const { w, id, save, position } = await setup('f795-patch-' + label);
  const itemId = await save();
  w.access.hiddenFields = new Set(hide);
  if (hide.includes(POSITION)) {
    w.access.deniedFields.add(POSITION);
    const read = await reader(w).itemsRes(id, 'transfer');
    expect(read.status).toBe(200);
    const { items } = (await read.json()) as { items: { id: string }[] };
    expect(items).toMatchObject([{ id: itemId }]);
    expect(items[0]).not.toHaveProperty('positionId');
  }
  const patch = { department: { orgId: w.src } };
  const text = await rejected(w, () => w.patchTransfer(id, itemId, patch), !hide.length);
  if (hide.length) await noDetails(text, w, position);
});

it('AC-OA-F795 V3 新增组织不能直接搭配现有职位，陌生组织明细仍先回 404', async () => {
  const { w, id, body } = await setup('f795-new-org');
  const org = (await w.item(id, newOrg(w.b))).items[0]!;
  const send = (itemId: string) => w.addTransfer(id, { ...body(), department: { itemId } });
  expect((await send(randomUUID())).status).toBe(404);
  await rejected(w, () => send(org.id));
});

it('AC-OA-F795 V1 无写权、范围外和陌生部门仍先按原授权拒绝', async () => {
  const { w, id, body } = await setup('f795-authority');
  w.access.deniedFields.add(POSITION);
  expect((await w.addTransfer(id, body(w.src))).status).toBe(403);
  w.access.deniedFields.clear();
  w.access.org = only(w.a, w.b);
  const outside = await w.addTransfer(id, body(w.src));
  const missing = await w.addTransfer(id, body(randomUUID()));
  expect([outside.status, missing.status]).toEqual([404, 404]);
  expect(await outside.text()).toEqual(await missing.text());
});

it('AC-OA-F795 V1 陌生正式职位按归属不符回 400，陌生职位明细仍回 404', async () => {
  const { w, id, body } = await setup('f795-missing');
  const before = await snapshot(w);
  const unknown = randomUUID();
  await rejected(w, () => w.addTransfer(id, { ...body(), positionId: unknown }));
  const reference = await w.addTransfer(id, { ...body(), positionId: null, positionItemId: unknown });
  expect(reference.status).toBe(404);
  expect(await reference.text()).not.toContain(FULL);
  expect(await snapshot(w)).toEqual(before);
});

function expire(w: DeactivationWorld, positionId: string) {
  const { effectiveDate } = w.view;
  return w.editPosition(positionId, {
    effectiveDate: addDays(effectiveDate, -2),
    stopDate: addDays(effectiveDate, -1),
  });
}

for (const action of ['新建', '只换职位']) {
  it.each(views)(`AC-OA-F795 V1/V8 ${action}四种不符的正式职位回执逐字段相同，$label`, async ({ label, hide }) => {
    const { w, id, body, save } = await setup(`f795-uniform-${action}-${label}`);
    const inside = await w.position(w.a, '合成范围内其他部门职位');
    const outside = await w.position(w.src, '合成范围外职位');
    const expired = await w.position(w.b, '合成到期职位');
    await expire(w, expired.id);
    const itemId = action === '新建' ? undefined : await save();
    w.access.org = only(w.a, w.b);
    w.access.position = only(w.a, w.b);
    w.access.hiddenFields = new Set(hide);
    const send = (positionId: string) =>
      itemId ? w.patchTransfer(id, itemId, { positionId }) : w.addTransfer(id, { ...body(), positionId });
    const before = await snapshot(w);
    const text = await rejected(w, () => send(inside.id), !hide.length);
    if (hide.length) await noDetails(text, w, inside);
    const expected = { status: 400, body: JSON.parse(text) };
    for (const [kind, positionId] of Object.entries({ 范围外: outside.id, 陌生: randomUUID(), 失效: expired.id })) {
      const res = await send(positionId);
      expect.soft({ status: res.status, body: await res.json() }, kind).toEqual(expected);
    }
    expect(await snapshot(w)).toEqual(before);
  });
}

it('AC-OA-F795 V1 生效日已失效的职位单行刷新同样回 400，单据不变', async () => {
  const { w, id, position, save } = await setup('f795-expired-refresh');
  const itemId = await save();
  await expire(w, position.id);
  const text = await rejected(w, () => w.rebaseItem(id, itemId, undefined, 'transfer'));
  const other = await w.position(w.src, '合成其他部门职位');
  const patch = await rejected(w, () => w.patchTransfer(id, itemId, { positionId: other.id }));
  expect(JSON.parse(text)).toEqual(JSON.parse(patch));
});

it.each(['新建', '审批编辑'])(
  'AC-OA-F795 V8 %s错配失败，撤回职位查看权后按命令 ID 查审计只见通用码',
  async (action) => {
    const { w, id, body, save } = await setup('f795-audit-' + action);
    const commandId = randomUUID();
    const user = action === '新建' ? w.hr.id : w.hrbp.userId;
    const send = (path: string, ifMatch: number, payload: unknown) =>
      rejected(w, () => w.call('POST', path, { ifMatch, idempotencyKey: commandId, body: payload }, user));
    let text: string;
    if (action === '新建') {
      text = await send(`${BASE}/${id}/transfer-items`, await w.revisionOf(id), body(w.src));
    } else {
      const itemId = await save();
      await w.submitted(id);
      const instance = await w.instance(id);
      const task = instance.tasks.find((row) => row.status === 'pending')!;
      const fields = { [DEPARTMENT]: [{ itemId, value: w.src }] };
      text = await send(`/api/tenant/approval/tasks/${task.id}/edit`, instance.revision, { fields });
    }
    w.access.hiddenByUser.set(user, new Set([POSITION]));
    const audit = await w.call('GET', `/api/tenant/audit/command-failures?commandId=${commandId}`, {}, user);
    expect(audit.status).toBe(200);
    const reason = 'VALIDATION_FAILED';
    expect.soft(await audit.json()).toMatchObject({ items: [{ commandId, errorCode: reason, reason }] });
    const { details } = JSON.parse(text).error;
    expect.soft(details.reason).toBe(reason);
    if (action === '审批编辑') expect(details.items).toMatchObject([{ reason }]);
  },
);

it.each(['提交', '重提'])('AC-OA-F795 V4 %s检查与失败响应的错配行和顶层只用通用码', async (action) => {
  const { w, id, save, move } = await setup('f795-reason-' + action);
  const itemId = await save();
  if (action === '重提') {
    await w.submitted(id);
    await w.acted(id, w.hrbp, 'reject');
  }
  await move();
  const reason = 'VALIDATION_FAILED';
  const row = { ...issue(itemId, 1, true), reason };
  if (action === '提交') expect.soft((await w.checked(id)).errors).toMatchObject([row]);
  const text = await rejected(w, () => (action === '提交' ? w.submit(id) : w.instanceAction(id, 'resubmit')));
  expect(JSON.parse(text).error.details).toMatchObject({ reason, items: [row] });
});

it('AC-OA-F795 V4 提交后职位搬走，直接同意被拒且审批版本不变', async () => {
  const { w, id, save, move } = await setup('f795-approve');
  await save();
  await w.submitted(id);
  const { revision } = await w.instance(id);
  await move();
  await rejected(w, () => w.act(id, w.hrbp, 'approve'));
  expect((await w.instance(id)).revision).toBe(revision);
});

it('AC-OA-F795 V4/V6 职位搬走后新键整单刷新成功，提交检查仍指出该行', async () => {
  const { w, id, save, move } = await setup('f795-rebase-new');
  const itemId = await save();
  await move();
  const res = await w.call('POST', `${BASE}/${id}/rebase`, {
    ifMatch: await w.revisionOf(id),
    idempotencyKey: randomUUID(),
    body: {},
  });
  expect(res.status, await res.clone().text()).toBe(200);
  expect(await w.checked(id)).toMatchObject({ valid: false, errors: [issue(itemId, 1, true)] });
});

function issue(itemId: string, seq: number, visible: boolean) {
  const message = visible ? FULL : HIDDEN;
  return { section: 'transfer', itemId, seq, message, ...(visible && { fields: { positionId: FULL } }) };
}

it.each(views)('AC-OA-F795 V4/V8 存量错配只列第 2 行，校验和提交均按两字段裁剪，$label', async ({ label, hide }) => {
  const { w, id, employee, position } = await setup('f795-submit-' + label);
  await w.seed(id, await w.staff(w.a));
  const itemId = await w.seed(id, employee, { departmentId: w.src, positionId: position.id });
  w.access.hiddenFields = new Set(hide);
  const before = await snapshot(w);
  const checked = await w.checked(id);
  const expected = issue(itemId, 2, !hide.length);
  expect.soft(checked).toMatchObject({ valid: false, errors: [expected] });
  const text = await rejected(w, () => w.submit(id), !hide.length);
  expect(JSON.parse(text).error.details.items).toMatchObject([expected]);
  if (hide.length) {
    await noDetails(text, w, position);
    await noDetails(JSON.stringify(checked), w, position);
  }
  expect(await snapshot(w)).toEqual(before);
});

it.each(views)('AC-OA-F795 V4/V8 审批中心退回后职位换部门，重提列出行问题，$label', async ({ label, hide }) => {
  const { w, id, save, position, move } = await setup('f795-re-' + label);
  const itemId = await save();
  await w.submitted(id);
  await w.acted(id, w.hrbp, 'reject');
  await move();
  w.access.hiddenFields = new Set(hide);
  const text = await rejected(w, () => w.instanceAction(id, 'resubmit'), !hide.length);
  expect(JSON.parse(text).error.details.items).toMatchObject([issue(itemId, 1, !hide.length)]);
  if (hide.length) await noDetails(text, w, position);
});

it('AC-OA-F795 V8 审批节点看不到职位，改部门时顶层与行问题都用通用提示', async () => {
  const { w, id, save, position } = await setup('f795-edit-hidden');
  const itemId = await save();
  await w.submitted(id);
  w.access.hiddenByUser.set(w.hrbp.userId, new Set([POSITION]));
  const fields = { [DEPARTMENT]: [{ itemId, value: w.src }] };
  const text = await rejected(w, () => w.act(id, w.hrbp, 'edit', { fields }), false);
  await noDetails(text, w, position);
});

it('AC-OA-F795 V5 新组织引用本单新增职位仍能保存和提交', async () => {
  const { w, id, employee } = await setup('f795-ref');
  const orgItemId = (await w.item(id, newOrg(w.b))).items[0]!.id;
  const res = await w.call('POST', `${BASE}/${id}/position-items`, {
    ifMatch: await w.revisionOf(id),
    body: { adjustType: 1, name: '合成新增职位', postId: w.post.id, orgItemId },
  });
  expect(res.status, await res.clone().text()).toBe(201);
  const { items } = (await res.json()) as { items: { id: string }[] };
  await w.transfer(id, w.transferBody(employee, { itemId: orgItemId }, { positionItemId: items[0]!.id }));
  await w.submitted(id);
});

it('AC-OA-F795 V5 停用转移生成后职位换部门，仍按生成依据变化报 409', async () => {
  const { w, tSrc } = await populatedWorld(db().db, 'f795-stop');
  const res = await w.addStop();
  expect(res.status, await res.clone().text()).toBe(201);
  expect(await w.transfers()).toContainEqual(
    expect.objectContaining({ generated_by_item_id: expect.any(String), position_id: tSrc.id }),
  );
  await w.editPosition(tSrc.id, { orgId: w.a, effectiveDate: w.view.effectiveDate });
  const checked = await w.checked(w.view.id);
  expect(checked.errors.length).toBeGreaterThan(0);
  expect(checked.errors.every((row) => row.reason === 'ORG_ADJUSTMENT_BASELINE_CHANGED')).toBe(true);
  await expectError(await w.submit(w.view.id), 409, 'CONFLICT', 'ORG_ADJUSTMENT_BASELINE_CHANGED');
});

it('AC-OA-F795 V5 换负责人生成行沿用原规则，不作为手工调动校验', async () => {
  const { w, view, headChange } = await headWorld(db().db, 'f795-head');
  await w.item(view.id, headChange());
  const rows = await storedRows(w, view.id);
  expect(rows).toHaveLength(3);
  expect(rows.every((row) => row.generated_by_item_id)).toBe(true);
  await w.submitted(view.id);
});

it('AC-OA-F795 V5 换负责人生成行保留原职位，外部搬走后不套用手工行校验', async () => {
  const { w, id, position, move } = await setup('f795-head-position');
  const personInChargeId = await w.hireIn(w.b, position.id);
  const source = await w.item(id, {
    entry: 'detail.change',
    adjustType: 2,
    targetOrgId: w.b,
    personInChargeId,
    transferOldHeadSubordinates: false,
    adjustNewHeadManager: true,
    newHeadManagerId: await w.staff(w.a),
  });
  await move();
  expect(await w.transfers()).toMatchObject([
    { generated_by_item_id: source.items[0]!.id, department_id: w.b, position_id: position.id },
  ]);
  await w.submitted(id);
});

it.each(['新建', '修改', '审批编辑', '单行刷新'])(
  'AC-OA-F795 V1/V6 %s 首次相符成功，职位换部门后同键仍返回首次结果',
  async (action) => {
    const { w, id, save, body, move, employee, position } = await setup('f795-replay-' + action);
    const key = randomUUID();
    const url = `${BASE}/${id}`;
    async function command() {
      const send =
        (path: string, payload: unknown, ifMatch: number, method = 'POST', user = w.hr.id) =>
        () =>
          w.call(method, path, { body: payload, ifMatch, idempotencyKey: key }, user);
      if (action === '新建') return send(url + '/transfer-items', body(), await w.revisionOf(id));
      if (action === '单行刷新') {
        const itemId = await save();
        return send(`${url}/items/transfer/${itemId}/rebase`, {}, await w.revisionOf(id));
      }
      const itemId = await w.seed(id, employee);
      if (action === '修改')
        return send(`${url}/transfer-items/${itemId}`, { positionId: position.id }, await w.revisionOf(id), 'PATCH');
      await w.submitted(id);
      const instance = await w.instance(id);
      const task = instance.tasks.find((row) => row.status === 'pending')!;
      const fields = { [POSITION]: [{ itemId, value: position.id }] };
      return send(`/api/tenant/approval/tasks/${task.id}/edit`, { fields }, instance.revision, 'POST', w.hrbp.userId);
    }
    const send = await command();
    const first = await send();
    expect(first.status, await first.clone().text()).toBe(action === '新建' ? 201 : 200);
    expect(await w.transfers()).toMatchObject([{ department_id: w.b, position_id: position.id }]);
    await move();
    const before = await snapshot(w);
    const replay = await send();
    expect(replay.status, await replay.clone().text()).toBe(first.status);
    expect(await replay.json()).toEqual(await first.json());
    expect(await snapshot(w)).toEqual(before);
  },
);

it('AC-OA-F795 V7 审批通过后职位换部门，执行仍拒绝且不改任职', async () => {
  const { w, id, save, move, employee } = await setup('f795-exec');
  await save();
  await w.approve();
  const before = await w.recordOf(employee);
  await move();
  expect((await w.run()).completed).toEqual([id]);
  expect(await w.transferRows(id)).toMatchObject([
    { execution_result: 2, execution_reason: 'VALIDATION_FAILED', created_business_id: null },
  ]);
  const messages = await w.inTenant(async (tx) =>
    resultRows(
      await tx.execute(sql`SELECT execution_message FROM org_adjustment_transfer_items WHERE adjustment_id=${id}`),
    ),
  );
  expect(messages).toEqual([{ execution_message: FULL }]);
  expect(await w.recordOf(employee)).toEqual(before);
});

it.each(['submit', 'resubmit', 'rebase'])(
  'AC-OA-F795 V6 %s 整单成功后职位换部门，同键不新增归属校验',
  async (action) => {
    const { w, id, save, move } = await setup('f795-whole-' + action);
    await save();
    if (action === 'resubmit') {
      await w.submitted(id);
      await w.acted(id, w.hrbp, 'reject');
    }
    const instance = action === 'resubmit' ? await w.instance(id) : undefined;
    const url = instance ? `/api/tenant/approval/instances/${instance.id}/resubmit` : `${BASE}/${id}/${action}`;
    const options = { ifMatch: instance?.revision ?? (await w.revisionOf(id)), idempotencyKey: randomUUID(), body: {} };
    const first = await w.call('POST', url, options);
    expect(first.status, await first.clone().text()).toBe(200);
    await move();
    const before = await snapshot(w);
    const replay = await w.call('POST', url, options);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual(instance ? await w.instance(id) : await first.json());
    expect(await snapshot(w)).toEqual(before);
  },
);
