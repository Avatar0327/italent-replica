import { randomUUID } from 'node:crypto';
import type { Authorizer } from '@italent/api';
import { sql, withTenant, type Tx } from '@italent/db';
import { MODULE_OBJECTS, STANDARD_PROFILES } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { assignUserAppScope } from '../../apps/api/src/modules/permission/data-scope-admin.js';
import { grantStandardProfile, installProfile } from '../../apps/api/src/modules/permission/standard-profiles.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { readCapacity } from '../../apps/api/src/modules/establishment/capacity-read.js';
import { rowsOf } from '../../apps/api/src/modules/establishment/store.js';
import { transferWorld } from './AC-OA-11cb-support.js';
import { carriedWorld } from './AC-TRF-47-EST-08-support.js';
import { tenantApi } from './support/tenant-api.js';

const database = useTestDb();
type World = Awaited<ReturnType<typeof carriedWorld>>;
type Person = Awaited<ReturnType<World['hired']>>;
const date = '2026-10-05';
const organizationScope = (orgIds: string[]) => ({
  ...EMPTY_SCOPE,
  hasDataPermission: true,
  orgIds,
  terms: [{ dimension: 'organization' as const, orgIds, personIds: [] }],
});
const unavailable = (name: string) =>
  `找不到调动前部门【${name}】及其上级部门对应周期的编制，或该人员调动前不占编，无法执行带编制调动`;

function child(w: World, parentId: string) {
  return w.session.org('合成原部门', { establishedOn: '2026-01-01', parents: { admin: { parentId } } });
}

async function employeeIn(w: World, departmentId: string) {
  const employee = await w.session.employee('合成调动员工');
  const hire = await w.session.business(
    employee.id,
    { kind: 'hire', mode: 'direct', effectiveDate: '2026-09-01', fields: { departmentId, employType: 'internal' } },
    employee.revision,
  );
  return { employee, hire };
}

function allocations(w: World) {
  const tenantId = w.session.tenant.id;
  return withTenant(w.db, tenantId, async (tx) =>
    rowsOf<{ capacityId: string; localDelta: number; reversed: boolean }>(
      await tx.execute(sql`
        SELECT capacity_id AS "capacityId", local_delta AS "localDelta", reversed
        FROM transfer_establishment_allocations WHERE tenant_id=${tenantId} ORDER BY local_delta, capacity_id`),
    ),
  );
}

async function snapshot(w: World, person: Person) {
  return {
    capacities: await w.capacities(),
    audit: await w.history(),
    allocations: await allocations(w),
    records: await w.session.records(person.employee.id, date),
    revision: (await w.session.getEmployee(person.employee.id)).revision,
  };
}

function restrictedSave(w: World, person: Person, sourceId: string, orgIds: string[], denyCarry = false) {
  const authorize: Authorizer = (request) =>
    !(
      denyCarry &&
      request.resource === MODULE_OBJECTS.employmentRecord.code &&
      request.action === 'object.create' &&
      request.fields?.includes('withEstablishment')
    );
  registerScopeProvider(authorize, {
    scope: async ({ objectCode }) => {
      const ids = objectCode === MODULE_OBJECTS.establishment.code ? orgIds : [sourceId, w.to.id];
      return organizationScope(ids);
    },
    authorize: async (request) => authorize(request),
    fields: async () => new Set(['id', 'employeeId', 'revision', 'status', 'fields', 'record']),
  });
  const api = tenantApi(w.db, { authorize, clock: () => new Date('2026-10-01T01:00:00Z') });
  const key = randomUUID();
  return () =>
    api.request('POST', `/api/tenant/employment/transfers/employees/${person.employee.id}`, {
      user: w.session.user.id,
      tenant: w.session.tenant.id,
      ifMatch: person.hire.employeeRevision,
      idempotencyKey: key,
      body: {
        initiator: 'hr',
        transferTypeCode: 'cross_department',
        mode: 'direct',
        effectiveDate: date,
        withEstablishment: true,
        fields: { departmentId: w.to.id, positionId: w.targetPosition },
      },
    });
}

it('AC-EST-F037 调出侧越过无编制的父级，在最近有编制的行政祖先扣减，调入本级增加', async () => {
  const w = await carriedWorld(database().db, 'f037-chain');
  const parent = await w.session.org('合成中间部门', {
    establishedOn: '2026-01-01',
    parents: { admin: { parentId: w.from.id } },
  });
  const org = await child(w, parent.id);
  const person = await employeeIn(w, org.id);
  const scoped = [org.id, parent.id, w.from.id, w.to.id];
  const save = restrictedSave(w, person, org.id, scoped);
  const saved = await save();
  expect(saved.status, await saved.clone().text()).toBe(201);
  expect((await w.capacities()).map((row) => [row.localCapacity, row.reservedLocal])).toEqual([
    [2, 0],
    [1, 0],
  ]);
  expect(await allocations(w)).toEqual([
    { capacityId: w.sourceCapacity, localDelta: -1, reversed: false },
    { capacityId: w.targetCapacity, localDelta: 1, reversed: false },
  ]);
  const before = await snapshot(w, person);
  scoped.splice(scoped.indexOf(w.from.id), 1);
  const replay = await save();
  expect(replay.status).toBe(404);
  expect(await replay.json()).toEqual({ error: { code: 'NOT_FOUND', message: '编制在该时点不存在' } });
  expect(await snapshot(w, person)).toEqual(before);
});

it('AC-EST-F037 本级已有对应周期编制时使用本级，范围外上级不参与', async () => {
  const w = await carriedWorld(database().db, 'f037-local');
  const org = await child(w, w.from.id);
  const person = await employeeIn(w, org.id);
  const position = await w.position(org.id);
  const local = await w.capacity(org.id, position, 2, 1);
  const saved = await restrictedSave(w, person, org.id, [org.id, w.to.id])();
  expect(saved.status, await saved.clone().text()).toBe(201);
  expect(await allocations(w)).toEqual([
    { capacityId: local, localDelta: -1, reversed: false },
    { capacityId: w.targetCapacity, localDelta: 1, reversed: false },
  ]);
  expect((await w.capacities())[0]?.localCapacity).toBe(3);
});

it.each(['missing', 'not-occupying'] as const)('AC-EST-F037 调出 %s 保存拒绝原文并整单回滚', async (scenario) => {
  const w = await carriedWorld(database().db, `f037-${scenario}`);
  const org = scenario === 'missing' ? await child(w, w.session.tenant.id) : w.from;
  const person = await employeeIn(w, org.id);
  if (scenario === 'not-occupying') {
    const patch = await tenantApi(w.db, { clock: () => new Date('2026-10-01T01:00:00Z') }).request(
      'PATCH',
      `/api/tenant/establishment/schemes/${w.scheme.id}`,
      {
        user: w.session.user.id,
        tenant: w.session.tenant.id,
        ifMatch: 1,
        body: { effectiveDate: '2026-10-01', occupancyRanges: [{ employmentType: 'external' }] },
      },
    );
    expect(patch.status, await patch.clone().text()).toBe(200);
  }
  const before = await snapshot(w, person);
  const denied = await w.save(person);
  expect(denied.status, await denied.clone().text()).toBe(409);
  expect(await denied.json()).toMatchObject({ error: { code: 'CONFLICT', message: unavailable(org.name) } });
  expect(await snapshot(w, person)).toEqual(before);
});

it.each(['source', 'ancestor', 'target', 'carry-field'] as const)(
  'AC-EST-F037 %s 无权时，上级查找不能扩大任一侧权限',
  async (denial) => {
    const w = await carriedWorld(database().db, `f037-auth-${denial}`);
    const org = await child(w, w.from.id);
    const person = await employeeIn(w, org.id);
    const before = await snapshot(w, person);
    const scoped = [
      ...(denial === 'source' ? [] : [org.id]),
      ...(denial === 'ancestor' ? [] : [w.from.id]),
      ...(denial === 'target' ? [] : [w.to.id]),
    ];
    const denied = await restrictedSave(w, person, org.id, scoped, denial === 'carry-field')();
    expect(denied.status, await denied.clone().text()).toBe(denial === 'carry-field' ? 403 : 404);
    if (denial === 'carry-field') {
      expect(await denied.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    } else {
      expect(await denied.json()).toEqual({ error: { code: 'NOT_FOUND', message: '编制在该时点不存在' } });
    }
    expect(await snapshot(w, person)).toEqual(before);
  },
);

it('AC-EST-F037 跨租户组织不能成为行政上级，异租户编制不会用于调出', async () => {
  const w = await carriedWorld(database().db, 'f037-tenant-a');
  const foreign = await carriedWorld(database().db, 'f037-tenant-b');
  const org = await child(w, w.session.tenant.id);
  const person = await employeeIn(w, org.id);
  const before = await snapshot(w, person);
  const foreignBefore = await foreign.capacities();
  const reparent = await tenantApi(w.db, { clock: () => new Date('2026-10-01T01:00:00Z') }).request(
    'PATCH',
    `/api/tenant/org/organizations/${org.id}`,
    {
      user: w.session.user.id,
      tenant: w.session.tenant.id,
      ifMatch: org.revision,
      body: {
        effectiveDate: '2026-10-01',
        addEmployment: false,
        parents: { admin: { parentId: foreign.from.id } },
      },
    },
  );
  expect(reparent.status, await reparent.clone().text()).toBe(400);
  expect(await reparent.json()).toMatchObject({
    error: {
      code: 'VALIDATION_FAILED',
      details: {
        fields: { 'parents.admin.parentId': '上级组织不存在或不在当前租户生效' },
      },
    },
  });
  const denied = await w.save(person);
  expect(denied.status, await denied.clone().text()).toBe(409);
  expect(await denied.json()).toMatchObject({ error: { code: 'CONFLICT', message: unavailable(org.name) } });
  expect(await snapshot(w, person)).toEqual(before);
  expect(await foreign.capacities()).toEqual(foreignBefore);
  expect(await allocations(foreign)).toEqual([]);
});

it.each([true, false])('AC-EST-F037 组织调整带编：执行时上级仍在申请人范围=%s', async (allowed) => {
  const w = await transferWorld(database().db, `f037-adjustment-${allowed}`);
  const parent = await w.org('合成编制上级', w.tenant.id);
  const origin = await w.org('合成调出组织', parent);
  const post = async (path: string, body: object) => {
    const result = await w.call('POST', `/api/tenant/establishment/${path}`, { ifMatch: 0, body });
    expect(result.status, await result.clone().text()).toBe(201);
    return (await result.json()) as { id: string };
  };
  const scheme = await post('schemes', {
    name: '合成带编方案',
    periodType: 'annual',
    maintenanceMode: 'local',
    startDate: '2026-01-01',
  });
  const source = await post('capacities', {
    orgId: parent,
    schemeId: scheme.id,
    periodStart: '2026-01-01',
    localCapacity: 2,
  });
  const target = await post('capacities', {
    orgId: w.b,
    schemeId: scheme.id,
    periodStart: '2026-01-01',
    localCapacity: 0,
  });
  const employee = await w.staff(origin);
  const view = await w.created(w.headBody({ adjustmentRange: [origin, w.b] }));
  const input = w.transferBody(employee, { orgId: w.b }, { withEstablishment: true });
  w.access.establishment = organizationScope([origin, w.b]);
  const denied = await w.addTransfer(view.id, input);
  expect(denied.status, await denied.clone().text()).toBe(404);
  expect(await denied.json()).toEqual({ error: { code: 'NOT_FOUND', message: '编制在该时点不存在' } });
  expect(await w.transferRows(view.id)).toEqual([]);
  w.access.establishment = organizationScope([origin, parent, w.b]);
  await w.transfer(view.id, input);
  await w.submitted(view.id);
  await w.acted(view.id, w.hrbp, 'approve');
  await w.acted(view.id, w.head, 'approve');
  const capacityIds = () =>
    w.inTenant(async (tx) =>
      rowsOf<{ capacityId: string; localDelta: number }>(
        await tx.execute(sql`
      SELECT capacity_id AS "capacityId", local_delta AS "localDelta"
      FROM transfer_establishment_allocations WHERE tenant_id=${w.tenant.id} ORDER BY local_delta`),
      ),
    );
  const scopeOf = async (tx: Parameters<typeof w.scopeOf>[0], query: Parameters<typeof w.scopeOf>[1]) =>
    query.objectCode === MODULE_OBJECTS.establishment.code
      ? organizationScope(allowed ? [origin, parent, w.b] : [origin, w.b])
      : w.scopeOf(tx, query);
  await w.run({ scopeOf });
  const [row] = await w.transferRows(view.id);
  if (allowed) {
    expect(row).toMatchObject({ execution_result: 1 });
    expect(await capacityIds()).toEqual([
      { capacityId: source.id, localDelta: -1 },
      { capacityId: target.id, localDelta: 1 },
    ]);
    expect((await w.currentRecord(employee))?.department_id).toBe(w.b);
  } else {
    expect(row).toMatchObject({
      execution_result: 2,
      execution_reason: 'APPLICANT_OUT_OF_SCOPE',
      created_business_id: null,
    });
    expect(await capacityIds()).toEqual([]);
    expect((await w.currentRecord(employee))?.department_id).toBe(origin);
  }
});

async function deferredWorld(label: string) {
  const w = await carriedWorld(database().db, label);
  const tenantId = w.session.tenant.id;
  const userId = w.session.user.id;
  const parent = await w.session.org('合成新周期编制上级', { establishedOn: '2026-01-01' });
  const api = tenantApi(w.db, { clock: () => new Date('2026-10-01T01:00:00Z') });
  const move = await api.request('PATCH', `/api/tenant/org/organizations/${w.from.id}`, {
    user: userId,
    tenant: tenantId,
    ifMatch: w.from.revision,
    body: { effectiveDate: '2026-10-01', addEmployment: false, parents: { admin: { parentId: parent.id } } },
  });
  expect(move.status, await move.clone().text()).toBe(200);
  const nextIds: string[] = [];
  for (const [orgId, fields] of [
    [parent.id, { reservedLocal: 2, subdivisions: [] }],
    [w.to.id, { subdivisions: [{ positionId: w.targetPosition, localCapacity: 0, inclusiveCapacity: null }] }],
  ] as const) {
    const result = await w.write('establishment/capacities', {
      orgId,
      schemeId: w.scheme.id,
      periodStart: '2027-01-01',
      ...fields,
    });
    expect(result.status, await result.clone().text()).toBe(201);
    nextIds.push(((await result.json()) as { id: string }).id);
  }
  const readAtExecution = (ids = nextIds) =>
    withTenant(w.db, tenantId, (tx) => Promise.all(ids.map((id) => readCapacity(tx, tenantId, id, '2027-01-02'))));
  return { w, parent, api, nextIds, readAtExecution };
}

it.each([true, false])('AC-EST-F037 迟到跨年调动：新周期上级在原经办人当前编制范围=%s', async (allowed) => {
  const { w, parent, api, nextIds, readAtExecution } = await deferredWorld(`f037-deferred-${allowed}`);
  const {
    tenant: { id: tenantId },
    user: { id: userId },
  } = w.session;
  const person = await w.hired();
  const saved = await w.save(person, { mode: 'application', submit: true, effectiveDate: '2026-12-31' });
  expect(saved.status, await saved.clone().text()).toBe(201);
  const business = (await saved.json()) as { id: string };
  await w.approve(business, '2026-10-02T01:00:00Z');
  const orgIds = allowed ? [w.from.id, w.to.id, parent.id] : [w.from.id, w.to.id];
  const scope = await api.request('PUT', `/api/tenant/permission/scopes/${userId}/TenantBase`, {
    user: userId,
    tenant: tenantId,
    ifMatch: 0,
    body: { kind: 'org_range', orgRanges: orgIds.map((orgId) => ({ orgId, includeDescendants: false })) },
  });
  expect(scope.status, await scope.clone().text()).toBe(200);
  const before = { ...(await snapshot(w, person)), next: await readAtExecution() };
  const run = await w.runScheduler('2027-01-02T01:00:00Z');
  expect(run).toMatchObject({
    activated: allowed ? [business.id] : [],
    failed: allowed ? [] : [business.id],
    errors: [],
  });
  if (allowed) {
    expect((await w.capacities()).map((row) => row.localCapacity)).toEqual([2, 1]);
    expect((await readAtExecution()).map((row) => row.localCapacity)).toEqual([1, 1]);
    expect((await allocations(w)).filter((row) => !row.reversed)).toEqual([
      { capacityId: nextIds[0], localDelta: -1, reversed: false },
      { capacityId: nextIds[1], localDelta: 1, reversed: false },
    ]);
  } else {
    expect(await w.business(business.id)).toMatchObject({
      activation: { status: 'failed', failureReason: 'RULE_REJECTED' },
    });
    const attempt = await withTenant(w.db, tenantId, async (tx) =>
      rowsOf(
        await tx.execute(sql`
        SELECT detail FROM employment_activation_attempts WHERE tenant_id=${tenantId} AND business_id=${business.id}
        ORDER BY attempt_no DESC LIMIT 1`),
      ),
    );
    expect(attempt).toEqual([{ detail: { code: 'NOT_FOUND', message: '编制在该时点不存在', rule: null } }]);
    expect({ ...(await snapshot(w, person)), next: await readAtExecution() }).toEqual(before);
  }
});

it('AC-EST-F037 P2-1 迟到跨年前仅撤去调入编制范围，拒绝且原分配与两期额度不变', async () => {
  const { w, parent, nextIds, readAtExecution } = await deferredWorld('f037-destination-revoked');
  const { tenant, user } = w.session;
  const now = new Date('2026-10-01T01:00:00Z');
  const ids = [w.from.id, parent.id, w.to.id];
  const scope = (tx: Tx, orgIds: string[], revision: number) =>
    assignUserAppScope(
      tx,
      { tenantId: tenant.id, userId: user.id, now, commandId: randomUUID() },
      user.id,
      'TenantBase',
      revision,
      {
        kind: 'org_range',
        orgRanges: orgIds.map((orgId) => ({ orgId, dimension: 'admin', includeDescendants: false })),
      },
    );
  await withTenant(w.db, tenant.id, async (tx) => {
    const write = { tenantId: tenant.id, actorUserId: null, now, commandId: randomUUID() };
    const standard = STANDARD_PROFILES.find(({ code }) => code === 'standard_hr_specialist')!;
    const profile = await installProfile(tx, write, standard);
    await grantStandardProfile(tx, write, { userId: user.id, profile });
    await scope(tx, ids, 0);
  });
  const api = tenantApi(w.db, { authorize: undefined, clock: () => now });
  const asHr = { user: user.id, tenant: tenant.id };
  const person = await w.hired();
  const saved = await api.request('POST', `/api/tenant/employment/transfers/employees/${person.employee.id}`, {
    ...asHr,
    ifMatch: person.hire.employeeRevision,
    body: {
      initiator: 'hr',
      transferTypeCode: 'cross_department',
      mode: 'application',
      submit: true,
      effectiveDate: '2026-12-31',
      withEstablishment: true,
      fields: { departmentId: w.to.id, positionId: w.targetPosition },
    },
  });
  expect(saved.status, await saved.clone().text()).toBe(201);
  const business = (await saved.json()) as { id: string };
  await w.approve(business, '2026-10-02T01:00:00Z');
  await withTenant(w.db, tenant.id, (tx) => scope(tx, [w.from.id, parent.id], 1));
  for (const [id, status] of [
    [w.sourceCapacity, 200],
    [nextIds[0], 200],
    [nextIds[1], 404],
  ] as const) {
    const response = await api.request('GET', `/api/tenant/establishment/capacities/${id}?asOf=2027-01-02`, asHr);
    expect(response.status, await response.clone().text()).toBe(status);
  }
  const footprint = async () => ({
    ...(await snapshot(w, person)),
    atExecution: await readAtExecution([w.sourceCapacity, w.targetCapacity, ...nextIds]),
  });
  const before = await footprint();
  expect(before.atExecution.map(({ localCapacity }) => localCapacity)).toEqual([2, 1, 2, 0]);
  expect(before.allocations).toEqual([
    { capacityId: w.sourceCapacity, localDelta: -1, reversed: false },
    { capacityId: w.targetCapacity, localDelta: 1, reversed: false },
  ]);

  const run = await w.runScheduler('2027-01-02T01:00:00Z');
  expect(run).toMatchObject({ activated: [], failed: [business.id], errors: [] });
  const [attempt] = await withTenant(w.db, tenant.id, async (tx) =>
    rowsOf(
      await tx.execute(sql`
      SELECT reason,detail FROM employment_activation_attempts
      WHERE tenant_id=${tenant.id} AND business_id=${business.id}
      ORDER BY attempt_no DESC LIMIT 1`),
    ),
  );
  expect(attempt).toEqual({
    reason: 'RULE_REJECTED',
    detail: { code: 'NOT_FOUND', message: '编制在该时点不存在', rule: null },
  });
  expect(await footprint()).toEqual(before);
});

it('AC-EST-F037 无组织名称查看权时，调出侧拒绝文案不带部门名', async () => {
  const w = await carriedWorld(database().db, 'f037-source-name');
  const rootId = w.session.tenant.id;
  const org = await child(w, rootId);
  const person = await employeeIn(w, org.id);
  const before = await snapshot(w, person);
  const denied = await restrictedSave(w, person, org.id, [org.id, rootId, w.to.id])();
  expect(denied.status, await denied.clone().text()).toBe(409);
  expect(await denied.json()).toMatchObject({ error: { code: 'CONFLICT', message: unavailable('') } });
  expect(await snapshot(w, person)).toEqual(before);
});
