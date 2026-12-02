import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { addPending } from './AC-EN-BE2a-support.js';
import { errorOf, GENERIC_LINKED, linkedWorld } from './AC-EMP-F361-disclosure-support.js';
import { ORGANIZATION, recordWorld, type RecordWorld } from './AC-EMP-F361-support.js';
import { realOperator } from './AC-EMP-F612-real-support.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const database = useTestDb();
const EMPLOYMENT = '/api/tenant/employment';
const ORG = '/api/tenant/org/organizations';
const FOUNDED = '2026-09-20';
const START = '2026-09-12';
const LATE_ORG = '合成晚设立部门';
const CANDIDATE = '合成候选经理';
const INTERMEDIATE = '合成中间经理';
const SUBJECT = '删除范围员工';
const ROLE_ORG = '调入部门';

type Operator = Awaited<ReturnType<typeof realOperator>>;

async function expectDetailName(operator: Operator, path: string, name: string | null) {
  const response = await operator.request('GET', path);
  expect(response.status, await response.clone().text()).toBe(200);
  const body: unknown = await response.json();
  if (name === null) expect(body).not.toHaveProperty('name');
  else expect(body).toMatchObject({ name });
}

async function restrictOrganizationDetail(
  world: RecordWorld,
  operator: Operator,
  organization: { id: string; name: string; personInChargeId?: string; shopOwnerId?: string },
) {
  const policy = `/api/tenant/permission/scope-policies/TenantBase/${ORGANIZATION}/page/${ORGANIZATION}.detail`;
  const response = await operator.api.request('PUT', policy, { ...world.as, ifMatch: 0, body: { rules: [] } });
  expect(response.status, await response.clone().text()).toBe(200);
  expect((await operator.request('GET', `${ORG}/${organization.id}`)).status).toBe(404);
  const list = await operator.request('GET', ORG);
  expect(list.status, await list.clone().text()).toBe(200);
  expect(await list.json()).toMatchObject({ items: expect.arrayContaining([expect.objectContaining(organization)]) });
}

async function expectRefused(world: RecordWorld, request: () => Promise<Response>, status: number, reason: string) {
  const before = await world.effects();
  const error = await errorOf(await request());
  expect(error).toMatchObject({ status, code: status === 400 ? 'VALIDATION_FAILED' : 'CONFLICT', details: { reason } });
  expect(await world.effects()).toEqual(before);
  return error;
}

async function hireIn(world: RecordWorld, name: string, departmentId: string, directManagerId: string) {
  const employee = await world.session.employee(name);
  await world.session.business(
    employee.id,
    { kind: 'hire', mode: 'direct', effectiveDate: '2026-09-02', fields: { departmentId, directManagerId } },
    employee.revision,
  );
  return employee;
}

describe('AC-EMP-F616：沿用生产授权装配投影拒绝信封', () => {
  it.each([
    ['编辑待入职', '撤组织名称权'],
    ['直接新增兼职', '撤组织名称权'],
    ['编辑待入职', '缩组织详情范围'],
  ])('%s：%s后设立日错误信封全文无部门名', async (kind, restriction) => {
    const world = await recordWorld(database().db, `f616-founded-${kind}-${restriction}`);
    const late = await world.session.org(LATE_ORG, { establishedOn: FOUNDED });
    const operator = await realOperator(world);
    await operator.setScope(world.a.id, world.b.id, late.id);
    const detail = `${ORG}/${late.id}`;
    await expectDetailName(operator, detail, LATE_ORG);

    let request: () => Promise<Response>;
    let named: string;
    let generic: string;
    if (kind === '编辑待入职') {
      const pending = await addPending({ ...world, org: world.a }, START);
      request = () =>
        operator.request('PATCH', `${EMPLOYMENT}/records/${pending.recordId}`, {
          ifMatch: pending.business.revision,
          body: { fields: { departmentId: late.id } },
        });
      generic =
        `入职日期（${START}）不能早于任职部门的最早生效日期（${FOUNDED}），` +
        '请检查修改入职日期或通过修改部门的设立日期来调整部门最早生效日期';
      named = generic.replace('任职部门', `任职部门【${LATE_ORG}】`);
    } else {
      request = () =>
        operator.request('POST', `${EMPLOYMENT}/employees/${world.subject.employee.id}/part-times`, {
          body: { partTimeType: 'secondment', startDate: START, fields: { departmentId: late.id } },
        });
      generic = `兼职开始日期（${START}）不能早于兼职部门的最早生效日期（${FOUNDED}）`;
      named = generic.replace('兼职部门', `兼职部门【${LATE_ORG}】`);
    }

    const reason = 'ENTRY_BEFORE_DEPARTMENT_FOUNDED';
    expect(await expectRefused(world, request, 400, reason)).toMatchObject({
      message: named,
      details: { founded: FOUNDED },
    });

    if (restriction === '缩组织详情范围') {
      await restrictOrganizationDetail(world, operator, { id: late.id, name: LATE_ORG });
    } else {
      await operator.setOrganizationFields('name');
      await expectDetailName(operator, detail, null);
    }
    const denied = await expectRefused(world, request, 400, reason);
    expect(denied.text).not.toContain(LATE_ORG);
    expect(denied.text).not.toContain(late.id);
    expect(denied).toMatchObject({ message: generic, details: { founded: FOUNDED } });
  });

  it.each([
    ['通用新增', '撤员工姓名权'],
    ['通用新增', '缩中间经理范围'],
    ['通用编辑', '撤员工姓名权'],
    ['通用编辑', '缩中间经理范围'],
  ])('%s：%s后循环汇报信封不泄露路径', async (kind, restriction) => {
    const world = await recordWorld(database().db, `f616-cycle-${kind}`);
    const subject = world.subject.employee.id;
    const intermediate = await hireIn(world, INTERMEDIATE, world.c.id, subject);
    const candidate = await hireIn(world, CANDIDATE, world.b.id, intermediate.id);
    const operator = await realOperator(world);
    await operator.setEmployeeFields();
    await operator.setScope(world.a.id, world.b.id, world.c.id);
    const detail = `${EMPLOYMENT}/employees/${intermediate.id}`;
    await expectDetailName(operator, detail, INTERMEDIATE);

    const fields = { directManagerId: candidate.id };
    const employeeRevision = (await world.session.getEmployee(subject)).revision;
    const businessRevision = (await world.business(world.toB.id)).revision;
    const request = () =>
      kind === '通用新增'
        ? operator.request('POST', `${EMPLOYMENT}/employees/${subject}/businesses`, {
            ifMatch: employeeRevision,
            body: { kind: 'transfer', mode: 'direct', effectiveDate: START, fields },
          })
        : operator.request('PATCH', `${EMPLOYMENT}/records/${world.toB.id}`, {
            ifMatch: businessRevision,
            body: { fields },
          });
    const reason = 'REPORTING_CYCLE';
    const allowed = await expectRefused(world, request, 400, reason);
    const details = { reason, fields: { directManagerId: '直线经理会形成循环汇报' } };
    expect(allowed.details).toEqual({ ...details, from: kind === '通用新增' ? START : '2026-09-10' });
    expect(allowed.message).toBe(
      `存在以下循环汇报，请修改。${SUBJECT} 的直线经理汇报线循环：${SUBJECT}→${CANDIDATE}→${INTERMEDIATE}→${SUBJECT}`,
    );

    if (restriction === '撤员工姓名权') {
      await operator.setEmployeeFields('name');
      await expectDetailName(operator, detail, null);
    } else {
      await operator.setScope(world.a.id, world.b.id);
      expect((await operator.request('GET', detail)).status).toBe(404);
    }
    const denied = await expectRefused(world, request, 400, reason);
    for (const value of [INTERMEDIATE, SUBJECT, CANDIDATE, subject, candidate.id, intermediate.id]) {
      expect(denied.text).not.toContain(value);
    }
    expect(denied.message).toBe('存在循环汇报，请修改直线经理');
    expect(denied.details).toEqual(details);
  });

  it.each([
    ['撤 name 字段权', 'name'],
    ['撤 shopOwnerId 字段权', 'shopOwnerId'],
    ['缩组织详情范围', null],
  ])('旧通用删除：%s后联动信封全文不含部门名与角色', async (restriction, field) => {
    const { w: world, transfer } = await linkedWorld(database().db, `f616-linked-${restriction}`);
    const operator = await realOperator(world);
    await operator.setScope(world.a.id, world.b.id, world.to.id);
    const detail = `${ORG}/${world.to.id}`;
    await expectDetailName(operator, detail, ROLE_ORG);
    const revision = (await world.business(transfer.id)).revision;
    const request = () => operator.request('DELETE', `${EMPLOYMENT}/businesses/${transfer.id}`, { ifMatch: revision });
    const reason = 'EMPLOYMENT_LINKED_CHANGES_EXIST';
    const allowed = await expectRefused(world, request, 409, reason);
    expect(allowed.message).toContain(`【${ROLE_ORG}】负责人、店长`);
    expect(allowed.details?.linkages).toContainEqual(
      expect.objectContaining({ kind: 'organization', orgId: world.to.id, roles: ['personInCharge', 'shopOwner'] }),
    );

    if (field === null) {
      await restrictOrganizationDetail(world, operator, {
        id: world.to.id,
        name: ROLE_ORG,
        personInChargeId: world.subject.employee.id,
        shopOwnerId: world.subject.employee.id,
      });
    } else {
      await operator.setOrganizationFields(field);
      const response = await operator.request('GET', detail);
      expect(response.status).toBe(200);
      expect(await response.json()).not.toHaveProperty(field);
    }
    const denied = await expectRefused(world, request, 409, reason);
    expect(denied.text).not.toContain(ROLE_ORG);
    expect(denied.text).not.toContain('负责人');
    expect(denied.text).not.toContain('店长');
    expect(denied.text).not.toContain(world.to.id);
    expect(denied.message).toBe(GENERIC_LINKED);
    expect(denied.details).toEqual({ reason });
  });
});
