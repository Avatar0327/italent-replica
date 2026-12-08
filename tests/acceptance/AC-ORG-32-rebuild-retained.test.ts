/**
 * AC-ORG-32（取自 3b2bb4b 的 AC-ORG-31-33.test.ts，F-036 S5′ 复核）：区间内只有组织调整 / 后补调动传播的组织调整时，
 * 迟到执行按最终位置重建，撤回提前结果、保留人工更正；这三例不含独立业务与在途申请，S5′ 不改变其期望。
 */
import { useTestDb } from '@italent/testkit';
import { sql, withTenant } from '@italent/db';
import { expect, it } from 'vitest';
import { activationWorld, type ActivationWorld } from './AC-TRF-activation-support.js';
import { tenantApi } from './support/tenant-api.js';

const database = useTestDb();
function orgApi(w: ActivationWorld) {
  const api = tenantApi(w.db, { clock: () => new Date('2026-10-01T01:00:00Z') });
  return (method: string, path: string, body: object, revision = 0) =>
    api.request(method, `/api/tenant/${path}`, {
      user: w.session.user.id,
      tenant: w.session.tenant.id,
      ifMatch: revision,
      body,
    });
}
async function rename(w: ActivationWorld, org = w.from, effectiveDate = '2026-10-09', viaImport = false) {
  if (viaImport) {
    const response = await orgApi(w)('POST', 'org/import', {
      rows: [
        {
          sourceCode: org.id,
          orgId: org.id,
          code: `I${org.id.slice(0, 8)}`,
          name: `${org.name}改名`,
          parentId: w.session.tenant.id,
          expectedRevision: org.revision,
          startDate: effectiveDate,
          addEmployment: true,
        },
      ],
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return;
  }
  const response = await orgApi(w)(
    'PATCH',
    `org/organizations/${org.id}`,
    { name: `${org.name}改名`, effectiveDate, addEmployment: true },
    org.revision,
  );
  expect(response.status, await response.clone().text()).toBe(200);
}

it.each([false, true])('AC-ORG-32 直接未来调动迟到改期，撤回派生组织调整提前结果（导入=%s）', async (viaImport) => {
  const w = await activationWorld(database().db, 'org32');
  const person = await w.hired();
  const transfer = await w.session.business(
    person.employee.id,
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-10-05',
      fields: { departmentId: w.to.id, place: '新地点' },
    },
    person.hire.employeeRevision,
  );
  await rename(w, w.to, '2026-10-09', viaImport);
  const before = (await w.session.records(person.employee.id, '2026-10-09')).find((r) => r.kind === 'org_adjustment')!;
  expect(before.fields.departmentId).toBe(w.to.id);
  expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ failed: [], errors: [] });
  const adjustment = (await w.session.records(person.employee.id, '2026-10-09')).find((r) => r.isCurrent)!;
  expect(adjustment.id).toBe(before.id);
  expect.soft(adjustment.fields.departmentId).toBe(w.from.id);
  expect.soft(adjustment.fields.place).toBe('原地点');
  const current = (await w.session.records(person.employee.id, '2026-10-10')).find((r) => r.isCurrent)!;
  expect(current).toMatchObject({
    id: transfer.id,
    effectiveDate: '2026-10-10',
    fields: { departmentId: w.to.id, place: '新地点' },
  });
  const history = () =>
    withTenant(w.db, w.session.tenant.id, async (tx) => {
      const result = await tx.execute(sql`SELECT r.department_id AS original,
      (SELECT count(*)::int FROM employment_payload_versions p
        WHERE p.tenant_id=r.tenant_id AND p.business_id=r.id) AS versions,
      (SELECT count(*)::int FROM audit_events a WHERE a.tenant_id=r.tenant_id AND a.object_id=r.id::text
        AND a.action='employment.org-adjustment.rebased') AS audits,
      (SELECT count(*)::int FROM employment_outbox o WHERE o.tenant_id=r.tenant_id AND o.object_id=r.id
        AND o.event_type='employment.org-adjustment.rebased') AS events
      FROM employment_records r WHERE r.tenant_id=${w.session.tenant.id} AND r.id=${before.id}::uuid`);
      return Array.isArray(result) ? result : (result as { rows: unknown[] }).rows;
    });
  expect(await history()).toEqual([{ original: w.to.id, versions: 2, audits: 1, events: 1 }]);
  expect(await w.runScheduler('2026-10-10T02:00:00Z')).toMatchObject({ failed: [], errors: [] });
  expect(await history()).toEqual([{ original: w.to.id, versions: 2, audits: 1, events: 1 }]);
});

it('AC-ORG-32 迟到改期保留人工更正及实际执行日之后的组织调整快照', async () => {
  const w = await activationWorld(database().db, 'org32preserve');
  const person = await w.hired();
  await w.session.business(
    person.employee.id,
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-10-05',
      fields: { departmentId: w.to.id, place: '调动地点' },
    },
    person.hire.employeeRevision,
  );
  await rename(w, w.to);
  const first = (await w.session.records(person.employee.id, '2026-10-09')).find((r) => r.kind === 'org_adjustment')!;
  const corrected = await w.session.request('PATCH', `/records/${first.id}`, {
    ifMatch: (await w.business(first.id)).revision,
    body: { fields: { place: '人工更正' } },
  });
  expect(corrected.status, await corrected.clone().text()).toBe(200);
  await rename(w, { ...w.to, revision: 2, name: '第二次改名' }, '2026-10-12');
  const future = (await w.session.records(person.employee.id, '2026-10-12')).find((r) => r.isCurrent)!;
  expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ failed: [], errors: [] });
  const early = (await w.session.records(person.employee.id, '2026-10-09')).find((r) => r.isCurrent)!;
  expect(early.fields).toMatchObject({ departmentId: w.from.id, place: '人工更正' });
  const later = (await w.session.records(person.employee.id, '2026-10-12')).find((r) => r.isCurrent)!;
  expect(later.id).toBe(future.id);
  // L 落地到实际执行日 10-10，排在 10-12 的组织调整之前：它重新继承最新前驱 L，而不是 10-09 那条的人工更正
  //（DEC-975 阶段②重继承；原“快照不动”的期望属于 F-036 之前）。其余字段与落地前一致。
  expect(later.fields).toEqual({ ...future.fields, place: '调动地点' });
});

it('AC-ORG-32 后补调动曾传播到组织调整：前一笔迟到已重建过组织调整，后一笔迟到的第二次重建同样自动落地（S6′）', async () => {
  // 第二次重建（设计 §10.2 条件 g）由 S6′ 放开：不再记 REBUILD_REQUIRED，组织调整保留重建结果。
  const w = await activationWorld(database().db, 'org32propagated');
  const person = await w.hired();
  const finalOrg = await w.session.org('最终部门', { establishedOn: '2026-01-01' });
  const transfer = async (date: string, departmentId: string) =>
    w.session.business(
      person.employee.id,
      { kind: 'transfer', mode: 'direct', effectiveDate: date, fields: { departmentId } },
      (await w.session.getEmployee(person.employee.id)).revision,
    );
  const first = await transfer('2026-10-05', w.to.id);
  await rename(w, w.to);
  const last = await transfer('2026-10-06', finalOrg.id);
  const run = await w.runScheduler('2026-10-10T01:00:00Z');
  expect(run).toMatchObject({ failed: [], errors: [] });
  expect(run.activated).toEqual(expect.arrayContaining([last.id]));
  for (const target of [first, last])
    expect((await w.business(target.id)).activation).toMatchObject({ status: 'effective' });
  expect((await w.business(last.id)).fields).toMatchObject({ departmentId: finalOrg.id });
  expect((await w.todos()).map((item) => item.id)).toEqual([]);
});
