/**
 * F-361① S2 第 2 轮（DEC-1016）拒绝投影验收共用夹具：联动 / 在途申请 / 循环汇报三种拒绝的世界，
 * 以及“入口放行、拒绝投影时才收窄”的可撤权接口。真实经 HTTP 与后端建数，不手写响应形状。
 */
import { tenantApi } from './support/tenant-api.js';
import { orgScope, revocable } from './support/revocable-rights.js';
import { AT, recordWorld, type RecordWorld } from './AC-EMP-F361-support.js';

export const GENERIC_LINKED = '该记录联动改写的结果仍在，请先处理后再删除';
export const SECRET_MANAGER = '范围外机密经理乙';

export async function errorOf(response: Response) {
  const text = await response.clone().text();
  const body = JSON.parse(text) as { error: { code: string; message: string; details?: Record<string, unknown> } };
  return { status: response.status, text, ...body.error };
}

type Database = Parameters<typeof recordWorld>[0];

/** 9/20 调入“调入部门”并联动设为负责人 / 店长、带两名新增下属：删除它会撞上组织与直线经理两种联动。 */
export async function linkedWorld(db: Database, label: string) {
  const w = await recordWorld(db, label);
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

/**
 * 甲 9/1 入职 A 的经理是乙；9/10 调入 B 清空经理；9/25 再调回 A 仍无经理；乙 9/15 起经理为甲：
 * 删除“调入 B”会成环，路径上的乙在 C 部门。
 */
export async function cycleWorld(db: Database, label: string) {
  const w = await recordWorld(db, label);
  const yi = await w.session.employee(SECRET_MANAGER);
  await w.session.business(
    yi.id,
    { kind: 'hire', mode: 'direct', effectiveDate: '2026-08-01', fields: { departmentId: w.c.id } },
    yi.revision,
  );
  const patch = async (recordId: string, fields: Record<string, unknown>) => {
    const response = await w.session.request('PATCH', `/records/${recordId}`, {
      ifMatch: (await w.business(recordId)).revision,
      body: { fields },
    });
    expectOk(response.status, await response.clone().text());
  };
  await patch(w.subject.hire.id, { directManagerId: yi.id });
  await patch(w.toB.id, { directManagerId: null });
  await w.addBusiness({
    kind: 'transfer',
    mode: 'direct',
    effectiveDate: '2026-09-25',
    fields: { departmentId: w.a.id, directManagerId: null },
  });
  const yiNow = await w.session.getEmployee(yi.id);
  const yiTransfer = await w.session.business(
    yi.id,
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-09-15',
      fields: { departmentId: w.c.id, directManagerId: w.subject.employee.id },
    },
    yiNow.revision,
  );
  /** 乙 9/15 调入 C 的任职业务（第 4 轮：再经 PATCH 改部门造“最新任职快照”与员工详情取数不一致）。 */
  return { w, yi, yiTransfer, patch };
}

function expectOk(status: number, text: string) {
  if (status !== 200) throw new Error(`夹具准备失败 ${status}: ${text}`);
}

/** 与真实解析器同形：展开后的组织集合同时写在 `orgIds` 与组织维度 term 里（入口旧口径读的是前者）。 */
export const scopeOf = (tenantId: string, asOf: string, ...orgIds: string[]) => ({
  ...orgScope(tenantId, asOf, ...orgIds),
  orgIds,
});

/** 入口按全部放行；之后 `rights` 里设置的范围 / 字段只在带事务的复核与拒绝投影上生效。 */
export function revocableApi(w: RecordWorld) {
  const { rights, authorize } = revocable();
  const api = tenantApi(w.db, { authorize, clock: () => new Date(AT) });
  return { rights, api };
}
