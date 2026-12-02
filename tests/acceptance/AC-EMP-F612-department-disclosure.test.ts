import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { controlledApi, everyField, type ControlledGrants } from './AC-LNK-support.js';
import { errorOf, scopeOf } from './AC-EMP-F361-disclosure-support.js';
import { asApi, AT, ORGANIZATION, recordWorld, uniqueKey } from './AC-EMP-F361-support.js';
import { seedLegacyOrgDeactivation } from './AC-TRF-activation-support.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const database = useTestDb();
const DISABLED_ON = '2026-09-15';
const PREDECESSOR_NAME = '调出部门';
const WITHOUT_NAME = everyField(ORGANIZATION).filter((field) => field !== 'name');
const GENERIC = `任职部门已被停用（停用日期：${DISABLED_ON}），请检查`;

function expectDisabled(error: Awaited<ReturnType<typeof errorOf>>) {
  expect(error.status).toBe(400);
  expect(error.code).toBe('VALIDATION_FAILED');
  expect(error.details).toEqual({ reason: 'EMPLOYMENT_DEPARTMENT_DISABLED', disabledOn: DISABLED_ON });
}

describe('AC-EMP-F612 停用部门名称按组织详情权限披露（行为测试：权限为替身，生产授权解析见 -real 文件）', () => {
  it.each([
    { key: 'allowed', label: '组织范围与名称字段均可见', detailStatus: 200 },
    { key: 'no-name', label: '仅关闭组织名称字段权', detailStatus: 200 },
    { key: 'out-of-scope', label: '组织范围不含停用部门', detailStatus: 404 },
  ])('删除任职恢复前驱遇停用：$label', async ({ key, detailStatus }) => {
    const w = await recordWorld(database().db, `f612-delete-${key}`);
    const detailPath = `/api/tenant/org/organizations/${w.a.id}`;
    const admin = controlledApi(w.db, w.as.tenant, w.as.user, {}, AT);
    const disabled = await admin('PATCH', detailPath, {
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

    const orgIds = key === 'out-of-scope' ? [w.b.id] : [w.a.id, w.b.id];
    const grants: ControlledGrants = {
      scopes: { [ORGANIZATION]: scopeOf(w.as.tenant, '2026-10-01', ...orgIds) },
      ...(key === 'no-name' ? { fields: { [ORGANIZATION]: WITHOUT_NAME } } : {}),
    };
    const operator = controlledApi(w.db, w.as.tenant, w.as.user, grants, AT);
    const detail = await operator('GET', detailPath);
    expect(detail.status).toBe(detailStatus);
    if (key === 'allowed') expect(await detail.json()).toMatchObject({ name: PREDECESSOR_NAME });
    if (key === 'no-name') expect(await detail.json()).not.toHaveProperty('name');

    const before = await w.effects();
    const error = await errorOf(await w.removeRecord(w.toB.id, {}, asApi(operator)));
    expectDisabled(error);
    expect(await w.effects()).toEqual(before);
    expect(await w.failures()).toEqual([expect.objectContaining({ outcome: 'business_failed' })]);
    if (key === 'allowed') {
      expect(error.message).toBe(`任职部门【${PREDECESSOR_NAME}】已被停用（停用日期：${DISABLED_ON}），请检查`);
    } else {
      expect(error.text).not.toContain(PREDECESSOR_NAME);
      expect(error.message).toBe(GENERIC);
    }
  });

  it('新增任职共用校验：名称字段无权时，停用信封全文不含所选部门名称', async () => {
    const w = await recordWorld(database().db, 'f612-create');
    const admin = controlledApi(w.db, w.as.tenant, w.as.user, {}, AT);
    const disabled = await admin('PATCH', `/api/tenant/org/organizations/${w.to.id}`, {
      ifMatch: w.to.revision,
      body: { enabled: false, effectiveDate: DISABLED_ON },
    });
    expect(disabled.status, await disabled.clone().text()).toBe(200);
    const operator = controlledApi(w.db, w.as.tenant, w.as.user, { fields: { [ORGANIZATION]: WITHOUT_NAME } }, AT);
    const employee = await w.session.getEmployee(w.subject.employee.id);
    const before = await w.effects();
    const error = await errorOf(
      await operator('POST', `/api/tenant/employment/employees/${employee.id}/businesses`, {
        ifMatch: employee.revision,
        key: uniqueKey('f612-create'),
        body: { kind: 'transfer', mode: 'direct', effectiveDate: '2026-09-20', fields: { departmentId: w.to.id } },
      }),
    );
    expectDisabled(error);
    expect(await w.effects()).toEqual(before);
    expect((await w.session.getEmployee(employee.id)).revision).toBe(employee.revision);
    expect(error.text).not.toContain('调入部门');
    expect(error.message).toBe(GENERIC);
  });

  it('批量转正同键重放：原回执有停用部门名，仅撤名称字段权后全文不含该名', async () => {
    const w = await recordWorld(database().db, 'f612-regularize-replay');
    const { employee } = await w.hired('合成试用员工', { probation: true });
    await seedLegacyOrgDeactivation(w, DISABLED_ON, w.a);
    const options = {
      key: uniqueKey('f612-regularize'),
      body: {
        mode: 'direct',
        probationResult: 'normal',
        effectiveDate: '2026-09-20',
        items: [{ employeeId: employee.id, revision: (await w.session.getEmployee(employee.id)).revision }],
      },
    };
    const regularize = (grants: ControlledGrants) =>
      controlledApi(
        w.db,
        w.as.tenant,
        w.as.user,
        grants,
        AT,
      )('POST', '/api/tenant/employment/regularizations', options);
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
    const first = await regularize({});
    const firstText = await first.text();
    expect(first.status, firstText).toBe(200);
    expect(JSON.parse(firstText)).toMatchObject(receipt);
    expect(firstText).toContain(PREDECESSOR_NAME);

    const before = await w.effects();
    const replay = await regularize({ fields: { [ORGANIZATION]: WITHOUT_NAME } });
    const replayText = await replay.text();
    expect(replay.status, replayText).toBe(200);
    expect(JSON.parse(replayText)).toMatchObject(receipt);
    expect(await w.effects()).toEqual(before);
    expect(replayText).not.toContain(PREDECESSOR_NAME);
    expect(replayText).toContain(GENERIC);
  });
});
