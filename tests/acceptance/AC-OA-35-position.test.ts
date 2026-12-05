import { randomUUID } from 'node:crypto';
import { approvalTasks, eq, sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { createJobObject, updateJobObject } from '../../apps/api/src/modules/job/write-service.js';
import { FORM_ID, TRANSFER_TYPE, transferWorld } from './AC-OA-11cb-support.js';
import { POSITION, realPositionWorld } from './AC-OA-35-position-permission-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { E } from './AC-OA-exec-support.js';
import { BASE, expectError, MAIN, only } from './AC-OA-head-support.js';
import { newOrg, stop } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();

async function fixture(label: string, edit: boolean | string[] = false) {
  const editableFields = Array.isArray(edit) ? edit : ['positionItems.name'];
  const w = await transferWorld(
    testDb().db,
    label,
    edit
      ? {
          nodes: oaNodes([{ editableFields }, { editableFields, editMode: 'separate' }]),
        }
      : {},
  );
  const jobContext = {
    tenantId: w.tenant.id,
    timezone: w.tenant.timezone,
    userId: w.hr.id,
    now: w.clock(),
    expectedRevision: 0,
    commandId: randomUUID(),
  };
  const post = await w.inTenant((tx) =>
    createJobObject(tx, jobContext, 'posts', { name: '合成职务', startDate: '2020-01-01' }),
  );
  const view = await w.created(w.headBody({ adjustmentRange: [w.a, w.b] }));
  const url = `${BASE}/${view.id}`;
  const send = async (method: string, suffix: string, body?: unknown, ifMatch?: number, idempotencyKey?: string) =>
    w.call(method, url + suffix, { ifMatch: ifMatch ?? (await w.stored(view.id))!.revision, body, idempotencyKey });
  const position = (to: { orgId: string } | { orgItemId: string }, name = '合成职位') =>
    send('POST', '/position-items', { adjustType: 1, name, postId: post.id, ...to });
  async function addPosition(to: Parameters<typeof position>[0]) {
    const res = await position(to);
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { items: { id: string }[] }).items[0]!.id;
  }
  const rows = () =>
    w.inTenant(async (tx) =>
      resultRows<{
        id: string;
        created_position_id: string | null;
        execution_result: number;
        execution_reason: string | null;
      }>(
        await tx.execute(sql`SELECT id, created_position_id, execution_result, execution_reason
    FROM org_adjustment_position_items WHERE adjustment_id=${view.id} ORDER BY seq`),
      ),
    );
  return { w, view, url, send, position, addPosition, rows, post, jobContext };
}

it('AC-OA-35-position 现有调动接口按业务校验拒绝不存在的同单职位引用', async () => {
  const { w, view } = await fixture('oa35-missing-pos');
  const employee = await w.staff(w.a);
  const missing = await w.addTransfer(
    view.id,
    w.transferBody(employee, { orgId: w.b }, { positionItemId: randomUUID() }),
  );
  expect(missing.status, await missing.clone().text()).toBe(404);
  expect(await w.transferRows(view.id)).toEqual([]);
});

it.each([false, true])('AC-OA-35-position 新组织、职位、调动依赖链，源组织失败=%s', async (fail) => {
  const { w, view, addPosition, rows, post } = await fixture('oa35-pos');
  const code = `OAP-${randomUUID()}`;
  const org = (await w.item(view.id, newOrg(w.b, { code }))).items[0]!;
  const itemId = await addPosition({ orgItemId: org.id });
  const employee = await w.staff(w.a);
  await w.transfer(view.id, w.transferBody(employee, { itemId: org.id }, { positionItemId: itemId, postId: post.id }));
  await w.submitted(view.id);
  await w.acted(view.id, w.hrbp, 'approve');
  await w.acted(view.id, w.head, 'approve');
  if (fail) {
    const taken = await w.call('POST', '/api/tenant/org/organizations', {
      body: { name: '合成编码冲突', code, establishedOn: '2020-01-01', parents: { admin: { parentId: w.b } } },
      ifMatch: 0,
    });
    expect(taken.status).toBe(201);
  } else {
    const outcome = w
      .run({
        hooks: {
          afterGroup(group) {
            if (group.id === itemId) throw new Error('职位提交后中断');
          },
        },
      })
      .then(async (result) => {
        const attempts = await w.inTenant((tx) =>
          tx.execute(sql`SELECT last_error FROM org_adjustment_group_attempts`),
        );
        throw new Error(JSON.stringify({ result, attempts: resultRows(attempts) }));
      });
    await expect(outcome).rejects.toThrow('职位提交后中断');
    w.advance();
  }
  expect((await w.run()).completed).toEqual([view.id]);
  const [row] = await rows();
  const [transfer] = await w.transferRows(view.id);
  if (fail) {
    expect(row).toMatchObject({
      execution_result: 2,
      execution_reason: 'DEPENDENCY_FAILED',
      created_position_id: null,
    });
    expect(transfer).toMatchObject({ execution_result: 2, execution_reason: 'DEPENDENCY_FAILED' });
  } else {
    const actualOrg = (await w.outcomes(view.id)).get(org.id)!.created_org_id;
    expect(row).toMatchObject({ execution_result: 1, created_position_id: expect.any(String) });
    expect(transfer).toMatchObject({ execution_result: 1 });
    await w.inTenant(async (tx) => {
      const [job] = resultRows(
        await tx.execute(sql`SELECT object_id, org_id FROM job_position_versions WHERE name='合成职位'`),
      );
      expect(job).toEqual({ object_id: row!.created_position_id, org_id: actualOrg });
      const [record] = resultRows(
        await tx.execute(sql`SELECT department_id, position_id FROM employment_records
        WHERE employee_id=${employee} AND start_date=${E}::date`),
      );
      expect(record).toEqual({ department_id: actualOrg, position_id: row!.created_position_id });
      const [count] = resultRows(
        await tx.execute(sql`SELECT count(*)::int AS n FROM job_position_versions
        WHERE name='合成职位'`),
      );
      expect(count).toEqual({ n: 1 });
    });
  }
});

it('AC-OA-42-position 保存及改头均禁止职位出范围，非空停用转移仍 409', async () => {
  const { w, view, position, addPosition } = await fixture('oa42-pos');
  await addPosition({ orgId: w.b });
  const revision = (await w.stored(view.id))!.revision;
  await expectError(
    await w.patch(view.id, { adjustmentRange: [w.a] }, revision),
    400,
    'VALIDATION_FAILED',
    'ORG_ADJUSTMENT_OUT_OF_RANGE',
  );
  await expectError(await position({ orgId: w.subject }), 400, 'VALIDATION_FAILED', 'ORG_ADJUSTMENT_OUT_OF_RANGE');
  await w.staff(w.a);
  await expectError(
    await w.addItem(view.id, stop(w.a, { transferTo: { orgId: w.b } })),
    409,
    'CONFLICT',
    'ORG_ADJUSTMENT_TRANSFER_NOT_AVAILABLE',
  );
  expect((await w.stored(view.id))!.revision).toBe(revision);
});

it('职位字段授权、同键重放重验、更新与删除保留命令 revision', async () => {
  const { w, view, send, post } = await fixture('oa35-pos-auth');
  const original = { adjustType: 1, orgId: w.a, name: '旧职位名', postId: post.id };
  const key = randomUUID();
  w.access.deniedFields.add('name');
  await expectError(await send('POST', '/position-items', original), 403, 'FORBIDDEN');
  w.access.deniedFields.clear();
  const saved = await send('POST', '/position-items', original, view.revision, key);
  expect(saved.status, await saved.clone().text()).toBe(201);
  const {
    items: [{ id }],
  } = (await saved.json()) as { items: [{ id: string }] };
  w.access.deniedFields.add('name');
  await expectError(await send('POST', '/position-items', original, view.revision, key), 403, 'FORBIDDEN');
  w.access.deniedFields.clear();
  const changed = await send('PATCH', `/position-items/${id}`, { name: '新职位名' });
  expect(changed.status, await changed.clone().text()).toBe(200);
  const deleted = await send('DELETE', `/position-items/${id}`);
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  expect((await w.stored(view.id))!.revision).toBe(view.revision + 3);
});

it('职位执行按申请人当前组织范围复核并拒绝写入', async () => {
  const { w, view, addPosition, rows } = await fixture('oa35-pos-scope');
  const child = await w.orgOn('撤范围子部门', w.b, '2020-01-01');
  await addPosition({ orgId: child });
  w.access.org = only(w.a, w.b, child);
  await w.submitted(view.id);
  await w.acted(view.id, w.hrbp, 'approve');
  await w.acted(view.id, w.head, 'approve');
  w.access.org = only(w.a, w.b);
  await w.run();
  expect(await rows()).toMatchObject([
    { execution_result: 2, execution_reason: 'APPLICANT_OUT_OF_SCOPE', created_position_id: null },
  ]);
});

it('职位审批编辑更新快照和办理披露，隐藏字段不返回', async () => {
  const { w, view, addPosition, url } = await fixture('oa35-pos-edit', true);
  const itemId = await addPosition({ orgId: w.a });
  await w.submitted(view.id);
  const instance = await w.instance(view.id);
  const task = instance.tasks.find((row) => row.status === 'pending' && row.assigneeUserId === w.hrbp.userId)!;
  const body = { fields: { 'positionItems.name': [{ itemId, value: '审批编辑职位' }] } };
  const editRequest = () =>
    w.call(
      'POST',
      `/api/tenant/approval/tasks/${task.id}/edit`,
      {
        body,
        ifMatch: instance.revision,
        idempotencyKey: editKey,
      },
      w.hrbp.userId,
    );
  const editKey = randomUUID();
  const edit = await editRequest();
  expect(edit.status, await edit.clone().text()).toBe(200);
  w.access.deniedFields.add('name');
  await expectError(await editRequest(), 403, 'FORBIDDEN');
  w.access.deniedFields.clear();
  await w.acted(view.id, w.hrbp, 'approve');
  const later = await w.act(view.id, w.head, 'edit', {
    fields: {
      'positionItems.name': [{ itemId, value: '在途后续修改' }],
    },
  });
  expect(later.status, await later.clone().text()).toBe(200);
  const frozen = await w.call('GET', `${url}/items/position`, {}, w.hrbp.userId);
  expect(frozen.status).toBe(200);
  expect(await frozen.text()).toContain('审批编辑职位');
  const visible = await w.call('GET', `${url}/items/position`);
  expect(visible.status, await visible.clone().text()).toBe(200);
  expect(await visible.text()).toContain('在途后续修改');
  w.access.hiddenFields.add('positionItems.name');
  const hidden = await w.call('GET', `${url}/items/position`);
  expect(hidden.status).toBe(200);
  expect(await hidden.text()).not.toContain('在途后续修改');
});

it('职位变更基线冲突，刷新后执行变更、复制和停用', async () => {
  const { w, view, send, post, jobContext } = await fixture('oa35-position-baseline');
  const create = (name: string) =>
    w.inTenant((tx) =>
      createJobObject(tx, jobContext, 'positions', { name, orgId: w.a, postId: post.id, startDate: '2020-01-01' }),
    );
  const source = await create('职位原名');
  const stopped = await create('待停职位');
  const change = await send('POST', '/position-items', {
    adjustType: 2,
    targetPositionId: source.id,
    name: '单据改名',
  });
  expect(change.status, await change.clone().text()).toBe(201);
  const {
    items: [{ id }],
  } = (await change.json()) as { items: [{ id: string }] };
  await w.inTenant((tx) =>
    updateJobObject(tx, { ...jobContext, expectedRevision: 1 }, 'positions', source.id, {
      effectiveDate: '2026-10-01',
      name: '单外改名',
    }),
  );
  await expectError(await w.submit(view.id), 409, 'CONFLICT', 'ORG_ADJUSTMENT_BASELINE_CHANGED');
  const refreshed = await send('POST', `/items/position/${id}/rebase`, {});
  expect(refreshed.status, await refreshed.clone().text()).toBe(200);
  const copy = await send('POST', '/position-items', { adjustType: 4, sourcePositionId: source.id, orgId: w.b });
  expect(copy.status, await copy.clone().text()).toBe(201);
  const stopRow = await send('POST', '/position-items', { adjustType: 3, targetPositionId: stopped.id });
  expect(stopRow.status, await stopRow.clone().text()).toBe(201);
  await w.submitted(view.id);
  await w.acted(view.id, w.hrbp, 'approve');
  await w.acted(view.id, w.head, 'approve');
  expect((await w.run()).completed).toEqual([view.id]);
  await w.inTenant(async (tx) => {
    const records = resultRows(
      await tx.execute(sql`SELECT object_id, name, org_id, enabled FROM job_position_versions
      WHERE start_date=${E}::date`),
    );
    expect(records).toEqual(
      expect.arrayContaining([
        { object_id: source.id, name: '单据改名', org_id: w.a, enabled: true },
        { object_id: stopped.id, name: '待停职位', org_id: w.a, enabled: false },
        { object_id: expect.any(String), name: '单外改名', org_id: w.b, enabled: true },
      ]),
    );
  });
});

it('职位预览增量按字段裁剪，范围外行在读写出口均不可探测', async () => {
  const { w, url, send, addPosition } = await fixture('oa35-position-preview');
  const item = await addPosition({ orgId: w.b });
  const preview = await w.call('GET', `${url}/preview`);
  expect(preview.status).toBe(200);
  expect(await preview.json()).toMatchObject({
    roots: expect.arrayContaining([expect.objectContaining({ orgId: w.b, positionDelta: 1 })]),
  });
  w.access.hiddenFields.add('positionItems.orgId');
  const hidden = await w.call('GET', `${url}/preview`);
  expect(await hidden.text()).not.toContain('positionDelta');
  w.access.org = only(w.a);
  const hiddenRow = await send('PATCH', `/position-items/${item}`, { name: '不可见修改' });
  const nonexistent = await send('PATCH', `/position-items/${randomUUID()}`, { name: '不可见修改' });
  expect(hiddenRow.status).toBe(404);
  expect(await hiddenRow.json()).toEqual(await nonexistent.json());
  expect(await (await w.call('GET', `${url}/items/position`)).json()).toMatchObject({ items: [] });
});

async function readItems(
  w: Pick<Awaited<ReturnType<typeof transferWorld>>, 'call'>,
  url: string,
  section: 'transfer' | 'position',
  user?: string,
) {
  const response = await w.call('GET', `${url}/items/${section}`, {}, user);
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { items: Record<string, unknown>[] }).items;
}

async function realPositionFixture(label: string, approval = false) {
  const w = await realPositionWorld(testDb().db, label, approval);
  const view = await w.newAdjustment();
  const url = `${BASE}/${view.id}`;
  const send = async (method: string, suffix: string, body?: unknown, ifMatch?: number, idempotencyKey?: string) =>
    w.call(method, url + suffix, { ifMatch: ifMatch ?? (await w.state(view.id)).revision, body, idempotencyKey });
  const original = { adjustType: 1, orgId: approval ? w.b : w.a, name: '旧职位名', postId: w.post.id };
  const key = randomUUID();
  const saved = await w.seed.json<{ items: [{ id: string }] }>(
    await send('POST', '/position-items', original, view.revision, key),
    201,
  );
  const revokeNameWrite = async () => {
    const before = await w.myObject(MAIN);
    const position = await w.myObject(POSITION);
    expect(before.editableFields).toContain('positionItems.name');
    expect(position.editableFields).toContain('name');
    await w.writeObject(MAIN, { fieldCode: 'positionItems.name', view: true });
    expect(await w.myObject(MAIN)).toEqual({
      ...before,
      editableFields: before.editableFields.filter((field) => field !== 'positionItems.name'),
    });
    expect(await w.myObject(POSITION)).toEqual(position);
  };
  return { w, view, url, send, original, key, positionId: saved.items[0].id, revokeNameWrite };
}

it.each(['新增', '修改', '删除', '提交', '原键重放'] as const)(
  'AC-OA-35-position 真实身份只撤申请单职位名称写权时拒绝%s',
  async (action) => {
    const { w, view, url, send, original, key, positionId, revokeNameWrite } = await realPositionFixture(
      'oa-position-auth',
      action === '提交',
    );
    const before = await readItems(w, url, 'position');
    const state = await w.state(view.id);
    const storedRows = await w.positionRows(view.id);
    expect(storedRows).toHaveLength(1);
    const path = `/position-items/${positionId}`;
    const commands = {
      新增: () => send('POST', '/position-items', { ...original, name: '新增职位名' }),
      修改: () => send('PATCH', path, { name: '修改职位名' }),
      删除: () => send('DELETE', path),
      提交: () => send('POST', '/submit', {}),
      原键重放: () => send('POST', '/position-items', original, view.revision, key),
    };
    await revokeNameWrite();
    await expectError(await commands[action](), 403, 'FORBIDDEN');
    expect(await readItems(w, url, 'position')).toEqual(before);
    expect(await w.positionRows(view.id)).toEqual(storedRows);
    expect(await w.state(view.id)).toEqual(state);
  },
);

it('AC-OA-35-position 真实身份只撤职位名称写权后仍可修改有权字段', async () => {
  const { w, view, url, send, original, positionId, revokeNameWrite } = await realPositionFixture('oa-position-edit');
  const before = await w.state(view.id);
  await revokeNameWrite();
  const changed = await send('PATCH', `/position-items/${positionId}`, { orgId: w.b });
  expect(changed.status, await changed.clone().text()).toBe(200);
  expect(await readItems(w, url, 'position')).toMatchObject([{ id: positionId, name: original.name, orgId: w.b }]);
  expect(await w.state(view.id)).toEqual({ ...before, revision: before.revision + 1 });
});

it('AC-OA-35-position 真实字段权裁剪现值及冻结办理份的调动职位引用', async () => {
  const { w, view, url, send, original, positionId: first } = await realPositionFixture('oa-transfer-read', true);
  const [hrbp, head] = w.approvers;
  const {
    items: [{ id: second }],
  } = await w.seed.json<{ items: [{ id: string }] }>(
    await send('POST', '/position-items', { ...original, name: '另一合成职位' }),
    201,
  );
  const employee = await w.seed.employee('合成调动员工');
  await w.seed.hire(employee.id, { departmentId: w.a, employType: 'internal' });
  const {
    items: [{ id: transferId }],
  } = await w.seed.json<{ items: [{ id: string }] }>(
    await send('POST', '/transfer-items', {
      employeeId: employee.id,
      department: { orgId: w.b },
      transferTypeCode: TRANSFER_TYPE,
      formId: FORM_ID,
      positionItemId: first,
    }),
    201,
  );
  await w.seed.json(await send('POST', '/submit', {}));
  await w.seed.json(await w.act(view.id, hrbp!, 'approve', { comment: '合成审批意见' }));
  await w.seed.json(
    await w.act(view.id, head!, 'edit', {
      fields: {
        'transferItems.positionId': [{ itemId: transferId, value: { itemRef: second } }],
      },
    }),
  );

  const users = [w.applicant, hrbp!.userId];
  const visible = await Promise.all(users.map((user) => readItems(w, url, 'transfer', user)));
  expect(visible).toMatchObject([
    [{ id: transferId, positionId: null, positionItemId: second }],
    [{ id: transferId, positionId: null, positionItemId: first }],
  ]);
  await w.writeObject(MAIN, { fieldCode: 'transferItems.positionId', view: false });
  for (const user of users) {
    const permission = await w.myObject(MAIN, user);
    expect(permission.viewableFields).not.toContain('transferItems.positionId');
    const [hidden] = await readItems(w, url, 'transfer', user);
    expect(hidden).toMatchObject({ id: transferId });
    expect(hidden).not.toHaveProperty('positionId');
    expect(hidden).not.toHaveProperty('positionItemId');
  }
});

it.each(['同时', '仅职位', '仅调动'])('第 2 轮 P2 审批%s编辑职位与调动按整单候选验证', async (side) => {
  const { w, view, url, addPosition } = await fixture('oa-r2-position-candidate', [
    'positionItems.orgId',
    'transferItems.departmentId',
  ]);
  const employee = await w.staff(await w.orgOn('合成来源部门', w.a, '2020-01-01'));
  const positionItemId = await addPosition({ orgId: w.a });
  const {
    items: [row],
  } = await w.transfer(view.id, w.transferBody(employee, { orgId: w.a }, { positionItemId }));
  const transferItemId = row!.id;
  await w.submitted(view.id);
  const revision = await w.revisionOf(view.id);
  const instance = await w.instance(view.id);
  const task = instance.tasks.find((row) => row.status === 'pending' && row.assigneeUserId === w.hrbp.userId)!;
  const editKey = randomUUID();
  const fields = {
    ...(side !== '仅调动' ? { 'positionItems.orgId': [{ itemId: positionItemId, value: w.b }] } : {}),
    ...(side !== '仅职位' ? { 'transferItems.departmentId': [{ itemId: transferItemId, value: w.b }] } : {}),
  };
  const request = () =>
    w.call(
      'POST',
      `/api/tenant/approval/tasks/${task.id}/edit`,
      { ifMatch: instance.revision, body: { fields }, idempotencyKey: editKey },
      w.hrbp.userId,
    );
  const approvalEffects = async () => ({
    tasks: await w.inTenant((tx) =>
      tx.select().from(approvalTasks).where(eq(approvalTasks.instanceId, instance.id)).orderBy(approvalTasks.seq),
    ),
    businessVersion: await w.businessVersion(view.id),
    // 仅比较本单业务变更日志，独立的失败请求记录允许正常追加。
    audits: await w.inTenant(async (tx) =>
      resultRows(
        await tx.execute(sql`SELECT id, action, object_type, object_id, before, after, changes FROM audit_events
          WHERE (object_type = 'org-adjustment' AND object_id = ${view.id})
            OR (object_type = 'org-adjustment-item' AND object_id = ${positionItemId})
            OR (object_type = 'org-adjustment-transfer-item' AND object_id = ${transferItemId})
            OR (object_type = 'approval-instance' AND object_id = ${instance.id})
            OR (object_type = 'approval-task' AND object_id IN (
              SELECT id::text FROM approval_tasks WHERE instance_id = ${instance.id}
            ))
          ORDER BY id`),
      ),
    ),
  });
  const before = side === '同时' ? undefined : await approvalEffects();
  const response = await request();
  expect(response.status, await response.clone().text()).toBe(side === '同时' ? 200 : 400);
  const target = side === '同时' ? w.b : w.a;
  expect(await readItems(w, url, 'position')).toMatchObject([{ id: positionItemId, orgId: target }]);
  expect(await readItems(w, url, 'transfer')).toMatchObject([{ id: transferItemId, departmentId: target }]);
  expect(await w.revisionOf(view.id)).toBe(revision + Number(side === '同时'));
  if (side === '同时') {
    const replay = await request();
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await w.revisionOf(view.id)).toBe(revision + 1);
  } else {
    expect(before?.tasks).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: task.id, status: 'pending' })]),
    );
    expect(before?.businessVersion).toBe(`revision:${revision}`);
    expect(before?.audits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ object_type: 'org-adjustment-item', object_id: positionItemId }),
        expect.objectContaining({ object_type: 'org-adjustment-transfer-item', object_id: transferItemId }),
      ]),
    );
    expect(await approvalEffects()).toEqual(before);
  }
  expect((await w.instance(view.id)).revision).toBe(instance.revision + Number(side === '同时'));
});
