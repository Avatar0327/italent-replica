import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { offerApprovalWorld } from './AC-OF-BE14a3-support.js';
import { PROCESS_BASE, type ProcessItem } from './AC-HA-13c-support.js';
import {
  disclosureAuthorizer,
  fullGrant,
  ORGANIZATION_OBJECT,
  PERSONNEL_OBJECT,
  type DisclosureGrants,
} from './AC-HA-F542-support.js';
import { managementScope } from './AC-HA-13a-support.js';
import { tenantApi } from './support/tenant-api.js';

/**
 * AC-HA-F542-B51 在途明细（7.2.05）的四个名称列：currentApproverName / initiatorName（用户 → 绑定的员工姓名）、
 * directManagerName（员工姓名）、departmentName（组织名称）。口径与 B48 / B49 / B50 / B55 完全相同：
 * 人员名称字段权 + 人员范围、组织名称字段权 + 组织范围；无权、范围外、撤权后只给 ID，名称为 null。
 */
const database = useTestDb();
const NOW = '2026-10-20T01:00:00Z';
const grants: DisclosureGrants = {};
const reset = () => {
  grants[PERSONNEL_OBJECT] = fullGrant();
  grants[ORGANIZATION_OBJECT] = fullGrant();
};

let w: Awaited<ReturnType<typeof offerApprovalWorld>>;
let ids: {
  dept: string;
  other: string;
  boss: { userId: string; employeeId: string };
  second: { userId: string; employeeId: string };
};

beforeAll(async () => {
  w = await offerApprovalWorld(database().db, 'f542-b51');
  w.setNow('2026-09-01T01:00:00Z');
  const dept = await w.org('流程所属部门');
  const other = await w.org('无关部门');
  const boss = await w.person('直线经理甲', dept);
  const subject = await w.person('被调动人', dept, { directManagerId: boss.employeeId });
  await w.publishedProcess({
    nodes: [{ key: 'mgr', name: '直线经理审批', approver: { type: 'object_field', value: 'direct_manager' } }],
  });
  w.setNow('2026-10-17T01:00:00Z');
  const business = await w.application(subject.employeeId, { departmentId: dept }, { effectiveDate: '2026-10-25' });
  await w.submit(business);
  // 第二单由已绑定员工的用户发起：发起人姓名披露的正例（第 1 单的发起人是未绑定员工的 HR 账号，只给 ID）
  const second = await w.person('直线经理乙', dept);
  const subject2 = await w.person('被调动人乙', dept, { directManagerId: second.employeeId });
  const business2 = await w.application(
    subject2.employeeId,
    { departmentId: dept },
    { effectiveDate: '2026-10-25', actor: boss.userId },
  );
  await w.submit(business2, boss.userId);
  ids = { dept, other, boss, second };
}, 300_000);

/** 两条在途：第 1 单 HR 发起，第 2 单由绑定了员工的用户发起；按发起人 ID 取行。 */
const byInitiator = (items: ProcessItem[], userId: string) => items.find((item) => item.initiatorUserId === userId)!;

async function detail(): Promise<ProcessItem[]> {
  const api = tenantApi(database().db, { authorize: disclosureAuthorizer(grants), clock: () => new Date(NOW) });
  const response = await api.request('GET', `${PROCESS_BASE}/components/inFlightList?asOf=2026-10-20&pageSize=50`, {
    user: w.hr.id,
    tenant: w.tenant.id,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const items = ((await response.json()) as { items: ProcessItem[] }).items;
  expect(items).toHaveLength(2);
  return items;
}

describe('B51 在途明细名称列', () => {
  it('AC-HA-F542-06 有权且在范围内：审批人 / 直线经理给姓名，部门给名称；未绑定员工的发起人只给 ID', async () => {
    reset();
    const item = byInitiator(await detail(), w.hr.id);
    expect(item).toMatchObject({
      currentApproverUserId: ids.boss.userId,
      directManagerId: ids.boss.employeeId,
      departmentId: ids.dept,
      currentApproverName: '直线经理甲',
      directManagerName: '直线经理甲',
      departmentName: '流程所属部门',
      initiatorUserId: w.hr.id,
      initiatorName: null,
    });
  });

  it('AC-HA-F542-07 无名称字段权 / 范围外 / 撤权后：四个名称列都是 null，ID 列不变', async () => {
    reset();
    grants[PERSONNEL_OBJECT]!.fields = new Set(['email']);
    grants[ORGANIZATION_OBJECT]!.fields = new Set(['code']);
    const noField = byInitiator(await detail(), w.hr.id);
    expect(noField).toMatchObject({ currentApproverName: null, directManagerName: null, departmentName: null });
    expect(noField.currentApproverUserId).toBe(ids.boss.userId);

    reset();
    grants[PERSONNEL_OBJECT]!.scope = managementScope(w.tenant.id, [ids.other]);
    grants[ORGANIZATION_OBJECT]!.scope = managementScope(w.tenant.id, [ids.other]);
    expect(byInitiator(await detail(), w.hr.id)).toMatchObject({
      currentApproverName: null,
      directManagerName: null,
      departmentName: null,
    });

    reset();
    expect(byInitiator(await detail(), w.hr.id)).toMatchObject({
      currentApproverName: '直线经理甲',
      departmentName: '流程所属部门',
    });
    grants[PERSONNEL_OBJECT] = { ...fullGrant(), canView: false };
    grants[ORGANIZATION_OBJECT] = { ...fullGrant(), canView: false };
    expect(byInitiator(await detail(), w.hr.id)).toMatchObject({
      currentApproverName: null,
      directManagerName: null,
      departmentName: null,
    });
  });

  it('AC-HA-F542-21 发起人已绑定员工：给发起人姓名；人员范围外只让姓名为 null，部门名称跟组织详情范围走', async () => {
    reset();
    const full = byInitiator(await detail(), ids.boss.userId);
    expect(full).toMatchObject({ initiatorName: '直线经理甲', departmentName: '流程所属部门' });

    grants[PERSONNEL_OBJECT]!.scope = managementScope(w.tenant.id, [ids.other]);
    const noPerson = byInitiator(await detail(), ids.boss.userId);
    expect(noPerson).toMatchObject({ initiatorUserId: ids.boss.userId, initiatorName: null });
    expect(noPerson.departmentName, '组织范围没收窄，部门名称不受人员范围影响').toBe('流程所属部门');

    reset();
    grants[ORGANIZATION_OBJECT]!.detailScope = managementScope(w.tenant.id, [ids.other]);
    const noOrg = byInitiator(await detail(), ids.boss.userId);
    expect(noOrg).toMatchObject({ departmentId: ids.dept, departmentName: null, initiatorName: '直线经理甲' });
  });
});
