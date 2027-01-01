/** F-804 夹具（DEC-1630、DEC-1631）：调动人带一名直线下属、任一个组织负责人，并有一份现行合同。 */
import { sql, type Db } from '@italent/db';
import { expect } from 'vitest';
import { findCurrentRecord } from '../../apps/api/src/modules/employment/read-model.js';
import { transferWorld } from './AC-OA-11cb-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { E } from './AC-OA-exec-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { uniqueSuffix } from './support/unique.js';

export const HIDDEN = '有无权查看的内容未通过校验';
export const DUTY = 'transferItems.dutyTransfer';
export const CONTRACT = 'transferItems.contractChange';
export const DEPARTMENT = 'transferItems.departmentId';
export const TODAY = '2026-10-01';
/** 租户当日与生效日之间的一天：在这天换人，两个判定日的结论相反。 */
export const BETWEEN = '2026-10-15';

export const NOT_HELD = { reason: 'TRANSFER_ORG_ROLE_NOT_HELD', message: '调动人当前未担任该组织角色' };
export const NOT_ELIGIBLE = {
  reason: 'TRANSFER_PERSON_NOT_ELIGIBLE',
  message: '联动人员须为本租户在职员工且不能为调动人本人',
};
export const NOT_REPORTING = { reason: 'TRANSFER_SUBORDINATE_NOT_REPORTING', message: '该员工当前不汇报给调动人' };
export const NOT_VALID = { reason: 'TRANSFER_CONTRACT_NOT_VALID', message: '只能变更当前有效的合同' };
export const IN_FLIGHT = {
  reason: 'TRANSFER_CONTRACT_IN_FLIGHT',
  message: '员工有同类型在途的合同，请先处理在途合同后再变更合同',
};
export const GENERIC = { reason: 'VALIDATION_FAILED', message: HIDDEN };
/** 整单校验对职责转交只给这一条，不说具体原因、人员和组织（DEC-1634）。 */
export const DUTY_INVALID = {
  reason: 'VALIDATION_FAILED',
  message: '职责转交未通过校验，请核对接收人、下属和组织角色',
};
export type Problem = { readonly reason: string; readonly message: string };

export async function setup(db: Db, label: string) {
  const w = await transferWorld(db, label, { nodes: oaNodes([{ editableFields: [DEPARTMENT, DUTY] }]) });
  const [mover, receiver, other] = [await w.staff(w.a), await w.staff(w.b), await w.staff(w.b)];
  const headed = await headedOrg(mover);
  const subordinate = await reporting(mover);
  const contractId = await w.contractOf(mover);
  const { id } = await w.created(w.headBody({ adjustmentRange: [w.a, w.b] }));

  async function headedOrg(personInChargeId: string) {
    const body = { name: `ZZ_负责人组织${uniqueSuffix()}`, establishedOn: '2020-01-01' };
    const res = await w.call('POST', '/api/tenant/org/organizations', {
      ifMatch: 0,
      body: { ...body, parents: { admin: { parentId: w.a } }, personInChargeId },
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }
  async function reporting(directManagerId: string) {
    const person = await w.employee(`ZZ_下属${uniqueSuffix()}`);
    await w.hire(person.id, { departmentId: w.a, directManagerId });
    return person.id;
  }
  const setHead = async (orgId: string, personInChargeId: string, effectiveDate = TODAY) => {
    const res = await w.patchOrg(orgId, { personInChargeId, effectiveDate });
    expect(res.status, await res.clone().text()).toBe(200);
  };
  const setManager = async (employeeId: string, directManagerId: string | null) => {
    const record = (await w.inTenant((tx) => findCurrentRecord(tx, w.tenant.id, employeeId, TODAY)))!;
    const res = await w.call('PATCH', `/api/tenant/employment/records/${record.id}`, {
      ifMatch: record.revision,
      body: { fields: { directManagerId } },
    });
    expect(res.status, await res.clone().text()).toBe(200);
  };
  /** 合同终止不动员工版本，不会先撞上基线冲突。 */
  const terminate = (contract = contractId, status = 'terminated') =>
    w.inTenant((tx) => tx.execute(sql`UPDATE contract_records SET status=${status} WHERE id=${contract}::uuid`));
  /** 员工离职，最后工作日在租户当日之前。 */
  const leave = async (employeeId: string) => {
    const [row] = await w.inTenant(async (tx) =>
      resultRows<{ revision: number }>(
        await tx.execute(sql`SELECT revision FROM employment_employees WHERE id=${employeeId}::uuid`),
      ),
    );
    const res = await w.call('POST', `/api/tenant/employment/employees/${employeeId}/businesses`, {
      ifMatch: row!.revision,
      body: { kind: 'leave', mode: 'direct', lastWorkDate: '2026-09-20', fields: {} },
    });
    expect(res.status, await res.clone().text()).toBe(201);
  };
  const setDeleted = (deleted: boolean) =>
    w.inTenant((tx) => tx.execute(sql`UPDATE contract_records SET deleted=${deleted} WHERE id=${contractId}::uuid`));

  const role = (orgId = headed, receiverId = receiver) => ({
    dutyTransfer: { subordinates: [], orgRoles: [{ orgId, role: 'person_in_charge', receiverId }] },
  });
  const report = (receiverId = receiver, employeeId = subordinate) => ({
    dutyTransfer: { subordinates: [{ employeeId, receiverId, relation: 'direct' }], orgRoles: [] },
  });
  const contract = (targetId = contractId, endDate = '2029-10-09') => ({
    contract: { targetId, fields: { endDate } },
  });
  const body = (linkage: object, employeeId = mover) => w.transferBody(employeeId, { orgId: w.b }, { linkage });
  const save = async (linkage: object, employeeId = mover) =>
    (await w.transfer(id, body(linkage, employeeId))).items.at(-1)!.id;

  return {
    w,
    id,
    mover,
    receiver,
    other,
    headed,
    subordinate,
    contractId,
    headedOrg,
    reporting,
    setHead,
    setManager,
    terminate,
    leave,
    setDeleted,
    role,
    report,
    contract,
    body,
    save,
  };
}
export type F804 = Awaited<ReturnType<typeof setup>>;

/** 同类型在途申请：按现行合同的类型落一条审批中的新签申请（可信夹具，字段取自那份合同）。 */
export async function inFlight({ w, contractId }: F804) {
  await w.inTenant((tx) =>
    tx.execute(sql`INSERT INTO contract_requests (id, tenant_id, employee_id, number, type_id, company_id, term_type,
        term_months, effective_date, end_date, signing_count, operation, mode, status, created_by)
      SELECT gen_random_uuid(), tenant_id, employee_id, ${`ZZ${uniqueSuffix()}`}, type_id, company_id, 'fixed', 12,
        '2026-12-01', '2027-11-30', 1, 'create', 'application', 'in_review', ${w.hr.id}::uuid
      FROM contract_records WHERE id=${contractId}::uuid`),
  );
}

/** 拒绝时单据头、整行内容、审批实例和明细审计都不变。 */
export async function snapshot({ w, id }: Pick<F804, 'w' | 'id'>) {
  return w.inTenant(async (tx) =>
    resultRows(
      await tx.execute(sql`SELECT to_jsonb(a) AS head,
        (SELECT jsonb_agg(t ORDER BY seq) FROM org_adjustment_transfer_items t WHERE adjustment_id=a.id) AS rows,
        (SELECT jsonb_agg(i ORDER BY id) FROM approval_instances i WHERE business_id=a.id) AS approvals,
        (SELECT count(*)::int FROM audit_events WHERE object_type='org-adjustment-transfer-item'
          AND coalesce(after->>'adjustmentId', before->>'adjustmentId')=a.id::text) AS audits
      FROM org_adjustments a WHERE a.id=${id}`),
    ),
  );
}

/** 发一次应被拒的写命令：状态对、单据零写入，返回错误体。 */
export async function rejected(f: Pick<F804, 'w' | 'id'>, status: number, send: () => Promise<Response>) {
  const before = await snapshot(f);
  const res = await send();
  const text = await res.text();
  expect(res.status, text).toBe(status);
  expect(await snapshot(f)).toEqual(before);
  return (JSON.parse(text) as { error: { code: string; message: string; details: Record<string, unknown> } }).error;
}

export const issue = (itemId: string, seq: number, problem: Problem) => ({
  section: 'transfer',
  itemId,
  seq,
  ...problem,
});

/** 整单信封（400）：顶层取首条，逐行列全；多一个键都算泄露。 */
export const envelope = (...items: ReturnType<typeof issue>[]) => ({
  code: 'VALIDATION_FAILED',
  message: items[0]!.message,
  details: { reason: items[0]!.reason, items },
});

export { E };
