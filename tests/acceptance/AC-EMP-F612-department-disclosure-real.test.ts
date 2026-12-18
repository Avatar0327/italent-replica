import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { controlledApi } from './AC-LNK-support.js';
import { errorOf } from './AC-EMP-F361-disclosure-support.js';
import { AT, recordWorld, uniqueKey, type RecordWorld } from './AC-EMP-F361-support.js';
import { realOperator } from './AC-EMP-F612-real-support.js';
import { seedLegacyOrgDeactivation } from './AC-TRF-activation-support.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const database = useTestDb();
const DISABLED_ON = '2026-09-15';
const PREDECESSOR_NAME = '调出部门';
const GENERIC = `任职部门已被停用（停用日期：${DISABLED_ON}），请检查`;
const NAMED = `任职部门【${PREDECESSOR_NAME}】已被停用（停用日期：${DISABLED_ON}），请检查`;

function expectDisabled(error: Awaited<ReturnType<typeof errorOf>>) {
  expect(error.status).toBe(400);
  expect(error.code).toBe('VALIDATION_FAILED');
  expect(error.details).toEqual({ reason: 'EMPLOYMENT_DEPARTMENT_DISABLED', disabledOn: DISABLED_ON });
}

/** 9/1 入职 A、9/10 调入 B、9/25 调入 C；A 自 9/15 起停用：删除“调入 B”要恢复已停用的 A。 */
async function deleteWorld(label: string) {
  const w = await recordWorld(database().db, label);
  const admin = controlledApi(w.db, w.as.tenant, w.as.user, {}, AT);
  const disabled = await admin('PATCH', `/api/tenant/org/organizations/${w.a.id}`, {
    ifMatch: w.a.revision,
    body: { enabled: false, effectiveDate: DISABLED_ON },
  });
  expect(disabled.status, await disabled.clone().text()).toBe(200);
  await w.addBusiness({
    kind: 'transfer',
    mode: 'direct',
    effectiveDate: '2026-09-25',
    fields: { departmentId: w.c.id },
  });
  const operator = await realOperator(w);
  await operator.setScope(w.a.id, w.b.id, w.c.id);
  return { w, operator, detail: `/api/tenant/org/organizations/${w.a.id}` };
}

async function removeBy(w: RecordWorld, operator: Awaited<ReturnType<typeof realOperator>>, recordId: string) {
  return operator.request('DELETE', `/api/tenant/employment/records/${recordId}`, {
    ifMatch: (await w.business(recordId)).revision,
    idempotencyKey: uniqueKey('f612-real-delete'),
  });
}

describe('AC-EMP-F612 真实权限装配：生产授权器、持久化授权与真实范围解析', () => {
  it('删除任职恢复前驱遇停用：有名称字段权且组织在详情范围内，信封保留部门名', async () => {
    const { w, operator, detail } = await deleteWorld('f612-real-allowed');
    const read = await operator.request('GET', detail);
    expect(read.status, await read.clone().text()).toBe(200);
    expect(await read.json()).toMatchObject({ name: PREDECESSOR_NAME });

    const error = await errorOf(await removeBy(w, operator, w.toB.id));
    expectDisabled(error);
    expect(error.message).toBe(NAMED);
  });

  it('删除任职恢复前驱遇停用：持久化撤销 name 字段权后，信封全文不含部门名', async () => {
    const { w, operator, detail } = await deleteWorld('f612-real-no-name');
    expect(await (await operator.request('GET', detail)).json()).toMatchObject({ name: PREDECESSOR_NAME });
    expectDisabled(await errorOf(await removeBy(w, operator, w.toB.id)));

    await operator.setOrganizationFields('name');
    const read = await operator.request('GET', detail);
    expect(read.status, await read.clone().text()).toBe(200);
    expect(await read.json()).not.toHaveProperty('name');

    const before = await w.effects();
    const error = await errorOf(await removeBy(w, operator, w.toB.id));
    expectDisabled(error);
    expect(await w.effects()).toEqual(before);
    expect(error.text).not.toContain(PREDECESSOR_NAME);
    expect(error.message).toBe(GENERIC);
  });

  it('删除任职恢复前驱遇停用：持久化收缩组织详情范围后，信封全文不含部门名', async () => {
    const { w, operator, detail } = await deleteWorld('f612-real-out-of-scope');
    expect(await (await operator.request('GET', detail)).json()).toMatchObject({ name: PREDECESSOR_NAME });

    await operator.setScope(w.b.id, w.c.id);
    expect((await operator.request('GET', detail)).status).toBe(404);

    const before = await w.effects();
    const error = await errorOf(await removeBy(w, operator, w.toB.id));
    expectDisabled(error);
    expect(await w.effects()).toEqual(before);
    expect(error.text).not.toContain(PREDECESSOR_NAME);
    expect(error.message).toBe(GENERIC);
  });
  it('新增任职共用校验：持久化撤销 name 字段权前后，停用信封由带名称变为全文无名称', async () => {
    const w = await recordWorld(database().db, 'f612-real-create');
    const admin = controlledApi(w.db, w.as.tenant, w.as.user, {}, AT);
    const disabled = await admin('PATCH', `/api/tenant/org/organizations/${w.to.id}`, {
      ifMatch: w.to.revision,
      body: { enabled: false, effectiveDate: DISABLED_ON },
    });
    expect(disabled.status, await disabled.clone().text()).toBe(200);
    const operator = await realOperator(w);
    await operator.setScope(w.a.id, w.b.id, w.to.id);
    const employee = await w.session.getEmployee(w.subject.employee.id);
    const add = () =>
      operator.request('POST', `/api/tenant/employment/employees/${employee.id}/businesses`, {
        ifMatch: employee.revision,
        idempotencyKey: uniqueKey('f612-real-create'),
        body: { kind: 'transfer', mode: 'direct', effectiveDate: '2026-09-20', fields: { departmentId: w.to.id } },
      });

    const allowed = await errorOf(await add());
    expectDisabled(allowed);
    expect(allowed.message).toBe(`任职部门【调入部门】已被停用（停用日期：${DISABLED_ON}），请检查`);

    await operator.setOrganizationFields('name');
    const before = await w.effects();
    const error = await errorOf(await add());
    expectDisabled(error);
    expect(await w.effects()).toEqual(before);
    expect((await w.session.getEmployee(employee.id)).revision).toBe(employee.revision);
    expect(error.text).not.toContain('调入部门');
    expect(error.message).toBe(GENERIC);
  });

  it('批量转正同键重放：首次有权回执带部门名，持久化撤销 name 字段权后原键重放全文不含部门名', async () => {
    const w = await recordWorld(database().db, 'f612-real-regularize');
    const { employee } = await w.hired('合成试用员工', { probation: true });
    await seedLegacyOrgDeactivation(w, DISABLED_ON, w.a);
    const operator = await realOperator(w);
    await operator.setScope(w.a.id, w.b.id);
    const options = {
      idempotencyKey: uniqueKey('f612-real-regularize'),
      body: {
        mode: 'direct',
        probationResult: 'normal',
        effectiveDate: '2026-09-20',
        items: [{ employeeId: employee.id, revision: (await w.session.getEmployee(employee.id)).revision }],
      },
    };
    const regularize = () => operator.request('POST', '/api/tenant/employment/regularizations', options);
    const receipt = {
      succeeded: 0,
      failed: 1,
      items: [
        {
          employeeId: employee.id,
          status: 'failed',
          error: {
            code: 'VALIDATION_FAILED',
            details: { reason: 'EMPLOYMENT_DEPARTMENT_DISABLED', disabledOn: DISABLED_ON },
          },
        },
      ],
    };
    const first = await regularize();
    const firstText = await first.text();
    expect(first.status, firstText).toBe(200);
    expect(JSON.parse(firstText)).toMatchObject(receipt);
    expect(firstText).toContain(PREDECESSOR_NAME);

    await operator.setOrganizationFields('name');
    const before = await w.effects();
    const replay = await regularize();
    const replayText = await replay.text();
    expect(replay.status, replayText).toBe(200);
    expect(JSON.parse(replayText)).toMatchObject(receipt);
    expect(await w.effects()).toEqual(before);
    expect(replayText).not.toContain(PREDECESSOR_NAME);
    expect(replayText).toContain(GENERIC);
  });
});
