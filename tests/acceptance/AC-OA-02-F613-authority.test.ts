/** F-613 第 2 轮：真实授权配置、执行器默认范围解析及两个明细分区的披露。 */
import { bootstrapTenantAdmin } from '@italent/api';
import { getTenant, sql } from '@italent/db';
import { CONTRACT_OBJECT } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { findCurrentRecord } from '../../apps/api/src/modules/employment/read-model.js';
import { readEmploymentEmployee, lockEmploymentBusiness } from '../../apps/api/src/modules/employment/record-store.js';
import {
  appendEmploymentState,
  createEmploymentBusiness,
} from '../../apps/api/src/modules/employment/write-service.js';
import {
  runOrgAdjustmentTenant,
  type RunnerOptions,
} from '../../apps/api/src/modules/org-adjustment/execution-runner.js';
import { RUNNER_LEASE_MS } from '../../apps/api/src/modules/org-adjustment/runner-lease.js';
import { createPermissionAuthorizer } from '../../apps/api/src/modules/permission/authorizer.js';
import { setup } from './AC-OA-02-05-support.js';
import { BASE, MAIN, ORG } from './AC-OA-head-support.js';
import { addMember, BASE as PERM, createProfile, grant, makeGrantable, setObjectPermission } from './AC-PRM-support.js';
import { getTenantUser } from './AC-PRM-users-support.js';
import { HR } from './support/f061.js';
import { withHeldLock } from './support/pg-interleave.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const setupCase = (label: string, outsideSubordinates: 0 | 1 | 2 = 0) =>
  setup(testDb().db, label, { outsideSubordinates });
type Case = Awaited<ReturnType<typeof setupCase>>;
const run = ({ w }: Case, options: RunnerOptions = {}) => runOrgAdjustmentTenant(w.db, w.tenant, w.clock, options);
const ok = async (response: Response, status = 200) =>
  expect(response.status, await response.clone().text()).toBe(status);

async function permission({ w, view }: Case) {
  const { db, clock } = w;
  const tenant = (await getTenant(db, w.tenant.id))!;
  const api = tenantApi(db, { clock, authorize: createPermissionAuthorizer(db, undefined, clock) });
  const admin = await addMember({ db, tenant } as Parameters<typeof addMember>[0], 'f613-admin');
  const adminRecord = await bootstrapTenantAdmin(db, { tenantId: tenant.id, userId: admin.id }, cmd());
  const world = { db, tenant, api, admin, adminRecord, asAdmin: { user: admin.id, tenant: tenant.id } };
  const profile = await createProfile(world, `f613-${uniqueSuffix()}`);
  for (const { objectCode, dataOperations, fields, buttons } of HR.objects) {
    if (
      ![
        MAIN,
        ORG,
        CONTRACT_OBJECT,
        'TenantBase.EmploymentRecord',
        'TenantBase.Employee',
        'TenantBase.OrganizationApprovalDetail',
      ].includes(objectCode)
    )
      continue;
    await ok(
      await setObjectPermission(
        world,
        profile,
        { dataOperations, fields: [...fields], buttons: [...buttons] },
        objectCode,
      ),
    );
  }
  await makeGrantable(world, [profile.id]);
  const scope = async (userId: string, refs: readonly (string | readonly [string, boolean])[], ifMatch = 0) => {
    const orgRanges = refs.map((ref) =>
      typeof ref === 'string'
        ? { orgId: ref, includeDescendants: true }
        : { orgId: ref[0], includeDescendants: ref[1] },
    );
    await ok(
      await api.request('PUT', `${PERM}/scopes/${userId}/TenantBase`, {
        ...world.asAdmin,
        ifMatch,
        body: { kind: 'org_range', orgRanges },
      }),
    );
  };
  const assign = async (userId: string, refs: Parameters<typeof scope>[1]) => {
    await ok(await grant(world, userId, profile.id), 201);
    await scope(userId, refs);
  };
  const allTestOrgs = [[w.subject, false], w.a, w.b] as const;
  await assign(w.hr.id, allTestOrgs);
  const asHr = { user: w.hr.id, tenant: tenant.id };
  const approve = async (patch?: Record<string, unknown>) => {
    const revision = async () => (await w.stored(view.id))!.revision;
    if (patch)
      await ok(
        await api.request('POST', `${BASE}/${view.id}/org-items`, {
          ...asHr,
          ifMatch: await revision(),
          body: patch,
        }),
        201,
      );
    await ok(
      await api.request('POST', `${BASE}/${view.id}/submit`, {
        ...asHr,
        ifMatch: await revision(),
        body: {},
      }),
    );
    const approvalBase = '/api/tenant/approval';
    const list = await api.request('GET', `${approvalBase}/instances?role=initiated&businessId=${view.id}`, asHr);
    await ok(list);
    const { items } = (await list.json()) as { items: { id: string }[] };
    expect(items).toHaveLength(1);
    for (const actor of [w.hrbp, w.head]) {
      await assign(actor.userId, allTestOrgs);
      const detail = await api.request('GET', `${approvalBase}/instances/${items[0]!.id}`, asHr);
      await ok(detail);
      const instance = (await detail.json()) as Awaited<ReturnType<typeof w.instance>>;
      const task = instance.tasks.find((entry) => entry.status === 'pending' && entry.assigneeUserId === actor.userId);
      expect(task).toBeDefined();
      await ok(
        await api.request('POST', `${approvalBase}/tasks/${task!.id}/approve`, {
          user: actor.userId,
          tenant: tenant.id,
          ifMatch: instance.revision,
          body: { comment: '合成同意' },
        }),
      );
    }
  };
  const seeAllOrg = async () =>
    ok(
      await api.request('PUT', `${PERM}/profiles/${profile.id}/data-scopes/TenantBase`, {
        ...world.asAdmin,
        ifMatch: 0,
        body: { targetKind: 'entity', targetCode: ORG, seeAll: true },
      }),
    );
  return { ...world, approve, assign, scope, seeAllOrg };
}

const group = async ({ w, view, unit, sub1, sub2, newHead }: Case) => ({
  version: await w.versionCount(unit),
  records: await Promise.all([sub1, sub2, newHead].map((id) => w.records(id))),
  rows: await w.transferRows(view.id),
});

async function denied(c: Case, before: Awaited<ReturnType<typeof group>>) {
  const { w, view } = c;
  const after = await group(c);
  expect(after.version, '真实撤权后来源组织不得先提交').toBe(before.version);
  expect(after.records, '真实撤权后不得提交组内生成任职').toEqual(before.records);
  expect(after.rows).toHaveLength(before.rows.length);
  for (const row of after.rows)
    expect(row).toMatchObject({
      exec_phase: 2,
      execution_result: 2,
      execution_reason: 'APPLICANT_OUT_OF_SCOPE',
      created_business_id: null,
    });
  expect([...(await w.outcomes(view.id)).values()]).toMatchObject([
    { exec_phase: 2, execution_result: 2, execution_reason: 'APPLICANT_OUT_OF_SCOPE' },
  ]);
  expect(await w.headRow(view.id)).toMatchObject({ success_count: 0, failure_count: 1 + before.rows.length });
}

const advanceLease = ({ w }: Case) => w.advance(RUNNER_LEASE_MS + 1);

it.runIf(Boolean(process.env.TEST_DATABASE_URL))(
  'AC-OA-02 忙锁期间经管理员接口移出申请人，接管时整组拒绝',
  async () => {
    const c = await setupCase('f613-revoke-membership');
    const { w, view, sub2 } = c;
    const auth = await permission(c);
    await auth.approve(c.headChange());
    const before = await group(c);

    await withHeldLock(
      {
        run: w.inTenant,
        take: (tx) =>
          tx.execute(sql`SELECT id FROM employment_employees
      WHERE tenant_id=${w.tenant.id} AND id=${sub2}::uuid FOR NO KEY UPDATE`),
      },
      async (lock) => {
        expect(await lock.track(run(c, { holderToken: 'f613-busy' }))).toMatchObject({
          stopped: 'busy',
          completed: [],
        });
        expect(await w.headRow(view.id)).toMatchObject({ execution_status: 3 });
        const member = await getTenantUser(auth, w.hr.id);
        const removed = await auth.api.request('POST', `${PERM}/users/${w.hr.id}/remove`, {
          ...auth.asAdmin,
          ifMatch: member.membershipRevision,
        });
        await ok(removed);
        expect(await removed.json()).toMatchObject({ membershipStatus: 'revoked' });
      },
    );
    advanceLease(c);
    expect(await run(c, { holderToken: 'f613-new-owner' })).toMatchObject({ completed: [view.id] });

    await denied(c, before);
  },
);

it('AC-OA-02 仅撤生成行一名员工的任职范围，整组回滚', async () => {
  const c = await setupCase('f613-revoke-employee', 1);
  const { w } = c;
  const auth = await permission(c);
  await auth.seeAllOrg();
  await auth.approve(c.headChange());
  const before = await group(c);
  expect(before.rows).toHaveLength(3);
  await auth.scope(w.hr.id, [[w.subject, false], w.a], 1);

  await run(c);

  await denied(c, before);
});

it('AC-OA-02 来源组织撤权且外部门生成行 revision 变了，整组只返回范围拒绝', async () => {
  const c = await setupCase('f613-revoke-source', 2);
  const { w, view, sub1 } = c;
  const auth = await permission(c);
  await auth.approve(c.headChange({ adjustNewHeadManager: false }));
  expect((await w.transferRows(view.id)).map((row) => row.department_id)).toEqual([w.b, w.b]);
  await auth.scope(w.hr.id, [[w.subject, false], [w.a, false], w.b], 1);
  await w.inTenant((tx) =>
    tx.execute(sql`UPDATE employment_employees SET revision=revision+1
    WHERE tenant_id=${w.tenant.id} AND id=${sub1}::uuid`),
  );
  const before = await group(c);

  await run(c);

  await denied(c, before);
});

it('AC-OA-02 分页接管更换过期租约后使用实时任职范围', async () => {
  const c = await setupCase('f613-revoke-page');
  const { w, unit, view, sub1, sub2, newHead, boss } = c;
  const child = await w.org('ZZ_仅分页子组织', unit);
  const deniedEmployee = await w.staff(child);
  const auth = await permission(c);
  await auth.approve(c.headChange({ name: 'ZZ_分页改名', addEmployment: true }));
  const before = await w.versionCount(unit);
  await expect(
    run(c, {
      holderToken: 'f613-t1',
      hooks: {
        afterStep: () => {
          throw new Error('T1 已提交');
        },
      },
    }),
  ).rejects.toThrow('T1 已提交');
  const [first] = [...(await w.outcomes(view.id)).values()];
  expect(first).toMatchObject({ exec_phase: 1, employment_done: 0 });
  const committed = await w.transferRows(view.id);
  expect(committed.map((row) => [row.exec_phase, row.execution_result])).toEqual([
    [2, 1],
    [2, 1],
    [2, 1],
  ]);
  await auth.scope(
    w.hr.id,
    [
      [w.subject, false],
      [unit, false],
    ],
    1,
  );
  expect(await run(c, { holderToken: 'f613-t2' })).toMatchObject({ claimed: false });
  advanceLease(c);

  expect(await run(c, { holderToken: 'f613-t2' })).toMatchObject({ claimed: true, completed: [view.id] });

  expect(await w.transferRows(view.id)).toEqual(committed);
  expect([...(await w.outcomes(view.id)).values()]).toMatchObject([
    {
      exec_phase: 2,
      execution_result: 2,
      execution_reason: 'EMPLOYMENT_PARTIAL',
      executed_version_id: first!.executed_version_id,
      employment_done: 3,
      employment_failed: 1,
    },
  ]);
  expect(await w.failures(view.id)).toEqual([
    { item_id: first!.id, employee_id: deniedEmployee, reason: 'APPLICANT_OUT_OF_SCOPE' },
  ]);
  expect(await w.headRow(view.id)).toMatchObject({ success_count: 3, failure_count: 1, pauses: 0 });
  expect(await w.versionCount(unit)).toBe(before + 1);
  for (const id of [sub1, sub2, newHead]) {
    const record = await w.inTenant((tx) => findCurrentRecord(tx, w.tenant.id, id, '2026-11-01'));
    expect(record?.fields.directManagerId).toBe(id === newHead ? boss : newHead);
    expect((await w.records(id)).filter((record) => record.kind === 'org_adjustment')).toHaveLength(1);
  }
});

it('AC-OA-37 合同范围经接口撤回，含合同联动的调动组保持零写入', async () => {
  const c = await setupCase('f613-revoke-contract');
  const { w, view, sub1 } = c;
  const contractId = await w.contractOf(sub1);
  const auth = await permission(c);
  const linkage = { contract: { targetId: contractId, fields: { endDate: '2029-10-09' } } };
  await ok(
    await auth.api.request('POST', `${BASE}/${view.id}/transfer-items`, {
      user: w.hr.id,
      tenant: w.tenant.id,
      ifMatch: (await w.stored(view.id))!.revision,
      body: w.transferBody(sub1, { orgId: w.b }, { linkage }),
    }),
    201,
  );
  await auth.approve();
  const before = await group(c);
  const path = `${PERM}/scope-policies/TenantBase/${CONTRACT_OBJECT}/entity/${CONTRACT_OBJECT}`;
  const current = await auth.api.request('GET', path, auth.asAdmin);
  await ok(current);
  const { revision } = (await current.json()) as { revision: number };
  await ok(await auth.api.request('PUT', path, { ...auth.asAdmin, ifMatch: revision, body: { rules: [] } }));

  await run(c);

  const after = await group(c);
  expect(after.version).toBe(before.version);
  expect(after.records).toEqual(before.records);
  expect(after.rows).toMatchObject([
    { execution_result: 2, execution_reason: 'APPLICANT_OUT_OF_SCOPE', created_business_id: null },
  ]);
  expect(await w.contractChanges(sub1)).toEqual([]);
  expect(await w.headRow(view.id)).toMatchObject({ success_count: 0, failure_count: 1 });
});

it('AC-OA-02 受限查看者读取组织与调动分区只见组级失败', async () => {
  const c = await setupCase('f613-receipt-real', 1);
  const { w, view, sub1, sub2, newHead } = c;
  const auth = await permission(c);
  const ctx = {
    tenantId: w.tenant.id,
    userId: w.hr.id,
    timezone: w.tenant.timezone,
    now: w.clock(),
    commandId: cmd().commandId,
    expectedRevision: 0,
  };
  await w.inTenant(async (tx) => {
    const employee = await readEmploymentEmployee(tx, ctx, sub1);
    const pending = await createEmploymentBusiness(tx, { ...ctx, expectedRevision: employee.revision }, sub1, {
      kind: 'transfer',
      mode: 'application',
      effectiveDate: '2026-12-01',
      fields: { departmentId: w.b },
    });
    const business = await lockEmploymentBusiness(tx, { ...ctx, expectedRevision: pending.revision }, pending.id);
    await appendEmploymentState(tx, ctx, business, 'in_review');
    await appendEmploymentState(tx, ctx, business, 'approved');
  });
  await auth.approve(c.headChange());
  const before = await group(c);
  const viewer = await addMember(auth, 'f613-viewer');
  await auth.assign(viewer.id, [[w.subject, false], w.a]);

  await run(c);

  const after = await group(c);
  expect(after.version).toBe(before.version);
  expect(after.records).toEqual(before.records);
  const results = [];
  for (const section of ['org', 'transfer']) {
    const res = await auth.api.request('GET', `${BASE}/${view.id}/items/${section}`, {
      user: viewer.id,
      tenant: w.tenant.id,
    });
    await ok(res);
    const text = await res.text();
    for (const privateValue of [sub1, 'TRANSFER_APPROVED_PENDING', '2026-12-01', '当前存在未生效的调动记录'])
      expect(text).not.toContain(privateValue);
    const { items } = JSON.parse(text) as { items: { employeeId?: string; executionReason: string }[] };
    expect(items).toHaveLength(section === 'org' ? 1 : 2);
    if (section === 'transfer') expect(items.map((item) => item.employeeId).sort()).toEqual([sub2, newHead].sort());
    results.push(...items);
  }
  for (const row of results)
    expect(row).toMatchObject({
      executionResult: 2,
      executionReason: 'CONFLICT',
      executionMessage: '组织调整执行组未完成',
    });
});
