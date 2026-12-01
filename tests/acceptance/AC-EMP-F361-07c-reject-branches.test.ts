/**
 * F-361① S2 AC-EMP-F361-07（设计 §4.2 / §7）：新路由 `DELETE /records/:id` 上，通用删除内核的其余拒绝分支逐一直测。
 * 每个分支：真实 HTTP 拒绝（状态与原因码）→ 基线 1（时间轴、墓碑、成功审计、台账、事件一个不多）→ 命令失败按 DEC-067
 * 记 business_failed；能解除原因的分支再解除后原键之外的显式重提成功。夹具与旧通用删除验收同口径，只换请求路径。
 */
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { recordWorld, type RecordWorld } from './AC-EMP-F361-support.js';
import { NOW } from './AC-TRF-delete-support.js';
import { pauseOrgs, seedAdjustment } from './support/org-adjustment-execution.js';
import { tenantApi } from './support/tenant-api.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const database = useTestDb();

/** 拒绝：状态 + 原因码；基线 1 对比（含受影响员工的记录链）；返回响应体供追加断言。 */
async function expectRefused(
  w: RecordWorld,
  id: string,
  expected: { status: number; reason: string; employeeId?: string },
) {
  const employeeId = expected.employeeId ?? w.subject.employee.id;
  const before = { effects: await w.effects(), records: await w.session.records(employeeId) };
  const response = await w.removeRecord(id);
  const text = await response.clone().text();
  expect(response.status, text).toBe(expected.status);
  const body = (await response.json()) as { error: { code: string; details?: { reason?: string } } };
  // 多数拒绝用 details.reason 区分；未来版本是独立错误码（EmploymentError）
  expect(body.error.details?.reason ?? body.error.code, text).toBe(expected.reason);
  expect({ effects: await w.effects(), records: await w.session.records(employeeId) }).toEqual(before);
  expect(await w.failures()).toEqual([expect.objectContaining({ outcome: 'business_failed' })]);
  return body;
}

describe('AC-EMP-F361-07 其余拒绝分支（新路由）', () => {
  it('组织调整执行期间：删除会让前驱区间回到暂停部门 → 409 ORG_ADJUSTMENT_EXECUTING，不留副作用；暂停解除后可删', async () => {
    const w = await recordWorld(database().db, 'f361-07c-paused');
    const adjustment = await seedAdjustment(w.db, w.as.tenant, {
      createdBy: w.as.user,
      subjectOrgId: w.a.id,
      effectiveDate: '2026-10-01',
    });
    await pauseOrgs(w.db, w.as.tenant, adjustment.id, [w.a.id]);
    const body = await expectRefused(w, w.toB.id, { status: 409, reason: 'ORG_ADJUSTMENT_EXECUTING' });
    expect(body.error).toMatchObject({ details: { adjustmentCode: adjustment.code } });

    await withTenant(w.db, w.as.tenant, (tx) =>
      tx.execute(sql`DELETE FROM org_adjustment_pauses WHERE tenant_id=${w.as.tenant}`),
    );
    const retried = await w.removeRecord(w.toB.id);
    expect(retried.status, await retried.clone().text()).toBe(200);
  });

  it('恢复区间超出严格编制 → 409 ESTABLISHMENT_EXCEEDED，不留副作用', async () => {
    const w = await recordWorld(database().db, 'f361-07c-establishment');
    const api = tenantApi(w.db, { clock: NOW });
    const establishment = (path: string, body: object) =>
      api.request('POST', `/api/tenant/establishment${path}`, { ...w.as, ifMatch: 0, body });
    const scheme = await establishment('/schemes', {
      name: '合成严格控编方案',
      periodType: 'annual',
      maintenanceMode: 'local',
      startDate: '2026-01-01',
      occupancyRanges: [{ employmentType: 'internal' }],
    });
    expect(scheme.status, await scheme.clone().text()).toBe(201);
    const capacity = await establishment('/capacities', {
      orgId: w.a.id,
      schemeId: ((await scheme.json()) as { id: string }).id,
      periodStart: '2026-01-01',
      localCapacity: 1,
      strictControl: true,
    });
    expect(capacity.status, await capacity.clone().text()).toBe(201);
    // 乙 9/15 才调入 A：与主体员工在 A 的 9/1~9/9 不重叠；删除 9/10 的调出会让主体回到 A 并与乙重叠
    const yi = await w.session.employee('乙');
    await w.session.business(
      yi.id,
      { kind: 'hire', mode: 'direct', effectiveDate: '2026-09-01', fields: { departmentId: w.c.id } },
      yi.revision,
    );
    await w.session.business(
      yi.id,
      { kind: 'transfer', mode: 'direct', effectiveDate: '2026-09-15', fields: { departmentId: w.a.id } },
      (await w.session.getEmployee(yi.id)).revision,
    );
    await expectRefused(w, w.toB.id, { status: 409, reason: 'ESTABLISHMENT_EXCEEDED' });
  });

  it('已把“正式”传播到后续调动的转正记录 → 409 REGULARIZATION_STATUS_PROPAGATED，不留副作用', async () => {
    const w = await recordWorld(database().db, 'f361-07c-regularization');
    const { employee } = await w.hired('转正员工', { probation: true });
    const next = async (body: Record<string, unknown>) =>
      w.session.business(employee.id, body, (await w.session.getEmployee(employee.id)).revision);
    await next({ kind: 'transfer', mode: 'direct', effectiveDate: '2026-12-01', fields: { departmentId: w.to.id } });
    const regularization = await next({
      kind: 'regularization',
      mode: 'direct',
      effectiveDate: '2026-11-01',
      fields: {},
    });
    await expectRefused(w, regularization.id, {
      status: 409,
      reason: 'REGULARIZATION_STATUS_PROPAGATED',
      employeeId: employee.id,
    });
  });

  it('恢复区间让前一条的经理与他人互为经理 → 400 REPORTING_CYCLE，不留副作用', async () => {
    const w = await recordWorld(database().db, 'f361-07c-cycle');
    const yi = await w.hired('乙');
    const jia = await w.session.employee('甲');
    const as = (date: string, fields: Record<string, unknown>, id = jia.id) =>
      w.session
        .getEmployee(id)
        .then((e) =>
          w.session.business(id, { kind: 'transfer', mode: 'direct', effectiveDate: date, fields }, e.revision),
        );
    await w.session.business(
      jia.id,
      {
        kind: 'hire',
        mode: 'direct',
        effectiveDate: '2026-09-01',
        fields: { departmentId: w.a.id, directManagerId: yi.employee.id },
      },
      jia.revision,
    );
    const middle = await as('2026-09-10', { departmentId: w.to.id, directManagerId: null });
    await as('2026-09-25', { departmentId: w.a.id, directManagerId: null });
    await as('2026-09-15', { departmentId: w.a.id, directManagerId: jia.id }, yi.employee.id);
    await expectRefused(w, middle.id, { status: 400, reason: 'REPORTING_CYCLE', employeeId: jia.id });
  });

  it('恢复区间中途前一条的部门被停用 → 400 EMPLOYMENT_DEPARTMENT_DISABLED，不留副作用', async () => {
    const w = await recordWorld(database().db, 'f361-07c-disabled');
    const disabled = await tenantApi(w.db, { clock: NOW }).request('PATCH', `/api/tenant/org/organizations/${w.a.id}`, {
      ...w.as,
      ifMatch: w.a.revision,
      body: { enabled: false, effectiveDate: '2026-09-15' },
    });
    expect(disabled.status, await disabled.clone().text()).toBe(200);
    await w.addBusiness({
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-09-25',
      fields: { departmentId: w.c.id },
    });
    await expectRefused(w, w.toB.id, { status: 400, reason: 'EMPLOYMENT_DEPARTMENT_DISABLED' });
  });

  it('跨周期的后一条（实习转正新开周期）→ 409 EMPLOYMENT_FUTURE_VERSION_EXISTS', async () => {
    const w = await recordWorld(database().db, 'f361-07c-future-cross');
    const intern = await w.session.employee('实习生');
    await w.session.business(
      intern.id,
      {
        kind: 'hire',
        mode: 'direct',
        effectiveDate: '2026-09-01',
        fields: { employType: 'intern', departmentId: w.a.id },
      },
      intern.revision,
    );
    const transfer = await w.session.business(
      intern.id,
      { kind: 'transfer', mode: 'direct', effectiveDate: '2026-09-10', fields: { departmentId: w.to.id } },
      (await w.session.getEmployee(intern.id)).revision,
    );
    const regularized = await w.session.request('POST', `/interns/${intern.id}/regularize`, {
      ifMatch: (await w.session.getEmployee(intern.id)).revision,
      idempotencyKey: `reg-${intern.id}`,
      body: { effectiveDate: '2026-09-20', departmentId: w.to.id, probation: false },
    });
    expect(regularized.status, await regularized.clone().text()).toBe(201);
    await expectRefused(w, transfer.id, {
      status: 409,
      reason: 'EMPLOYMENT_FUTURE_VERSION_EXISTS',
      employeeId: intern.id,
    });
  });
});
