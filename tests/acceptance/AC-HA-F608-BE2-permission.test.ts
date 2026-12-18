import { bootstrapTenantAdmin } from '@italent/api';
import { sql, type Db } from '@italent/db';
import { HR_MOVEMENT_OBJECT, PERSONNEL_OBJECT } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, expect, it } from 'vitest';
import type { Board, DetailPage } from './AC-HA-13a-support.js';
import { groupKey, MOVEMENT_BASE, MOVEMENT_TODAY, movementWorld } from './AC-HA-13b-support.js';
import { parseCsv } from './AC-HA-roster-support.js';
import {
  addMember,
  BASE as PERMISSION_BASE,
  createProfile,
  grant,
  makeGrantable,
  type PermissionWorld,
  setObjectPermission,
} from './AC-PRM-support.js';
import { cmd, seedTenantWithMember, tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const component = '6.30';
const detail = `${MOVEMENT_BASE}/components/${component}`;
const outlets = [MOVEMENT_BASE, detail, `${detail}/export`] as const;
const selectionDenied = '部分筛选条件不可用';
const viewDenied = '无权执行该操作';

type Id = { id: string };
type Query = Record<string, string>;
type Read = (path: string, query: Query) => Promise<Response>;
const department = (...values: string[]): Query => ({
  conditions: JSON.stringify([{ field: 'departmentId', op: 'eq', values }]),
});
const bothInputs = (id: string): Query[] => [{ departmentId: id }, department(id)];

let w: Awaited<ReturnType<typeof movementWorld>>;
let permission: PermissionWorld;
let profileId: string;
let foreign: Id;

beforeAll(async () => {
  const { db } = database();
  w = await movementWorld(db);
  const { tenant, user: admin } = w.x.session;
  const adminRecord = await bootstrapTenantAdmin(db, { tenantId: tenant.id, userId: admin.id }, cmd());
  // tenantApi 的缺省夹具放行，显式使用 createApp 的生产 createPermissionAuthorizer。
  const api = tenantApi(db, { authorize: undefined, clock: () => new Date(`${MOVEMENT_TODAY}T01:00:00Z`) });
  permission = { db, tenant, admin, adminRecord, api, asAdmin: w.who };
  const profile = await createProfile(permission, 'f608-b50-viewer');
  const view = { dataOperations: { create: false, update: false, delete: false }, fields: [], buttons: [] };
  await body(await setObjectPermission(permission, profile, view, HR_MOVEMENT_OBJECT));
  await makeGrantable(permission, [profile.id]);
  profileId = profile.id;

  const other = await seedTenantWithMember(db, 'f608-b50-foreign');
  const seeded = await tenantApi(db).request('POST', '/api/tenant/org/organizations', {
    tenant: other.tenant.id,
    user: other.user.id,
    ifMatch: 0,
    body: { name: '甲部', establishedOn: '2000-01-01', parents: { admin: { parentId: other.tenant.id } } },
  });
  foreign = await body<Id>(seeded, 201);
}, 120_000);

async function body<T>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return (await response.json()) as T;
}

async function viewer(label: string, ...orgs: Id[]) {
  const user = await addMember(permission, label);
  const grantView = () => grant(permission, user.id, profileId).then((r) => body<Id & { revision: number }>(r, 201));
  const first = await grantView();
  const scopePath = `${PERMISSION_BASE}/scopes/${user.id}/TenantBase`;
  let scopeRevision = 0;
  const scopeTo = async (...allowed: Id[]) => {
    const saved = await permission.api.request('PUT', scopePath, {
      ...permission.asAdmin,
      ifMatch: scopeRevision,
      body: { kind: 'org_range', orgRanges: allowed.map(({ id }) => ({ orgId: id, includeDescendants: true })) },
    });
    scopeRevision = (await body<{ revision: number }>(saved)).revision;
  };
  await scopeTo(...orgs);
  const read: Read = (path, query) => {
    const params = new URLSearchParams({ asOf: MOVEMENT_TODAY, ...query });
    return permission.api.request('GET', `${path}?${params}`, { user: user.id, tenant: w.tenantId });
  };
  const revokeView = async () =>
    body(
      await permission.api.request('POST', `${PERMISSION_BASE}/grants/${first.id}/revoke`, {
        ...permission.asAdmin,
        ifMatch: first.revision,
      }),
    );
  const exportsLogged = async () => {
    const [row] = await w.x.sqlRows<{ count: number }>(sql`SELECT count(*)::int AS count
      FROM audit_operation_logs WHERE tenant_id=${w.tenantId} AND actor_user_id=${user.id}::uuid
        AND object_type=${HR_MOVEMENT_OBJECT} AND object_id=${component} AND behavior='export' AND result='succeeded'`);
    return row!.count;
  };
  return { userId: user.id, scopeTo, read, revokeView, grantView, exportsLogged };
}

async function expectRows(read: Read, query: Query, org: Id, people: Id[]) {
  const overview = await body<Board>(await read(outlets[0], query));
  expect(overview.hasDataPermission).toBe(true);
  expect(overview.components.find(({ code }) => code === component)?.value).toBe(people.length);

  const page = await body<DetailPage>(await read(outlets[1], query));
  const expected = people.map(({ id }) => ({
    id,
    employeeId: id,
    organizationId: org.id,
    employeeName: null,
    organizationName: null,
  }));
  expect(page.total).toBe(expected.length);
  expect(page.items).toHaveLength(expected.length);
  expect(page.items).toEqual(expect.arrayContaining(expected));
  const file = await read(outlets[2], query);
  expect(file.status, await file.clone().text()).toBe(200);
  expect(file.headers.get('content-type')).toContain('text/csv');
  expect(file.headers.get('content-disposition')).toBe(
    `attachment; filename="hr-movement-${component}-${MOVEMENT_TODAY}.csv"`,
  );
  expect(parseCsv(await file.text())).toEqual([
    ['明细行 ID', '员工 ID', '组织 ID'],
    ...page.items.map(({ id, employeeId, organizationId }) => [id, employeeId, organizationId]),
  ]);
}

async function expectDenied(read: Read, query: Query, message: string) {
  for (const path of outlets) {
    const response = await read(path, query);
    expect(response.status, path).toBe(403);
    expect(response.headers.get('content-disposition')).toBeNull();
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({ error: { code: 'FORBIDDEN', message } });
  }
}

it('AC-HA-F608-N 实际撤销 B50 身份后旧、新输入重放均拒绝，重新授权后恢复', async () => {
  const { A, B, p } = w;
  const caller = await viewer('f608-b50-revoke', A);
  const { read, exportsLogged } = caller;
  const inside = [p.jan31, p.m30, p.retired, p.lastYear];
  await expectDenied(read, department(A.id, B.id), selectionDenied);
  await expectRows(read, {}, A, inside);
  for (const query of bothInputs(A.id)) await expectRows(read, query, A, inside);
  expect(await exportsLogged()).toBe(3);

  await caller.revokeView();
  for (const query of bothInputs(A.id)) await expectDenied(read, query, viewDenied);
  expect(await exportsLogged()).toBe(3);

  await caller.grantView();
  for (const query of bothInputs(A.id)) await expectRows(read, query, A, inside);
  expect(await exportsLogged()).toBe(5);
});

it('AC-HA-F608-02 / F608-N 真实组织范围缩小后，B50 三出口拒绝已失效的来源点', async () => {
  const { A, B, T, R, p } = w;
  const caller = await viewer('f608-b50-shrink', A, B);
  const { read, exportsLogged } = caller;
  const filters = department(A.id, B.id);
  const linked = {
    ...filters,
    linkage: JSON.stringify([{ source: '6.29', points: [{ group: groupKey('leave', T.vol, R.dev) }] }]),
  };
  await expectRows(read, linked, A, [p.m30]);
  expect(await exportsLogged()).toBe(1);

  await caller.scopeTo(B);
  await expectDenied(read, linked, selectionDenied);
  expect(await exportsLogged()).toBe(1);
  await expectDenied(read, filters, selectionDenied);
  await expectRows(read, department(B.id), B, [p.m31]);

  await caller.scopeTo(A, B);
  await expectRows(read, linked, A, [p.m30]);
  expect(await exportsLogged()).toBe(3);
});

it('AC-HA-F608-T 真实授权和受限范围下，异租户同名部门的旧、新输入在 A/D/E 同形拒绝', async () => {
  const { A, p } = w;
  const { read, exportsLogged } = await viewer('f608-b50-candidate', A);
  const inside = [p.jan31, p.m30, p.retired, p.lastYear];
  for (const query of bothInputs(A.id)) await expectRows(read, query, A, inside);
  expect(await exportsLogged()).toBe(2);

  for (const query of bothInputs(foreign.id)) await expectDenied(read, query, selectionDenied);
  for (const op of ['eq', 'ne']) {
    await expectDenied(
      read,
      { conditions: JSON.stringify([{ field: 'departmentId', op, values: [A.id, foreign.id] }]) },
      selectionDenied,
    );
  }
  for (const path of outlets) {
    for (const key of ['conditions', 'linkage']) {
      const response = await read(path, { departmentId: A.id, [key]: '[]' });
      expect(response.status, path).toBe(400);
      expect(response.headers.get('content-disposition')).toBeNull();
      expect(await response.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    }
  }
  expect(await exportsLogged()).toBe(2);
});

/** 只在只读快照开始前触发交错，业务查询和权限仍使用真实事务。 */
function beforeBoardSnapshot(db: Db, before: () => Promise<void>): Db {
  return new Proxy(db, {
    get(target, key) {
      if (key === 'transaction') {
        return async (...args: Parameters<Db['transaction']>) => {
          const config = args[1];
          if (config?.isolationLevel === 'repeatable read' && config.accessMode === 'read only') await before();
          return target.transaction(...args);
        };
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

it('AC-HA-F608-02 ne 候选失效与新授姓名权交错时，B50 明细不得拼接两份快照', async () => {
  const org = await w.org('合成快照统计部门');
  const excluded = await w.org('合成空候选部门');
  const name = '合成快照员工';
  const person = await w.hire(name, '2026-06-01', org);
  const { userId } = await viewer('f608-b50-snapshot', org, excluded);
  const profile = await createProfile(permission, 'f608-b50-name-viewer');
  await body(
    await setObjectPermission(
      permission,
      profile,
      {
        dataOperations: { create: false, update: false, delete: false },
        fields: [{ fieldCode: 'name', view: true, edit: false }],
        buttons: [],
      },
      PERSONNEL_OBJECT,
    ),
  );
  await makeGrantable(permission, [profile.id]);

  let snapshots = 0;
  let changeAt = 0;
  let changed = false;
  const db = beforeBoardSnapshot(w.db, async () => {
    snapshots += 1;
    if (snapshots !== changeAt) return;
    await body(
      await w.call('PATCH', `/api/tenant/org/organizations/${excluded.id}/correction`, {
        ifMatch: excluded.revision,
        body: { establishedOn: MOVEMENT_TODAY },
      }),
    );
    await body(await grant(permission, userId, profile.id), 201);
    changed = true;
  });
  const api = tenantApi(db, { authorize: undefined, clock: () => new Date(`${MOVEMENT_TODAY}T01:00:00Z`) });
  const params = new URLSearchParams({ asOf: '2026-09-30', group: '2026-09', pageSize: '1' });
  const path = `${MOVEMENT_BASE}/components/6.25?${params}`;
  const condition = JSON.stringify([{ field: 'departmentId', op: 'ne', values: [excluded.id] }]);
  const selected = `${path}&conditions=${encodeURIComponent(condition)}`;
  const read = (path: string) => api.request('GET', path, { user: userId, tenant: w.tenantId });
  const expectedRow = {
    id: person.id,
    employeeId: person.id,
    organizationId: org.id,
    employeeName: null,
    organizationName: null,
  };
  expect(await body<DetailPage>(await read(selected))).toMatchObject({
    total: 1,
    page: 1,
    pageSize: 1,
    items: [expectedRow],
  });

  // 单快照下，变更在候选复核之前完成。两个快照的旧实现会在取名之前才触发变更。
  changeAt = snapshots;
  snapshots = 0;
  const response = await read(selected);
  expect(changed, '更正候选与授予姓名权均已提交').toBe(true);
  expect(await body<DetailPage>(await read(path))).toMatchObject({
    total: 1,
    page: 1,
    pageSize: 1,
    items: [{ ...expectedRow, employeeName: name }],
  });
  expect({ status: response.status, payload: await response.json() }).toEqual({
    status: 403,
    payload: { error: { code: 'FORBIDDEN', message: selectionDenied } },
  });
});
