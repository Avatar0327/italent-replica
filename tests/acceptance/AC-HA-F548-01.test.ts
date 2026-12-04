import { createPermissionAuthorizer } from '@italent/api';
import { grantMembership, withTenant } from '@italent/db';
import {
  buttonResource,
  EMPLOYEE_SELF_SERVICE_CODE,
  ORG_EMPLOYEE_APP,
  PERSONNEL_OBJECT,
  STANDARD_GRANT_CODES,
} from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { objectCatalog } from '../../apps/api/src/modules/permission/catalog.js';
import { resolveModuleScope } from '../../apps/api/src/modules/permission/module-access.js';
import { grantStandardProfile } from '../../apps/api/src/modules/permission/standard-profiles.js';
import { provisionWorld, revisionOf, type World } from './support/f061.js';
import { newUser } from './support/platform-api.js';
import { cmd, errorCode } from './support/tenant-api.js';

const database = useTestDb();
const objectCode = 'TenantBase.HrReportDesign';
const permissionPath = `/api/tenant/permission/me/objects/${objectCode}`;
const buttons = [
  { code: 'create', level: 'list', requires: 'create' },
  { code: 'update', level: 'detail', requires: 'update' },
  { code: 'delete', level: 'detail', requires: 'delete' },
  { code: 'share', level: 'detail', requires: 'update' },
];
const roles = [
  { role: 'standard_org_system_admin', seeAll: true },
  { role: 'standard_hr_admin', seeAll: true },
  { role: 'standard_hr_specialist', seeAll: false },
  { role: 'standard_hr_dashboard_specialist', seeAll: false },
  { role: 'standard_hr_dashboard_manager', seeAll: false },
  { role: EMPLOYEE_SELF_SERVICE_CODE, seeAll: false },
];

describe('AC-HA-F548-01 报表设计授权契约', () => {
  let world: World;
  const users = new Map<string, string>();

  beforeAll(async () => {
    world = await provisionWorld(database().db, 'f548');
    const { db, tenantId, profileIds } = world;
    for (const { role } of roles) {
      const user = await newUser(db, role);
      await grantMembership(db, { tenantId, userId: user.id, expectedRevision: 0 }, cmd());
      users.set(role, user.id);
      // 员工身份由授权器自动持有，实际开通不会签发该身份。
      if (role === EMPLOYEE_SELF_SERVICE_CODE) continue;
      const profileId = profileIds.get(role)!;
      await withTenant(db, tenantId, (tx) =>
        grantStandardProfile(
          tx,
          { tenantId, actorUserId: null, now: new Date(), ...cmd() },
          {
            userId: user.id,
            profile: { id: profileId, code: role, name: role, licenseType: 'core_hr' },
          },
        ),
      );
    }
  });

  it('权限目录登记四个带依赖的按钮，无业务字段和独立导出按钮', () => {
    const definition = objectCatalog.get(objectCode);
    expect(definition?.application).toBe(ORG_EMPLOYEE_APP);
    expect(definition?.buttons).toEqual(buttons);
    expect(definition?.fields.filter((field) => !field.system)).toEqual([]);
  });

  it('标准授权编码仅新增两个管理员的定义级看全部', () => {
    expect(STANDARD_GRANT_CODES.filter((code) => code.includes(objectCode)).sort()).toEqual([
      `standard_hr_admin/seeAll:TenantBase:entity:${objectCode}`,
      `standard_org_system_admin/seeAll:TenantBase:entity:${objectCode}`,
    ]);
  });

  it.each(roles)('$role 的实际对象、按钮和范围与矩阵一致', async ({ role, seeAll }) => {
    const { db, tenantId, api } = world;
    const userId = users.get(role)!;
    const ctx = { tenantId, userId, timezone: 'Asia/Shanghai' };
    const authorize = createPermissionAuthorizer(db);
    const deps = { db, authorize, clock: () => new Date() };

    expect.soft((await resolveModuleScope(deps, ctx, undefined, objectCode)).all, '报表定义对象看全部').toBe(seeAll);
    expect.soft((await resolveModuleScope(deps, ctx, undefined, PERSONNEL_OBJECT)).all, '员工档案范围').toBe(false);
    for (const operation of ['view', 'create', 'update', 'delete']) {
      expect
        .soft(await authorize({ ...ctx, action: `object.${operation}`, resource: objectCode, fields: [] }), operation)
        .toBe(false);
    }
    for (const { code, level } of buttons) {
      expect
        .soft(
          await authorize({
            ...ctx,
            action: 'object.button',
            resource: buttonResource(objectCode, code, level),
          }),
          `${code}@${level}`,
        )
        .toBe(false);
    }

    const as = { user: userId, tenant: tenantId };
    const denied = await api.request('GET', permissionPath, as);
    expect.soft(denied.status).toBe(403);
    expect.soft(await errorCode(denied)).toBe('FORBIDDEN');

    const snapshot = await api.request('GET', '/api/tenant/permission/me/snapshot', as);
    expect(snapshot.status).toBe(200);
    const payload = (await snapshot.json()) as { apps: { app: string; entryObjects: string[] }[] };
    expect(payload.apps.find(({ app }) => app === 'staff')?.entryObjects).not.toContain(objectCode);
  });

  it('租户管理员显式授予查看后，组织员工快照出现入口且无写权限', async () => {
    const { api, asAdmin, tenantId, profileIds } = world;
    const role = 'standard_hr_admin';
    const response = await api.request(
      'PUT',
      `/api/tenant/permission/profiles/${profileIds.get(role)}/objects/${objectCode}`,
      {
        ...asAdmin,
        ifMatch: await revisionOf(world, role),
        body: { dataOperations: { create: false, update: false, delete: false }, buttons: [], fields: [] },
      },
    );
    expect(response.status, await response.text()).toBe(200);
    const as = { user: users.get(role), tenant: tenantId };
    const permissions = await api.request('GET', permissionPath, as);
    expect(permissions.status).toBe(200);
    expect(await permissions.json()).toMatchObject({
      objectCode,
      dataOperations: { create: false, update: false, delete: false },
      buttons: [],
    });
    const snapshot = await api.request('GET', '/api/tenant/permission/me/snapshot', as);
    expect(snapshot.status).toBe(200);
    const payload = (await snapshot.json()) as { apps: { app: string; entryObjects: string[] }[] };
    expect(payload.apps.find(({ app }) => app === 'staff')?.entryObjects).toContain(objectCode);
  });
});
