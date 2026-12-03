import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { createJobObject } from '../../apps/api/src/modules/job/write-service.js';
import { transferWorld } from './AC-OA-11cb-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { E } from './AC-OA-exec-support.js';
import { BASE, expectError, only } from './AC-OA-head-support.js';
import { newOrg, stop } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();

async function fixture(label: string, edit = false) {
  const w = await transferWorld(
    testDb().db,
    label,
    edit
      ? {
          nodes: oaNodes([{ editableFields: ['positionItems.name'] }]),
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
    await expect(
      w.run({
        hooks: {
          afterGroup(group) {
            if (group.id === itemId) throw new Error('职位提交后中断');
          },
        },
      }),
    ).rejects.toThrow('职位提交后中断');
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
  await addPosition({ orgId: w.b });
  w.access.org = only(w.a, w.b);
  await w.submitted(view.id);
  await w.acted(view.id, w.hrbp, 'approve');
  await w.acted(view.id, w.head, 'approve');
  w.access.org = only(w.a);
  await w.run();
  expect(await rows()).toMatchObject([
    { execution_result: 2, execution_reason: 'APPLICANT_OUT_OF_SCOPE', created_position_id: null },
  ]);
});

it('职位审批编辑更新快照和办理披露，隐藏字段不返回', async () => {
  const { w, view, addPosition, url } = await fixture('oa35-pos-edit', true);
  const itemId = await addPosition({ orgId: w.a });
  await w.submitted(view.id);
  const edit = await w.act(view.id, w.hrbp, 'edit', {
    fields: {
      'positionItems.name': [{ itemId, value: '审批编辑职位' }],
    },
  });
  expect(edit.status, await edit.clone().text()).toBe(200);
  const visible = await w.call('GET', `${url}/items/position`);
  expect(visible.status, await visible.clone().text()).toBe(200);
  expect(await visible.text()).toContain('审批编辑职位');
  w.access.hiddenFields.add('positionItems.name');
  const hidden = await w.call('GET', `${url}/items/position`);
  expect(hidden.status).toBe(200);
  expect(await hidden.text()).not.toContain('审批编辑职位');
});
