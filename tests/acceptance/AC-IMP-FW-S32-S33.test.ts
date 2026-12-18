import './support/exit-gate-enforced.js';
import { randomUUID } from 'node:crypto';
import { orgObjects, withTenant, orgVersions, eq, desc } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { underGate } from './AC-IMP-FW-gate-support.js';
import { orgSession } from './AC-ORG-support.js';
import { orgPeopleWorld } from './AC-ORG-people-support.js';
import { activationWorld } from './AC-TRF-activation-support.js';
import { execWorld } from './AC-OA-exec-support.js';
import { rename } from './AC-OA-items-support.js';
import { linkageWorld } from './AC-PT-linkage-support.js';
import { dutyExitWorld, TODAY } from './AC-DT-exit-support.js';
import { headItem } from './AC-DT-menu-support.js';
import { updateOrganization } from '../../apps/api/src/modules/org/write-service.js';

const database = useTestDb();

it('AC-IMP-FW S-32 无根修改 NOT_FOUND，不在被捕获的错误之后留下根', async () => {
  const { db } = database();
  const { tenant, user } = await orgSession(db, 'no-root');
  await withTenant(db, tenant.id, async (tx) => {
    const ctx = {
      tenantId: tenant.id,
      userId: user.id,
      rootName: tenant.name,
      timezone: tenant.timezone,
      now: new Date(),
      commandId: randomUUID(),
      expectedRevision: 0,
    };
    await expect(
      updateOrganization(tx, ctx, randomUUID(), { name: '不存在', effectiveDate: '2026-10-01' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await tx.select().from(orgObjects)).toHaveLength(0);
  });
});
it('AC-IMP-FW S-32 改名并新增任职：员工 → 组织，不取 gate', async () => {
  const { db } = database();
  const w = await orgPeopleWorld(db, 'rename-link');
  const org = await w.org('原名');
  const person = await w.hire('合成员工', { departmentId: org.id });
  const effectiveDate = '2026-10-08';
  const response = await underGate(db, w.tenant.id, 'employeeFirst', () =>
    w.patchOrg(org, { name: '新名', addEmployment: true, effectiveDate }),
  );
  expect(response.status).toBe(200);
  expect(await w.employmentRecords(person.id, effectiveDate)).toContainEqual(
    expect.objectContaining({ kind: 'org_adjustment', effectiveDate }),
  );
});

it.each(['direct', 'application'] as const)('AC-IMP-FW S-32 / S-33 %s 调动生效同事务写任职与负责人', async (mode) => {
  const { db } = database();
  const w = await activationWorld(db, 'gate-transfer-' + mode);
  const { employee, hire } = await w.hired();
  const fields = { departmentId: w.to.id, isDepartmentHead: true };
  const effectiveDate = mode === 'direct' ? '2026-10-01' : '2026-10-10';
  if (mode === 'application') {
    const draft = await w.apply(employee.id, effectiveDate, fields);
    await w.approve(draft, '2026-10-01T01:00:00Z');
    expect((await w.session.records(employee.id)).some((r) => r.kind === 'transfer' && r.isCurrent)).toBe(false);
  }
  await underGate(db, w.session.tenant.id, 'employeeFirst', async () => {
    if (mode === 'direct') {
      const saved = await w.session.business(
        employee.id,
        { kind: 'transfer', mode, effectiveDate, fields },
        hire.employeeRevision,
      );
      expect(saved.status).toBe('effective');
    } else {
      expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ errors: [], failed: [] });
    }
  });
  expect(await w.session.records(employee.id, effectiveDate)).toContainEqual(
    expect.objectContaining({
      kind: 'transfer',
      isCurrent: true,
      effectiveDate,
      fields: expect.objectContaining(fields),
    }),
  );
  await withTenant(db, w.session.tenant.id, async (tx) => {
    const [latest] = await tx
      .select()
      .from(orgVersions)
      .where(eq(orgVersions.orgId, w.to.id))
      .orderBy(desc(orgVersions.versionNo))
      .limit(1);
    expect(latest).toMatchObject({ personInChargeId: employee.id, startDate: effectiveDate });
  });
});
it('AC-IMP-FW S-32 兼职设部门负责人', async () => {
  const { db } = database();
  const w = await linkageWorld(db, 'gate-pt');
  await underGate(db, w.tenantId, 'link', () => w.create({ isDepartmentHead: true }));
  expect(await w.headOf(w.partTimeOrg.id)).toBe(w.employeeId);
});
it('AC-IMP-FW S-32 职责转交、离职清职责', async () => {
  const { db } = database();
  const w = await dutyExitWorld(db, 'gate-duty');
  const org = await w.headedOrg('转交组织');
  const other = await w.headedOrg('清空组织');
  const peer = await w.peer('接收人');
  await underGate(db, w.tenantId, 'link', () =>
    w.submitted(w.employee.id, { timing: 'immediate', items: [headItem(org.id, peer.id)] }),
  );
  expect(await w.headAt(org.id, TODAY)).toBe(peer.id);
  const exit = await w.approvedApplication('leave', '2026-10-20', TODAY);
  expect(await underGate(db, w.tenantId, 'link', () => w.activate(exit.id, '2026-10-21'))).toMatchObject({
    outcome: 'effective',
  });
  expect(await w.headAt(other.id, '2026-10-21')).toBeNull();
});
it('AC-IMP-FW S-32 组织调整只改组织', async () => {
  const { db } = database();
  const w = await execWorld(db, 'gate-change');
  const target = await w.org('原名', w.a);
  await w.approved([w.a], [rename(target, { name: '新名' })]);
  await underGate(db, w.tenant.id, 'link', () => w.run());
  expect(await w.orgAt(target)).toMatchObject({ name: '新名' });
});
