/**
 * F-361① S2 AC-EMP-F361-07（DEC-939 U2-B、设计 §2.3）：新路由 `DELETE /records/:id` 的拒绝口径与联动错误投影。
 * 拒绝一律走真实信封 { error: { code, message, details: { reason } } }，拒绝后无任何成功副作用（基线 1）。
 * 联动错误按操作人当前权限分两种投影，message 与 details 一并裁剪；混合权限（只能证明部分关系可见）整体走通用提示。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { asApi, employmentFieldsWithout, ORGANIZATION, recordWorld, type RecordWorld } from './AC-EMP-F361-support.js';
import { controlledApi, everyField, type ControlledGrants } from './AC-LNK-support.js';

// 夹具建库在满载机器上较慢：与同类验收一样放宽单例超时
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const database = useTestDb();
const ROLE_WORDS = ['负责人', '店长', 'HRBP'];
const GENERIC = '该记录联动改写的结果仍在，请先处理后再删除';

async function errorOf(response: Response) {
  const body = (await response.json()) as {
    error: { code: string; message: string; details?: Record<string, unknown> };
  };
  return { status: response.status, ...body.error };
}

/** 9/20 调入“调入部门”并联动设为负责人 / 店长、带两名新增下属：删除它会撞上组织与直线经理两种联动。 */
async function linkedWorld(label: string) {
  const w = await recordWorld(database().db, label);
  const subordinates = [await w.hired('新增下属甲'), await w.hired('新增下属乙')];
  const transfer = await w.addBusiness({
    kind: 'transfer',
    mode: 'direct',
    effectiveDate: '2026-09-20',
    fields: {
      departmentId: w.to.id,
      isDepartmentHead: true,
      isStoreManager: true,
      addedSubordinateIds: subordinates.map((item) => item.employee.id),
    },
  });
  return { w, transfer };
}

const operatorWith = (w: RecordWorld, grants: ControlledGrants) =>
  asApi(controlledApi(w.db, w.as.tenant, w.as.user, grants, '2026-10-01T01:00:00Z'));

async function refusedWith(w: RecordWorld, id: string, grants: ControlledGrants) {
  const before = await w.effects();
  const response = await w.removeRecord(id, {}, operatorWith(w, grants));
  expect(response.status, await response.clone().text()).toBe(409);
  const text = await response.clone().text();
  expect(await w.effects()).toEqual(before);
  return { error: await errorOf(response), text };
}

describe('AC-EMP-F361-07 联动错误投影（服务端裁剪，前端不自行裁剪）', () => {
  it('有权（组织与任职字段都可见）：message / label 含组织名与角色，details 含 orgId、roles、count', async () => {
    const { w, transfer } = await linkedWorld('f361-07-visible');
    const { error } = await refusedWith(w, transfer.id, {});
    expect(error).toMatchObject({
      code: 'CONFLICT',
      message: '已联动修改【调入部门】负责人、店长及 2 名员工的直线经理，请先调整后再删除',
      details: {
        reason: 'EMPLOYMENT_LINKED_CHANGES_EXIST',
        linkages: [
          { kind: 'organization', orgId: w.to.id, roles: ['personInCharge', 'shopOwner'] },
          { kind: 'directManager', count: 2 },
        ],
      },
    });
  });

  it('无权（看不到组织负责人 / 店长字段）：不含组织名、角色字样、orgId、roles、label，只留 reason 与通用提示', async () => {
    const { w, transfer } = await linkedWorld('f361-07-hidden');
    const grants: ControlledGrants = {
      fields: {
        [ORGANIZATION]: everyField(ORGANIZATION).filter((f) => !['personInChargeId', 'shopOwnerId'].includes(f)),
      },
    };
    const { error, text } = await refusedWith(w, transfer.id, grants);
    expect(error.details).toMatchObject({ reason: 'EMPLOYMENT_LINKED_CHANGES_EXIST' });
    expect(error.message).toBe(GENERIC);
    for (const leaked of ['调入部门', w.to.id, 'orgId', 'roles', '"label"', 'personInCharge', ...ROLE_WORDS])
      expect(text, `不得出现 ${leaked}`).not.toContain(leaked);
  });

  it('混合权限（组织字段可见、直线经理字段不可见）：整体走通用提示，不做逐项拼接，也不出现由组织关系带出的名字', async () => {
    const { w, transfer } = await linkedWorld('f361-07-mixed');
    const { error, text } = await refusedWith(w, transfer.id, employmentFieldsWithout('directManagerId'));
    expect(error.details).toMatchObject({ reason: 'EMPLOYMENT_LINKED_CHANGES_EXIST' });
    expect(error.message).toBe(GENERIC);
    for (const leaked of ['调入部门', w.to.id, 'orgId', 'roles', '"label"', ...ROLE_WORDS])
      expect(text, `不得出现 ${leaked}`).not.toContain(leaked);
  });

  it('通用 DELETE /businesses/:id 的联动错误保持原样（本任务不改通用路径）', async () => {
    const { w, transfer } = await linkedWorld('f361-07-generic');
    const response = await w.session.request('DELETE', `/businesses/${transfer.id}`, {
      ifMatch: (await w.business(transfer.id)).revision,
    });
    expect(await errorOf(response)).toMatchObject({
      status: 409,
      message: '已联动修改【调入部门】负责人、店长及 2 名员工的直线经理，请先调整后再删除',
      details: {
        linkages: [
          { kind: 'organization', orgId: w.to.id },
          { kind: 'directManager', count: 2 },
        ],
      },
    });
  });
});

describe('AC-EMP-F361-07 其余业务拒绝在新路由上同口径', () => {
  it('其后有审批中的申请：409 EMPLOYMENT_PENDING_APPLICATION_EXISTS，列出申请并无副作用', async () => {
    const w = await recordWorld(database().db, 'f361-07-pending');
    const application = await w.apply(w.subject.employee.id, '2026-10-20', { departmentId: w.c.id });
    const before = await w.effects();
    const response = await w.removeRecord(w.toB.id);
    expect(await errorOf(response)).toMatchObject({
      status: 409,
      code: 'CONFLICT',
      message: '该员工有在途申请，请先撤销或驳回后再删除',
      details: {
        reason: 'EMPLOYMENT_PENDING_APPLICATION_EXISTS',
        applications: [expect.objectContaining({ id: application.id, status: 'in_review' })],
      },
    });
    expect(await w.effects()).toEqual(before);
  });

  it('其后还有记录的入职记录：409 EMPLOYMENT_FUTURE_VERSION_EXISTS，时间轴不变', async () => {
    const w = await recordWorld(database().db, 'f361-07-future');
    const before = await w.effects();
    const response = await w.removeRecord(w.subject.hire.id);
    expect(await errorOf(response)).toMatchObject({ status: 409, code: 'EMPLOYMENT_FUTURE_VERSION_EXISTS' });
    expect(await w.effects()).toEqual(before);
  });
});
