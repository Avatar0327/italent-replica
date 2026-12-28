/** AC-OA-08 / 15 / 35 / 42，DEC-1539：改行后按原命令实际判过的依据复核现权。 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { addDays, MODULE_OBJECTS, PART_TIME_BUTTONS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { applyPartTimeItem } from '../../apps/api/src/modules/org-adjustment/part-time-items.js';
import { FORM_ID, transferWorld, type TransferWorld } from './AC-OA-11cb-support.js';
import { estWorld, type EstWorld } from './AC-OA-11e-support.js';
import { BASE, expectError, only } from './AC-OA-head-support.js';
import { newOrg, rename } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const routes = ['submit', 'rebase', 'resubmit'] as const;
type Route = (typeof routes)[number];
const REASON = 'transferItems.reasonCode';
const missing = { error: { code: 'NOT_FOUND', message: '组织调整申请不存在' } };

async function success(res: Response, status = 200) {
  expect(res.status, await res.clone().text()).toBe(status);
  return (await res.json()) as Record<string, unknown>;
}

/** 给 `revoke` 时，首次执行前先收权用新键取一次回错 `outside`，恢复权限后再做首次成功。 */
async function start(w: TransferWorld | EstWorld, id: string, route: Route, revoke?: () => void) {
  if (route === 'resubmit') {
    await w.submitted(id);
    await w.acted(id, w.hrbp, 'reject');
  }
  const instance = route === 'resubmit' ? await w.instance(id) : undefined;
  const path = instance ? `/api/tenant/approval/instances/${instance.id}/resubmit` : `${BASE}/${id}/${route}`;
  const ifMatch = instance?.revision ?? (await w.revisionOf(id));
  const key = randomUUID();
  const send = (idempotencyKey: string = key) => w.call('POST', path, { ifMatch, idempotencyKey, body: {} });
  let outside: unknown[] = [];
  if (revoke) {
    const { org, deniedFields } = w.access;
    w.access.deniedFields = new Set(deniedFields);
    revoke();
    const refused = await send(randomUUID());
    outside = [refused.status, await refused.json()];
    Object.assign(w.access, { org, deniedFields });
  }
  const first = await success(await send());
  const edit = async () => {
    if (route === 'submit') await success(await w.withdraw(id));
    if (instance) await w.acted(id, w.hrbp, 'reject');
  };
  const state = async () => ({
    head: await w.stored(id),
    transfers: await w.transferRows(id),
    audits: await w.audits(id),
    version: await w.businessVersion(id),
  });
  const replay = async () => {
    const before = await state();
    const body = await success(await send());
    expect(body).toEqual(instance ? await w.instance(id) : first);
    expect(await state()).toEqual(before);
    return body;
  };
  const denied = async (status = 403) => {
    const before = await state();
    await expectError(await send(), status, status === 403 ? 'FORBIDDEN' : 'NOT_FOUND');
    expect(await state()).toEqual(before);
  };
  return { key, send, first, outside, edit, replay, denied };
}

async function transferCase(route: Route, dateSensitive = false) {
  const w = await transferWorld(testDb().db, 'f773a-transfer');
  const { id, effectiveDate } = await w.created(w.headBody({ adjustmentRange: [w.a, w.b] }));
  if (dateSensitive) {
    await w.inTenant((tx) =>
      tx.execute(sql`INSERT INTO transfer_reasons(tenant_id,code,name,effective_date)
        VALUES (${w.tenant.id},'lateral','合成原因',${effectiveDate})`),
    );
  }
  const employee = await w.staff(w.a);
  const body = w.transferBody(employee, { orgId: w.b }, { reasonCode: 'lateral' });
  const itemId = (await w.transfer(id, body)).items[0]!.id;
  return { w, id, effectiveDate, itemId, ...(await start(w, id, route)) };
}

it.each(routes)('DEC-1539 a1 / a2 / a4 / a6 %s 清空调动原因后先保权重放，再收回原因写权', async (route) => {
  const { w, id, itemId, edit, replay, denied } = await transferCase(route);
  await edit();
  await success(await w.patchTransfer(id, itemId, { reasonCode: null }));
  await replay();
  w.access.deniedFields.add(REASON);
  await denied();
});

async function positionItem(w: EstWorld, body: object) {
  const { id } = w.view;
  const result = await success(
    await w.call('POST', `${BASE}/${id}/position-items`, { ifMatch: await w.revisionOf(id), body }),
    201,
  );
  return (result.items as { id: string }[])[0]!.id;
}

async function deletePosition(w: EstWorld, row: string) {
  const { id } = w.view;
  await success(await w.call('DELETE', `${BASE}/${id}/position-items/${row}`, { ifMatch: await w.revisionOf(id) }));
}

async function expectIncomplete(w: TransferWorld | EstWorld, call: Awaited<ReturnType<typeof start>>, path: string) {
  const incomplete = randomUUID();
  await w.inTenant((tx) =>
    tx.execute(sql`INSERT INTO command_ledger (tenant_id,command_id,request_hash,response_status,response_body)
      SELECT tenant_id,${incomplete},request_hash,response_status,response_body #- ${path}::text[]
      FROM command_ledger WHERE command_id=${call.key}`),
  );
  const res = await call.send(incomplete);
  expect([res.status, await res.json()], path).toEqual([404, missing]);
}

for (const route of routes) {
  it.each(['职位', '编制'])(`DEC-1539 a3 / a4 / a6 ${route} 删除%s行，收回对象写权`, async (section) => {
    const w = await estWorld(testDb().db, 'f773a-objects');
    const position = section === '职位';
    if (!position) await w.capacity(w.a, 5);
    const row = position
      ? await positionItem(w, { adjustType: 1, name: '合成职位', orgId: w.a, postId: w.post.id })
      : await w.estAdd({ operation: 2, orgId: w.a, delta: 1 });
    const call = await start(w, w.view.id, route);
    await call.edit();
    if (position) await deletePosition(w, row);
    else await success(await w.estSend('DELETE', `/${row}`));
    await call.replay();
    const index = route === 'rebase' ? 0 : 1;
    if (position) await expectIncomplete(w, call, `{authorized,${index},button}`);
    await expectIncomplete(w, call, `{authorized,${index},writes,1}`);
    await expectIncomplete(w, call, `{authorized,${index},anchors}`);
    const op = position
      ? `object.create@${MODULE_OBJECTS.jobPosition.code}`
      : `object.update@${MODULE_OBJECTS.establishment.code}`;
    w.access.deniedOps = new Set([op]);
    await call.denied();
  });
}

for (const route of ['rebase', 'resubmit'] as const) {
  it(`DEC-1539 a5c ${route} 改生效日和主体，首次原因只在原日期可用，随后收回原主体范围`, async () => {
    const { w, id, effectiveDate, itemId, edit, replay, denied } = await transferCase(route, true);
    await edit();
    await success(await w.deleteTransfer(id, itemId));
    const patch = { approvalSubjectOrgId: w.b, effectiveDate: addDays(effectiveDate, -1) };
    await success(await w.patch(id, patch, await w.revisionOf(id)));
    await replay();
    w.access.main = only(w.b);
    await denied(404);
  });
}

it.each(['name', 'orgItems.name'])('DEC-1539 a4 重提删组织行后收回 %s 写权', async (field) => {
  const w = await transferWorld(testDb().db, 'f773a-org');
  const { id, itemId } = await w.draft(rename(w.a));
  const call = await start(w, id, 'resubmit');
  await call.edit();
  await success(await w.deleteItem(id, itemId));
  await call.replay();
  w.access.deniedFields.add(field);
  await call.denied();
});

it('DEC-1539 a4 重提删兼职行后收回直接新增按钮', async () => {
  const w = await transferWorld(testDb().db, 'f773a-part');
  const { id } = await w.created(w.headBody({ adjustmentRange: [w.a, w.b] }));
  const employeeId = await w.staff(w.a);
  // 片 5 前兼职写路由未开放，只有造行与删行走同一租户的写服务，整单和审批动作均走 HTTP。
  const change = async (itemId: string | null) => {
    const ctx = {
      tenantId: w.tenant.id,
      userId: w.hr.id,
      timezone: w.tenant.timezone,
      expectedRevision: await w.revisionOf(id),
      commandId: randomUUID(),
      now: w.clock(),
    };
    return w.inTenant((tx) =>
      applyPartTimeItem(tx, w, ctx, {
        id,
        itemId,
        operation: itemId ? 'delete' : 'add',
        input: itemId ? {} : { operation: 1, employeeId, departmentId: w.b },
      }),
    );
  };
  const row = await change(null);
  expect(row.status).toBe(201);
  const call = await start(w, id, 'resubmit');
  await call.edit();
  expect((await change((row.body as { change: { after: { id: string } } }).change.after.id)).status).toBe(200);
  await call.replay();
  w.access.deniedButtons.add(PART_TIME_BUTTONS.direct);
  await call.denied();
});

it.each([false, true])('DEC-1539 a5 / a5b 删调动与复制职位行，正式来源换组织=%s，收回首次组织范围', async (move) => {
  const w = await estWorld(testDb().db, 'f773a-anchor');
  const { id } = w.view;
  const source = await w.position(w.src, '合成来源职位');
  const positionItemId = await positionItem(w, { adjustType: 4, sourcePositionId: source.id, orgId: w.b });
  const body = w.transferBody(await w.staff(w.a), { orgId: w.b }, { positionItemId });
  const transfer = (await w.transfer(id, body)).items[0]!.id;
  const call = await start(w, id, 'rebase');
  await success(await w.deleteTransfer(id, transfer));
  await deletePosition(w, positionItemId);
  if (move) await w.editPosition(source.id, { orgId: w.a });
  await call.replay();
  await expectIncomplete(w, call, '{transfers,positions,0}');
  await expectIncomplete(w, call, '{transfers,references,0,anchors,0}');
  w.access.org = only(w.subject, w.a, w.b);
  await call.denied(404);
  const [stored] = await w.inTenant(async (tx) =>
    resultRows<{ transfers: unknown }>(
      await tx.execute(
        sql`SELECT response_body->'transfers' AS transfers FROM command_ledger WHERE command_id=${call.key}`,
      ),
    ),
  );
  expect(stored?.transfers).toMatchObject({
    positions: [expect.objectContaining({ id: positionItemId, sourcePositionId: source.id })],
    references: [expect.objectContaining({ positionItemId, anchors: expect.arrayContaining([w.src, w.b]) })],
  });
});

it('DEC-1539 a6 仅引用正式职位的手写调动行删去后，本单新增搬走职位的明细不影响原键', async () => {
  const w = await estWorld(testDb().db, 'f773a-move');
  const { id } = w.view;
  const position = await w.position(w.b, '合成直接引用');
  const body = w.transferBody(await w.staff(w.a), { orgId: w.b }, { positionId: position.id });
  const transfer = (await w.transfer(id, body)).items[0]!.id;
  const call = await start(w, id, 'rebase');
  await success(await w.deleteTransfer(id, transfer));
  await positionItem(w, { adjustType: 2, targetPositionId: position.id, orgId: w.a });
  await call.replay();
});

it.each(routes)('DEC-1539 a7 %s 台账缺依据、条数不符或串单均按申请不存在处理', async (route) => {
  const call = await transferCase(route);
  const { w, key, send } = call;
  for (const path of [
    '{transfers}',
    '{transfers,rows,0}',
    '{transfers,rows,0,adjustmentId}',
    '{transfers,rows,0,reasonCode}',
    '{authorized}',
    '{partTime}',
    '{partTime,effectiveDate}',
    '{partTime,approvalSubjectOrgId}',
  ]) {
    await expectIncomplete(w, call, path);
  }
  const other = randomUUID();
  await w.inTenant((tx) =>
    tx.execute(sql`INSERT INTO command_ledger (tenant_id,command_id,request_hash,response_status,response_body)
      SELECT tenant_id,${other},request_hash,response_status,
        jsonb_set(response_body,'{transfers,rows,0,adjustmentId}',to_jsonb(${randomUUID()}::text))
      FROM command_ledger WHERE command_id=${key}`),
  );
  const res = await send(other);
  expect([res.status, await res.json()]).toEqual([404, missing]);
});

it.each(routes)('DEC-1539 a8 %s 首次、重放和命令回查均不暴露首次授权依据', async (route) => {
  const { w, key, first, replay, id } = await transferCase(route);
  const summary = await success(await w.call('GET', `/api/tenant/commands/${key}/result`));
  expect(summary).toEqual({
    commandId: key,
    status: 'succeeded',
    commandType:
      route === 'resubmit' ? 'POST /api/tenant/approval/instances/:id/resubmit' : `POST ${BASE}/:id/${route}`,
    businessType: null,
    businessId: route === 'submit' ? id : null,
    revision: route === 'resubmit' ? null : first.revision,
    httpStatus: 200,
    completedAt: expect.any(String),
  });
  for (const body of [first, await replay(), summary]) {
    expect(body).not.toHaveProperty('counts');
    expect(JSON.stringify(body)).not.toMatch(
      /"(transfers|authorized|partTime|anchors|writes|sourceOrg|positionRows)":/,
    );
  }
  const [stored] = await w.inTenant(async (tx) =>
    resultRows<{ body: unknown }>(
      await tx.execute(sql`SELECT response_body AS body FROM command_ledger WHERE command_id=${key}`),
    ),
  );
  expect(stored?.body).toMatchObject({ transfers: { rows: [expect.objectContaining({ reasonCode: 'lateral' })] } });
});

it.each(routes)('DEC-1540 %s 删行后表单停用部门输入，原键报 400，业务数据和首次成功记录不变', async (route) => {
  const { w, id, itemId, key, edit, replay, send } = await transferCase(route);
  const ledger = () =>
    w.inTenant(async (tx) =>
      resultRows<{ response_status: number }>(
        await tx.execute(sql`SELECT * FROM command_ledger WHERE command_id=${key}`),
      ),
    );
  const original = await ledger();
  expect(original).toEqual([expect.objectContaining({ response_status: 200 })]);
  await edit();
  await success(await w.deleteTransfer(id, itemId));
  await replay();
  await success(
    await w.call('PUT', `/api/tenant/employment/transfers/forms/${FORM_ID}`, {
      ifMatch: 0,
      body: { name: '合成跨部门调动', group: 'transfer', fieldModes: { 'preset:departmentId': 'absent' } },
    }),
  );
  const business = () =>
    w.inTenant(async (tx) =>
      resultRows(
        await tx.execute(sql`
        SELECT to_jsonb(a) head,
          (SELECT jsonb_agg(t ORDER BY seq) FROM org_adjustment_transfer_items t WHERE adjustment_id=a.id) transfers,
          (SELECT jsonb_agg(i ORDER BY id) FROM approval_instances i WHERE business_id=a.id) approvals,
          (SELECT count(*) FROM audit_events) changes
        FROM org_adjustments a WHERE a.id=${id}`),
      ),
    );
  const before = await business();
  expect(before).toHaveLength(1);
  const result = await send();
  await expectError(result, 400, 'VALIDATION_FAILED');
  expect(await result.json()).toEqual({
    error: { code: 'VALIDATION_FAILED', message: '当前表单不允许编辑此任职字段' },
  });
  expect(await business()).toEqual(before);
  expect(await ledger()).toEqual(original);
  const summary = await success(await w.call('GET', `/api/tenant/commands/${key}/result`));
  expect(summary).toMatchObject({ commandId: key, status: 'succeeded', httpStatus: 200 });
});

it('DEC-1539 a7 整单刷新缺首次组织行或范围字段也按申请不存在处理', async () => {
  const w = await transferWorld(testDb().db, 'f773a-rebase-org');
  const { id } = await w.draft(rename(w.a));
  const call = await start(w, id, 'rebase');
  await call.replay();
  for (const path of ['{items}', '{items,0}', '{items,0,targetOrgId}', '{items,0,parentOrgId}']) {
    await expectIncomplete(w, call, path);
  }
});

it('DEC-1539 a7 重提缺首次审批实例标识按申请不存在处理', async () => {
  const call = await transferCase('resubmit');
  await expectIncomplete(call.w, call, '{instanceId}');
});

it.each([true, false])('DEC-1539 整单刷新删新增组织行，收回首次上级范围=%s', async (revoke) => {
  const w = await transferWorld(testDb().db, 'f773a-rebase-parent');
  const { id, itemId } = await w.draft(newOrg(w.a));
  const originalScope = w.access.org;
  w.access.org = only(w.subject, w.b);
  const refused = await w.rebaseAll(id);
  const outside = [refused.status, await refused.json()];
  expect(outside).toEqual([404, missing]);
  w.access.org = originalScope;

  const call = await start(w, id, 'rebase');
  const ledger = () =>
    w.inTenant(async (tx) =>
      resultRows<{ response_status: number; response_body: unknown }>(
        await tx.execute(sql`SELECT * FROM command_ledger WHERE command_id=${call.key}`),
      ),
    );
  const original = await ledger();
  expect(original).toEqual([expect.objectContaining({ response_status: 200 })]);
  expect(call.first).toEqual({ adjustmentId: id, revision: await w.revisionOf(id), items: [] });
  await success(await w.deleteItem(id, itemId));
  if (revoke) w.access.org = only(w.subject, w.b);
  const business = async () => ({
    head: await w.stored(id),
    items: await w.rows(id),
    audits: await w.audits(id),
    itemAudits: await w.itemAudits(id),
  });
  const before = await business();
  const res = await call.send();
  const body = await res.json();
  expect([res.status, body]).toEqual(revoke ? outside : [200, call.first]);
  expect(await business()).toEqual(before);
  expect(await ledger()).toEqual(original);
  const summary = await success(await w.call('GET', `/api/tenant/commands/${call.key}/result`));
  expect(summary).toMatchObject({ status: 'succeeded', httpStatus: 200 });
  for (const result of [call.first, body, summary]) {
    expect(JSON.stringify(result)).not.toMatch(/"rebaseOrg(Ids|Count)":/);
    expect(JSON.stringify(result)).not.toContain(w.a);
  }
  if (revoke) return;
  expect(original[0]?.response_body).toMatchObject({ rebaseOrgIds: [w.a], rebaseOrgCount: 1 });
  for (const path of ['{rebaseOrgIds}', '{rebaseOrgIds,0}', '{rebaseOrgCount}']) {
    await expectIncomplete(w, call, path);
  }
  const blank = randomUUID();
  await w.inTenant((tx) =>
    tx.execute(sql`INSERT INTO command_ledger (tenant_id,command_id,request_hash,response_status,response_body)
      SELECT tenant_id,${blank},request_hash,response_status,jsonb_set(response_body,'{rebaseOrgIds,0}','""')
      FROM command_ledger WHERE command_id=${call.key}`),
  );
  const invalid = await call.send(blank);
  expect([invalid.status, await invalid.json()]).toEqual([404, missing]);
  await (await start(w, id, 'rebase')).replay();
});

type Revoke = (w: TransferWorld, renamed: string, department: string) => void;

/**
 * 首次成功后删掉全部明细，先保权重放（对照），再收权重放：回错须与首次就无权时逐字相同，业务数据与台账首次记录不变。
 * 改名组织与调动目标部门都是调整范围内组织的下级，收回其中一个的范围不会先被当前单头的范围复核拦下。
 */
async function expectFirstOrder(route: Route, withTransfer: boolean, status: number, revoke: Revoke) {
  const w = await transferWorld(testDb().db, 'f773a-order');
  const renamed = await w.org(`改名下级${randomUUID()}`, w.a);
  const department = await w.org(`目标下级${randomUUID()}`, w.a);
  const { id, itemId } = await w.draft(rename(renamed));
  const transferIds: string[] = [];
  if (withTransfer) {
    const body = w.transferBody(await w.staff(w.a), { orgId: department }, { reasonCode: 'lateral' });
    transferIds.push((await w.transfer(id, body)).items[0]!.id);
  }
  const call = await start(w, id, route, () => revoke(w, renamed, department));
  expect(call.outside).toEqual(status === 404 ? [404, missing] : [403, expect.anything()]);
  await call.edit();
  for (const transferId of transferIds) await success(await w.deleteTransfer(id, transferId));
  await success(await w.deleteItem(id, itemId));
  await call.replay();

  const state = async () => ({
    head: await w.stored(id),
    items: await w.rows(id),
    transfers: await w.transferRows(id),
    audits: [await w.audits(id), await w.itemAudits(id), await w.transferAudits(id)],
    version: await w.businessVersion(id),
    ledger: await w.inTenant(async (tx) =>
      resultRows(await tx.execute(sql`SELECT * FROM command_ledger WHERE command_id=${call.key}`)),
    ),
  });
  const before = await state();
  expect(before).toMatchObject({ items: [], transfers: [], ledger: [{ response_status: 200 }] });
  revoke(w, renamed, department);
  const res = await call.send();
  expect([res.status, await res.json()]).toEqual(call.outside);
  expect(await state()).toEqual(before);
}

it('DEC-1539 P2-1 提交后撤回删改名行，只收回 orgItems.name 写权，原键仍按首次依据拒绝', async () => {
  await expectFirstOrder('submit', false, 403, (w) => w.access.deniedFields.add('orgItems.name'));
});

it.each(['rebase', 'resubmit'] as const)(
  'DEC-1539 P2-2 %s 删改名行与调动行，同时收回改名组织范围和调动原因写权，先回申请不存在',
  async (route) => {
    await expectFirstOrder(route, true, 404, (w, _renamed, department) => {
      w.access.org = only(w.subject, w.a, w.b, department);
      w.access.deniedFields.add(REASON);
    });
  },
);

it.each(['orgItems.name', 'name'])(
  'DEC-1539 P2-2 重提删行后同时收回 %s 写权和调动目标部门范围，先回组织字段无权',
  async (field) => {
    await expectFirstOrder('resubmit', true, 403, (w, renamed) => {
      w.access.org = only(w.subject, w.a, w.b, renamed);
      w.access.deniedFields.add(field);
    });
  },
);

it('DEC-1539 P3-1 整单刷新删改名行后收回目标组织范围，回错与首次就无权时一致', async () => {
  await expectFirstOrder('rebase', false, 404, (w, _renamed, department) => {
    w.access.org = only(w.subject, w.a, w.b, department);
  });
});
