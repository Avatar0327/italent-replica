/**
 * R3-T02 C1-2b（AC-QL-employee-profile）：预置“员工”标准身份 employee_self_service（DEC-399 / DEC-402 / DEC-404，
 * 契约 docs/08_设计/R3-T02_C1-2b_员工身份_契约.md §2～§5、§7 必测 1～3、5、7～11；必测 4、6、6a 在 AC-TRF-39-standard-profile-parity）。
 * 作用对象：复刻系统。要点：开通即有标准身份；autoHeld（不发授权行、不可授予、不进可授权集合）；
 * DEC-205 默认值迁入 domain 单一来源（行为不变）；页面载体 Qualification.Pages 缺行默认显示；
 * 存量租户经 F-061 登记项补装，CODE_TAKEN 保留原计数另加明细（DEC-402⑤）；租户撤销的授权不被补回。
 */
import { randomUUID } from 'node:crypto';
import {
  auditEvents,
  createUser,
  grantMembership,
  permissionAdminGrantableProfiles,
  permissionAdmins,
  permissionGrants,
  permissionIdentityScopes,
  permissionProfiles,
  platformAuditEvents,
  eq,
  withTenant,
} from '@italent/db';
import {
  EMPLOYEE_DEFAULT_CREATE,
  EMPLOYEE_DEFAULT_EDIT_FIELDS,
  EMPLOYEE_READONLY_FIELDS,
  EMPLOYEE_SELF_SERVICE_BUTTONS,
  EMPLOYEE_SELF_SERVICE_CODE,
  grantCodesDigest,
  profileLedgerMarker,
  QUALIFICATION_OBJECTS,
  STANDARD_GRANT_CODES,
  STANDARD_GRANT_DIGEST,
  STANDARD_GRANT_VERSION,
  STANDARD_PROFILES,
  standardGrantItems,
} from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { employeeFieldPolicy } from '../../apps/api/src/modules/employee-self-service/policy.js';
import { installProfile } from '../../apps/api/src/modules/permission/standard-profiles.js';
import { approvalWorld, permissionAdmin } from './AC-APV-support.js';
import { BASE as PRM, createProfile, grant, makeGrantable, setObjectPermission } from './AC-PRM-support.js';
import {
  buttonCode,
  grantsInstalled,
  ledger,
  legacyWorld,
  provisionWorld,
  putObject,
  runBackfill,
  withObject,
  withoutButton,
  type World,
} from './support/f061.js';
import { seedOperator } from './support/platform-api.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const testDb = useTestDb();
const EMP = EMPLOYEE_SELF_SERVICE_CODE;
const EMP_DEF = STANDARD_PROFILES.find((p) => p.code === EMP)!;
const RECORD = 'TenantBase.EmploymentRecord';
const PAGES = 'Qualification.Pages';
const PAGE_BUTTON = { buttonCode: 'EmployeeDevelopmentChannel', level: 'app_page' } as const;
const pageButtonCode = buttonCode(EMP, PAGES, PAGE_BUTTON);

interface ProfileDetail {
  id: string;
  name: string;
  source: string;
  autoHeld: boolean;
  apps: string[];
  revision: number;
  objects: {
    objectCode: string;
    dataOperations: { create: boolean; update: boolean; delete: boolean };
    fields: { fieldCode: string; view: boolean; edit: boolean }[];
    buttons: { buttonCode: string; level: string }[];
  }[];
}
const detailOf = async (w: Pick<World, 'api' | 'asAdmin' | 'profileIds'>, code: string): Promise<ProfileDetail> => {
  const res = await w.api.request('GET', `${PRM}/profiles/${w.profileIds.get(code)}`, w.asAdmin);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as ProfileDetail;
};
const reasonOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; details?: { reason?: string } } }).error.details?.reason;

describe('AC-QL-employee-profile 必测 1：开通后员工身份存在且内容等于 DEC-205 默认值', () => {
  it('标准身份、应用、任职对象字段 / 数据操作 / 五个按钮、本人申请专属载体、页面载体按钮；无身份范围行；无任职资格业务对象（AC-QL-employee-profile）', async () => {
    const w = await provisionWorld(testDb().db, 'emp-open');
    const detail = await detailOf(w, EMP);
    expect(detail).toMatchObject({ name: '员工', source: 'standard', autoHeld: true });
    expect([...detail.apps].sort()).toEqual(['Qualification', 'TenantBase']);
    expect(detail.objects.map((o) => o.objectCode).sort()).toEqual([
      PAGES,
      RECORD,
      'TenantBase.SelfExit',
      'TenantBase.SelfPartTime',
    ]);

    const record = detail.objects.find((o) => o.objectCode === RECORD)!;
    const readable = [...EMPLOYEE_DEFAULT_EDIT_FIELDS, ...EMPLOYEE_READONLY_FIELDS, 'workYearCompanyBefore'];
    expect(
      record.fields
        .filter((f) => f.view)
        .map((f) => f.fieldCode)
        .sort(),
    ).toEqual([...readable].sort());
    expect(
      record.fields
        .filter((f) => f.edit)
        .map((f) => f.fieldCode)
        .sort(),
    ).toEqual([...EMPLOYEE_DEFAULT_EDIT_FIELDS].sort());
    expect(record.dataOperations).toEqual({ create: EMPLOYEE_DEFAULT_CREATE, update: false, delete: false });
    expect(record.buttons.map((b) => b.buttonCode).sort()).toEqual(
      EMPLOYEE_SELF_SERVICE_BUTTONS.map((b) => b.buttonCode).sort(),
    );
    expect(record.buttons.every((b) => b.level === 'detail')).toBe(true);

    const pages = detail.objects.find((o) => o.objectCode === PAGES)!;
    expect(pages).toMatchObject({
      fields: [],
      dataOperations: { create: false, update: false, delete: false },
      buttons: [PAGE_BUTTON],
    });
    // 页面载体不授予任职资格业务对象（DEC-399②）
    for (const object of [QUALIFICATION_OBJECTS.developmentChannel, QUALIFICATION_OBJECTS.standard])
      expect(detail.objects.map((o) => o.objectCode)).not.toContain(object.code);

    const scopes = await withTenant(w.db, w.tenantId, (tx) => tx.select().from(permissionIdentityScopes));
    expect(scopes.filter((s) => s.profileId === w.profileIds.get(EMP))).toEqual([]);
  });
});

describe('AC-QL-employee-profile 必测 2：autoHeld 不可授予、不进可授权集合（DEC-402③）', () => {
  const member = async (w: World, label: string) => {
    const user = await createUser(w.db, { email: `${label}-${randomUUID()}@example.com`, displayName: label }, cmd());
    await grantMembership(w.db, { tenantId: w.tenantId, userId: user.id, expectedRevision: 0 }, cmd());
    return user.id;
  };
  const snapshot = async (w: World) =>
    withTenant(w.db, w.tenantId, async (tx) => ({
      grants: (await tx.select().from(permissionGrants)).length,
      admins: await tx.select().from(permissionAdmins),
      links: (await tx.select().from(permissionAdminGrantableProfiles)).length,
      audits: (await tx.select().from(auditEvents)).filter((a) => a.action.startsWith('permission_')).length,
    }));

  it('POST /grants、PUT /admins/:id、POST /admins 都 403 PROFILE_AUTO_HELD，且没有任何副作用（AC-QL-employee-profile）', async () => {
    const w = await provisionWorld(testDb().db, 'emp-held');
    const profileId = w.profileIds.get(EMP)!;
    const target = await member(w, 'target');
    const before = await snapshot(w);

    const granted = await w.api.request('POST', `${PRM}/grants`, { ...w.asAdmin, body: { userId: target, profileId } });
    expect(granted.status).toBe(403);
    expect(await reasonOf(granted)).toBe('PROFILE_AUTO_HELD');

    const record = before.admins.find((a) => a.userId === w.asAdmin.user)!;
    const current = (await (await w.api.request('GET', `${PRM}/admins/${record.id}`, w.asAdmin)).json()) as {
      grantableAdminRoles: string[];
      grantableProfileIds: string[];
    };
    const updated = await w.api.request('PUT', `${PRM}/admins/${record.id}`, {
      ...w.asAdmin,
      ifMatch: record.revision,
      body: {
        grantableAdminRoles: current.grantableAdminRoles,
        grantableProfileIds: [...current.grantableProfileIds, profileId],
      },
    });
    expect(updated.status).toBe(403);
    expect(await reasonOf(updated)).toBe('PROFILE_AUTO_HELD');

    const created = await w.api.request('POST', `${PRM}/admins`, {
      ...w.asAdmin,
      body: { userId: target, role: 'tenant_admin', grantableAdminRoles: [], grantableProfileIds: [profileId] },
    });
    expect(created.status).toBe(403);
    expect(await reasonOf(created)).toBe('PROFILE_AUTO_HELD');

    const after = await snapshot(w);
    expect(after.grants).toBe(before.grants);
    expect(after.links).toBe(before.links);
    expect(after.audits).toBe(before.audits);
    expect(after.admins.map((a) => [a.id, a.revision])).toEqual(before.admins.map((a) => [a.id, a.revision]));
  });

  it('开通后首位管理员的可授权身份与授权选择器不含它；身份视图 autoHeld 只在它上为 true；GET /grants 没有它（AC-QL-employee-profile）', async () => {
    const w = await provisionWorld(testDb().db, 'emp-held-list');
    const profileId = w.profileIds.get(EMP)!;
    const grantable = await w.api.request('GET', `${PRM}/grantable-profiles`, w.asAdmin);
    const items = ((await grantable.json()) as { items: { id: string }[] }).items;
    expect(items.map((p) => p.id)).not.toContain(profileId);
    expect(items).toHaveLength(STANDARD_PROFILES.length - 1);

    const listed = (await (await w.api.request('GET', `${PRM}/profiles`, w.asAdmin)).json()) as {
      items: { id: string; code: string; autoHeld: boolean }[];
    };
    expect(listed.items.filter((p) => p.autoHeld).map((p) => p.code)).toEqual([EMP]);
    expect(listed.items.every((p) => typeof p.autoHeld === 'boolean')).toBe(true);

    const grants = (await (await w.api.request('GET', `${PRM}/grants`, w.asAdmin)).json()) as {
      items: { profileId: string }[];
    };
    expect(grants.items.map((g) => g.profileId)).not.toContain(profileId);
  });

  it('存量回补新装员工身份后，有效租户管理员的可授权集合不含它；只缺员工身份时不推进管理员 revision、不写管理员审计（AC-QL-employee-profile）', async () => {
    const w = await legacyWorld(testDb().db, 'emp-held-backfill', [], [EMP]);
    const adminBefore = await withTenant(w.db, w.tenantId, (tx) => tx.select().from(permissionAdmins));
    const report = await runBackfill(w);
    expect(report.items.find((i) => i.key === 'standard-profiles')!.installed).toEqual([EMP]);

    const adminAfter = await withTenant(w.db, w.tenantId, (tx) => tx.select().from(permissionAdmins));
    expect(adminAfter.map((a) => [a.id, a.revision])).toEqual(adminBefore.map((a) => [a.id, a.revision]));
    const links = await withTenant(w.db, w.tenantId, (tx) => tx.select().from(permissionAdminGrantableProfiles));
    const employee = await withTenant(w.db, w.tenantId, (tx) =>
      tx.select().from(permissionProfiles).where(eq(permissionProfiles.code, EMP)),
    );
    expect(links.map((l) => l.profileId)).not.toContain(employee[0]!.id);
    const audits = await withTenant(w.db, w.tenantId, (tx) => tx.select().from(auditEvents));
    expect(audits.filter((a) => a.action === 'permission_admin.update')).toEqual([]);
  });
});

describe('AC-QL-employee-profile 必测 3：E1 单一来源守卫（DEC-793 增补司龄校正默认查看权）', () => {
  // 改动前 employee-self-service/policy.ts 与 access.ts 的字面量
  const OLD_EDIT = ['effectiveDate', 'reasonCode', 'departmentId', 'directManagerId'];
  // DEC-793：校正值默认只读，但不加入不可配置的只读上限。
  const EXPECTED_READ = [...OLD_EDIT, 'postId', 'levelId', 'sequenceId', 'workYearCompanyBefore'];
  // DEC-790：新增两个按钮，共享字段旧值仍逐项不变。
  const DEFAULT_BUTTONS = ['Transfer.Self', 'Employment.Create', 'Employment.Submit', 'Exit.Self', 'PartTime.Self'];

  it('身份定义算出的 { view, edit, create, buttons } 等于明确的默认字段集合（AC-QL-employee-profile）', () => {
    const record = EMP_DEF.objects.find((o) => o.objectCode === RECORD)!;
    expect(
      record.fields
        .filter((f) => f.view)
        .map((f) => f.fieldCode)
        .sort(),
    ).toEqual([...EXPECTED_READ].sort());
    expect(
      record.fields
        .filter((f) => f.view && f.edit)
        .map((f) => f.fieldCode)
        .sort(),
    ).toEqual([...OLD_EDIT].sort());
    expect(record.dataOperations).toEqual({ create: true, update: false, delete: false });
    expect(record.buttons.map((b) => b.buttonCode).sort()).toEqual([...DEFAULT_BUTTONS].sort());
    expect([...EMPLOYEE_READONLY_FIELDS].sort()).toEqual(['levelId', 'postId', 'sequenceId']);
    expect(EMP_DEF).toMatchObject({ autoHeld: true, licenseType: null, name: '员工', hr: false });
  });

  it('没有身份行的租户：employeeFieldPolicy 兜底值等于明确的默认字段集合，并带五个按钮（AC-QL-employee-profile）', async () => {
    const w = await legacyWorld(testDb().db, 'emp-fallback', [], [EMP]);
    const policy = await withTenant(w.db, w.tenantId, (tx) => employeeFieldPolicy(tx, w.tenantId));
    expect([...policy.view].sort()).toEqual([...EXPECTED_READ].sort());
    expect([...policy.edit].sort()).toEqual([...OLD_EDIT].sort());
    expect(policy.create).toBe(true);
    expect([...policy.buttons].sort()).toEqual([...DEFAULT_BUTTONS].sort());
  });

  it('装有标准身份的租户：读标准行得到同一结果（AC-QL-employee-profile）', async () => {
    const w = await provisionWorld(testDb().db, 'emp-policy-row');
    const policy = await withTenant(w.db, w.tenantId, (tx) => employeeFieldPolicy(tx, w.tenantId));
    expect([...policy.view].sort()).toEqual([...EXPECTED_READ].sort());
    expect([...policy.edit].sort()).toEqual([...OLD_EDIT].sort());
    expect(policy.create).toBe(true);
    expect([...policy.buttons].sort()).toEqual([...DEFAULT_BUTTONS].sort());
  });
});

describe('AC-QL-employee-profile 必测 5：E3 存量租户补装前后同输出，台账随装入记账', () => {
  it('回补前（兜底）与回补后（标准行）的字段策略相同；installed 含员工身份；台账有全部编码与 @ledger（AC-QL-employee-profile）', async () => {
    const w = await legacyWorld(testDb().db, 'emp-e3', [], [EMP]);
    const x = await withTenant(w.db, w.tenantId, (tx) => employeeFieldPolicy(tx, w.tenantId));
    const report = await runBackfill(w);
    expect(report.items.find((i) => i.key === 'standard-profiles')!.installed).toContain(EMP);
    const y = await withTenant(w.db, w.tenantId, (tx) => employeeFieldPolicy(tx, w.tenantId));
    expect({ ...y, view: [...y.view].sort(), edit: [...y.edit].sort(), buttons: [...y.buttons].sort() }).toEqual({
      ...x,
      view: [...x.view].sort(),
      edit: [...x.edit].sort(),
      buttons: [...x.buttons].sort(),
    });
    const entries = await ledger(w);
    const expected = [...standardGrantItems([EMP_DEF]).map((item) => item.code), profileLedgerMarker(EMP)];
    for (const code of expected) expect(entries.has(code), code).toBe(true);
    expect(entries.get(pageButtonCode)).toBe('install');
  });
});

describe('AC-QL-employee-profile 必测 5（续）：补装前后 GET /profile 披露与预览相同', () => {
  it('同一员工在补装前（兜底）与补装后（标准行）看到的本人档案和调动预览逐字相同（AC-QL-employee-profile）', async () => {
    const world = await approvalWorld(testDb().db, 'emp-e3-disclosure');
    const api = tenantApi(testDb().db, { authorize: undefined, clock: world.clock });
    const department = await world.org('合成部门');
    const person = await world.person('补装员工', department, { place: '权限外地址' });
    const operator = await seedOperator(testDb().db, 'ops-e3-disclosure');
    const observe = async () => {
      const as = world.as(person.userId);
      const profile = await api.request('GET', '/api/tenant/self-service/profile', as);
      const preview = await api.request('POST', '/api/tenant/self-service/transfer/preview', {
        ...as,
        body: { effectiveDate: '2026-10-19', fields: { departmentId: department } },
      });
      return { profile: [profile.status, await profile.json()], preview: [preview.status, await preview.json()] };
    };
    const before = await observe();
    expect(before.profile[0]).toBe(200);
    expect(JSON.stringify(before.profile[1])).not.toContain('权限外地址');
    const report = await runBackfill({ api, operator, tenantId: world.tenant.id });
    expect(report.items.find((i) => i.key === 'standard-profiles')!.installed).toContain(EMP);
    expect(await observe()).toEqual(before);
  });
});

describe('AC-QL-employee-profile 必测 7：员工发展通道页面判定 employeePageGranted（契约 §3.2）', () => {
  type PageWorld = Awaited<ReturnType<typeof approvalWorld>>;
  const setup = async (label: string, installEmployee: boolean) => {
    const world = await approvalWorld(testDb().db, label);
    const admin = await permissionAdmin(world);
    if (installEmployee)
      await withTenant(world.db, world.tenant.id, (tx) =>
        installProfile(
          tx,
          { tenantId: world.tenant.id, actorUserId: null, now: new Date(), commandId: randomUUID() },
          EMP_DEF,
        ),
      );
    const department = await world.org('合成部门');
    return { world, admin, department };
  };
  const granted = async (world: PageWorld, userId: string) => {
    const { employeePageGranted } = await import('../../apps/api/src/modules/employee-self-service/page-permission.js');
    return withTenant(world.db, world.tenant.id, (tx) =>
      employeePageGranted(tx, { tenantId: world.tenant.id, userId }, 'EmployeeDevelopmentChannel'),
    );
  };
  const profileBody = async (admin: Awaited<ReturnType<typeof permissionAdmin>>, code: string) => {
    const list = (await (await admin.api.request('GET', `${PRM}/profiles`, admin.asAdmin)).json()) as {
      items: { id: string; code: string; revision: number }[];
    };
    return list.items.find((p) => p.code === code)!;
  };
  const savePages = async (
    admin: Awaited<ReturnType<typeof permissionAdmin>>,
    buttons: { buttonCode: string; level: string }[],
  ) =>
    setObjectPermission(
      admin,
      await profileBody(admin, EMP),
      { dataOperations: { create: false, update: false, delete: false }, fields: [], buttons },
      PAGES,
    );

  it('开通租户默认授予；保存按钮为空 → 不授予；勾回 → 授予（AC-QL-employee-profile）', async () => {
    const { world, admin, department } = await setup('emp-page-toggle', true);
    const person = await world.person('员工甲', department);
    expect(await granted(world, person.userId)).toBe(true);
    expect((await savePages(admin, [])).status).toBe(200);
    expect(await granted(world, person.userId)).toBe(false);
    expect((await savePages(admin, [PAGE_BUTTON])).status).toBe(200);
    expect(await granted(world, person.userId)).toBe(true);
  });

  it('无身份行的租户 → 授予；custom 同编码行（只有 TenantBase）→ 授予（DEC-402①）（AC-QL-employee-profile）', async () => {
    const none = await setup('emp-page-none', false);
    const a = await none.world.person('员工乙', none.department);
    expect(await granted(none.world, a.userId)).toBe(true);

    const custom = await setup('emp-page-custom', false);
    await createProfile(custom.admin, EMP);
    const b = await custom.world.person('员工丙', custom.department);
    expect(await granted(custom.world, b.userId)).toBe(true);
  });

  it('员工身份去掉后，用户另持有带该按钮的身份 → 授予（并集）；未绑定员工 → 403（AC-QL-employee-profile）', async () => {
    const { world, admin, department } = await setup('emp-page-union', true);
    const person = await world.person('员工丁', department);
    expect((await savePages(admin, [])).status).toBe(200);
    expect(await granted(world, person.userId)).toBe(false);

    const extra = await createProfile(admin, 'page_holder', { apps: ['Qualification'] });
    expect(
      (
        await setObjectPermission(
          admin,
          extra,
          { dataOperations: { create: false, update: false, delete: false }, fields: [], buttons: [PAGE_BUTTON] },
          PAGES,
        )
      ).status,
    ).toBe(200);
    await makeGrantable(admin, [extra.id]);
    expect((await grant(admin, person.userId, extra.id)).status).toBe(201);
    expect(await granted(world, person.userId)).toBe(true);

    const unbound = await world.member('未绑定员工');
    await expect(granted(world, unbound)).rejects.toMatchObject({ code: 'FORBIDDEN', message: '当前用户未绑定员工' });
  });

  it('跨租户：A 租户的页面身份不参与 B 租户的判定（AC-QL-employee-profile）', async () => {
    const a = await setup('emp-page-tenant-a', true);
    const b = await setup('emp-page-tenant-b', true);
    expect((await savePages(b.admin, [])).status).toBe(200);
    const person = await b.world.person('跨租户员工', b.department);
    // 用户在 A 租户持有带页面按钮的身份
    await grantMembership(
      a.world.db,
      { tenantId: a.world.tenant.id, userId: person.userId, expectedRevision: 0 },
      cmd(),
    );
    const extra = await createProfile(a.admin, 'page_holder_a', { apps: ['Qualification'] });
    await setObjectPermission(
      a.admin,
      extra,
      { dataOperations: { create: false, update: false, delete: false }, fields: [], buttons: [PAGE_BUTTON] },
      PAGES,
    );
    await makeGrantable(a.admin, [extra.id]);
    expect((await grant(a.admin, person.userId, extra.id)).status).toBe(201);
    expect(await granted(b.world, person.userId)).toBe(false);
  });

  it('页面载体不授予任职资格业务对象：只有员工身份的员工访问发展通道 / 任职资格标准接口 403，HR 端任职接口仍 403（AC-QL-employee-profile）', async () => {
    const { world, department } = await setup('emp-page-neg', true);
    const realApi = tenantApi(world.db, { authorize: undefined, clock: world.clock });
    const person = await world.person('普通员工', department);
    for (const path of [
      '/api/tenant/qualification/standards',
      `/api/tenant/qualification/standards/${randomUUID()}/channels`,
      '/api/tenant/employment/employees',
    ]) {
      // 真实授权器（approvalWorld 的默认请求器是放行的测试授权器）
      const res = await realApi.request('GET', path, world.as(person.userId));
      expect(res.status, path).toBe(403);
    }
  });
});

describe('AC-QL-employee-profile 必测 8：撤销保留（F-061 §10 两条，换成员工身份）', () => {
  it('开通 → 租户去掉页面按钮 → 首次与再次回补都不恢复（AC-QL-employee-profile）', async () => {
    const w = await provisionWorld(testDb().db, 'emp-revoke-open');
    expect((await putObject(w, w.profileIds.get(EMP)!, PAGES, (o) => ({ ...o, buttons: [] }))).status).toBe(200);
    for (let i = 0; i < 2; i++) {
      expect(grantsInstalled(await runBackfill(w))).toEqual([]);
      const pages = (await detailOf(w, EMP)).objects.find((o) => o.objectCode === PAGES)!;
      expect(pages.buttons).toEqual([]);
    }
  });

  it('开通 → 租户去掉任职字段 reasonCode 的编辑 → 回补不恢复（AC-QL-employee-profile）', async () => {
    const w = await provisionWorld(testDb().db, 'emp-revoke-field');
    const saved = await putObject(w, w.profileIds.get(EMP)!, RECORD, (o) => ({
      ...o,
      fields: o.fields.map((f) => (f.fieldCode === 'reasonCode' ? { ...f, edit: false } : f)),
    }));
    expect(saved.status).toBe(200);
    expect(grantsInstalled(await runBackfill(w))).toEqual([]);
    const record = (await detailOf(w, EMP)).objects.find((o) => o.objectCode === RECORD)!;
    expect(record.fields.find((f) => f.fieldCode === 'reasonCode')!.edit).toBe(false);
  });

  it('存量租户（无台账）：回补装入 → 租户去掉页面按钮 → 再次回补不恢复（AC-QL-employee-profile）', async () => {
    const w = await legacyWorld(testDb().db, 'emp-revoke-legacy', [], [EMP]);
    await runBackfill(w);
    const profiles = (await (await w.api.request('GET', `${PRM}/profiles`, w.asAdmin)).json()) as {
      items: { id: string; code: string }[];
    };
    const ids = new Map(profiles.items.map((p) => [p.code, p.id]));
    expect((await putObject(w, ids.get(EMP)!, PAGES, (o) => ({ ...o, buttons: [] }))).status).toBe(200);
    expect(grantsInstalled(await runBackfill(w))).toEqual([]);
    expect(
      (await detailOf({ ...w, profileIds: ids }, EMP)).objects.find((o) => o.objectCode === PAGES)!.buttons,
    ).toEqual([]);
  });

  it('保存登记的区分力：旧定义缺页面按钮（装入即记账）→ 租户勾上再撤销 → 回补不恢复（AC-QL-employee-profile）', async () => {
    // 只靠安装记账测不出“保存登记”是否生效：身份已有 @ledger，页面按钮“当前没有、台账也没有”，只有保存登记写入
    // tenant_saved 后撤销才不会被补回。临时让 standard-managed-grants.ts 对员工身份不登记，这条会失败。
    const w = await legacyWorld(testDb().db, 'emp-revoke-discriminate', [], [EMP]);
    const legacy = withObject(EMP, PAGES, withoutButton(PAGE_BUTTON))(EMP_DEF);
    const installed = await withTenant(w.db, w.tenantId, (tx) =>
      installProfile(tx, { tenantId: w.tenantId, actorUserId: null, now: new Date(), commandId: randomUUID() }, legacy),
    );
    const ids = new Map([[EMP, installed.id]]);
    const world = { ...w, profileIds: ids };
    expect((await ledger(w)).has(pageButtonCode)).toBe(false);

    expect((await putObject(world, installed.id, PAGES, (o) => ({ ...o, buttons: [PAGE_BUTTON] }))).status).toBe(200);
    expect((await ledger(w)).get(pageButtonCode)).toBe('tenant_saved');
    expect((await putObject(world, installed.id, PAGES, (o) => ({ ...o, buttons: [] }))).status).toBe(200);

    expect(grantsInstalled(await runBackfill(w))).not.toContain(pageButtonCode);
    expect((await detailOf(world, EMP)).objects.find((o) => o.objectCode === PAGES)!.buttons).toEqual([]);
  });
});

describe('AC-QL-employee-profile 必测 9、10：CODE_TAKEN 保留计数另加明细；重复回补无副作用（DEC-402⑤）', () => {
  it('租户已有 custom 同编码行：不装不改，existing 计数照旧，existingDetails 列 CODE_TAKEN，汇总审计带明细（AC-QL-employee-profile）', async () => {
    const w = await legacyWorld(testDb().db, 'emp-taken', [], [EMP, 'standard_manager']);
    let customId = '';
    for (const code of [EMP, 'standard_manager']) {
      const created = await w.api.request('POST', `${PRM}/profiles`, {
        ...w.asAdmin,
        body: { code, name: '租户手工建的同编码', apps: ['TenantBase'], licenseType: null },
      });
      expect(created.status, await created.clone().text()).toBe(201);
      if (code === EMP) {
        // 租户收紧过：只留生效日期、只勾一个按钮——回补不得覆盖这些配置（DEC-402⑤）
        const profile = (await created.json()) as { id: string; code: string; revision: number };
        const tightened = await setObjectPermission(
          w as never,
          profile,
          {
            dataOperations: { create: true, update: false, delete: false },
            fields: [{ fieldCode: 'effectiveDate', view: true, edit: true }],
            buttons: [{ buttonCode: 'Transfer.Self', level: 'detail' }],
          },
          RECORD,
        );
        expect(tightened.status, await tightened.clone().text()).toBe(200);
        customId = profile.id;
      }
    }
    const asWorld = { ...w, profileIds: new Map([[EMP, customId]]) };
    const configured = await detailOf(asWorld, EMP);
    const custom = await withTenant(w.db, w.tenantId, (tx) =>
      tx.select().from(permissionProfiles).where(eq(permissionProfiles.code, EMP)),
    );
    const key = randomUUID();
    const report = await runBackfill(w, undefined, key);
    const item = report.items.find((i) => i.key === 'standard-profiles') as unknown as {
      installed: string[];
      existing: number;
      existingDetails?: { code: string; reason: string }[];
    };
    expect(item.installed).not.toContain(EMP);
    expect(item.installed).not.toContain('standard_manager');
    expect(item.existing).toBe(STANDARD_PROFILES.length);
    expect(item.existingDetails).toEqual(
      expect.arrayContaining([
        { code: EMP, reason: 'CODE_TAKEN' },
        { code: 'standard_manager', reason: 'CODE_TAKEN' },
      ]),
    );
    expect(item.existingDetails).toHaveLength(2);

    const after = await withTenant(w.db, w.tenantId, (tx) =>
      tx.select().from(permissionProfiles).where(eq(permissionProfiles.code, EMP)),
    );
    expect(after[0]).toMatchObject({ source: 'custom', revision: custom[0]!.revision });
    // 对象、字段、按钮原样保留（不被标准定义覆盖）
    expect(await detailOf(asWorld, EMP)).toEqual(configured);
    expect(configured.objects.map((o) => o.objectCode)).toEqual([RECORD]);

    const platform = await testDb()
      .db.select()
      .from(platformAuditEvents)
      .where(eq(platformAuditEvents.subjectTenantId, w.tenantId));
    const summary = platform.find((p) => p.action === 'tenant.seeds.backfill' && p.commandId === key)!;
    const items = (summary.after as { items: { key: string; existingDetails?: unknown }[] }).items;
    expect(items.find((i) => i.key === 'standard-profiles')!.existingDetails).toEqual(item.existingDetails);

    // 重复回补：报告相同，不新增业务变更审计
    const audits = async () =>
      (await withTenant(w.db, w.tenantId, (tx) => tx.select().from(auditEvents))).filter((a) =>
        a.action.startsWith('permission_'),
      ).length;
    const before = await audits();
    const again = (await runBackfill(w)).items.find((i) => i.key === 'standard-profiles') as unknown as typeof item;
    expect(again.existingDetails).toEqual(item.existingDetails);
    expect(again.existing).toBe(item.existing);
    expect(await audits()).toBe(before);
  });

  it('员工身份已装的租户再回补两次：installed 为空，权限行、台账、业务变更审计不增加（AC-QL-employee-profile）', async () => {
    const w = await provisionWorld(testDb().db, 'emp-idempotent');
    const counts = async () => {
      const entries = await ledger(w);
      const audits = (await withTenant(w.db, w.tenantId, (tx) => tx.select().from(auditEvents))).filter((a) =>
        a.action.startsWith('permission_'),
      ).length;
      return { ledger: entries.size, audits, detail: JSON.stringify(await detailOf(w, EMP)) };
    };
    const before = await counts();
    for (let i = 0; i < 2; i++) {
      const report = await runBackfill(w);
      expect(report.items.find((x) => x.key === 'standard-profiles')!.installed).toEqual([]);
      expect(grantsInstalled(report)).toEqual([]);
    }
    expect(await counts()).toEqual(before);
    const platform = await testDb()
      .db.select()
      .from(platformAuditEvents)
      .where(eq(platformAuditEvents.subjectTenantId, w.tenantId));
    expect(platform.filter((p) => p.action === 'tenant.seeds.backfill')).toHaveLength(2);
  });
});

describe('AC-QL-employee-profile 必测 11：version / 指纹守卫（DEC-404、DEC-439④）', () => {
  it('AC-QL-employee-profile F-222：原三个 HR 身份替换为两个不同意按钮，其他身份不扩权且旧编码移除', () => {
    const profiles = ['standard_org_system_admin', 'standard_hr_admin', 'standard_hr_specialist'];
    const expected = profiles.flatMap((profile) =>
      ['PartDisAgree', 'AllDisAgree'].map(
        (button) => `${profile}/TenantBase.OfferBatchApproval/button:${button}@detail`,
      ),
    );
    expect(
      STANDARD_GRANT_CODES.filter((code) => code.includes('/TenantBase.OfferBatchApproval/button:')).sort(),
    ).toEqual(expected.sort());
  });

  it('DEC-674 重新提交交接独立授权：任职模块人事三身份默认有，员工与经理没有', () => {
    const suffix = '/TenantBase.EmploymentRecord/button:Employment.HandoverReSubmit@detail';
    expect(STANDARD_GRANT_CODES.filter((code) => code.endsWith(suffix)).sort()).toEqual(
      ['standard_hr_admin', 'standard_hr_specialist', 'standard_org_system_admin'].map((code) => `${code}${suffix}`),
    );
  });

  it('DEC-683 / DEC-684 原站详情首次发起交接独立授权：任职模块人事三身份默认有，员工与经理没有', () => {
    const suffix = '/TenantBase.EmploymentRecord/button:EmploymentRecrdDetailDimissionHandoverApproval@detail';
    expect(STANDARD_GRANT_CODES.filter((code) => code.endsWith(suffix)).sort()).toEqual(
      ['standard_hr_admin', 'standard_hr_specialist', 'standard_org_system_admin'].map((code) => `${code}${suffix}`),
    );
  });

  it('F-317 原站列表行和批量首次发起交接仅预置 HR 三身份', () => {
    for (const [button, level] of [
      ['EmploymentRecrdLineOpDimissionHandoverApproval', 'list_row'],
      ['BatchDimissionHandoverApproval', 'list'],
    ]) {
      const suffix = `/TenantBase.EmploymentRecord/button:${button}@${level}`;
      expect(STANDARD_GRANT_CODES.filter((code) => code.endsWith(suffix)).sort()).toEqual(
        ['standard_hr_admin', 'standard_hr_specialist', 'standard_org_system_admin'].map((code) => `${code}${suffix}`),
      );
    }
  });

  it('F-535 返聘计划新增两项试用期查看权，沿用既有试用期月数的身份集合', () => {
    const suffix = `/${RECORD}/field:probationMonths:view`;
    const viewers = STANDARD_GRANT_CODES.filter((code) => code.endsWith(suffix)).map((code) => code.split('/')[0]);
    expect(viewers).not.toContain(EMP);
    for (const field of ['probation', 'probationEndDate']) {
      const key = `/${RECORD}/field:${field}:`;
      expect(STANDARD_GRANT_CODES.filter((code) => code.includes(key)).sort()).toEqual(
        viewers.map((code) => `${code}${key}view`).sort(),
      );
    }
  });

  it('AC-EN-BE16-01 / A86 锁定五类入职业务按钮及对象操作的标准预置', () => {
    const hr = ['standard_hr_admin', 'standard_hr_specialist', 'standard_org_system_admin'];
    // R2-T01 §9.2 / U10：固定角色、对象、按钮编码与层级。受托按钮和通用详情沿用 16a-0 的出厂清单。
    const buttonsByObject = {
      [RECORD]: [
        'BE16.CollectionStart@list_row',
        'BE16.CollectionStart@detail',
        'BE16.CollectionRemind@list_row',
        'BE16.CollectionRemind@detail',
        'BE16.CollectionComment@detail',
        'BE16.CollectionStartBatch@list',
        'BE16.CollectionConfirmRehire@detail',
        'BE16.PreparationStart@list_row',
        'BE16.PreparationStart@detail',
        'BE16.PreparationRemind@list_row',
        'BE16.PreparationRemind@detail',
        'BE16.MaterialSubmit@detail',
        'BE16.MaterialReceive@detail',
        'BE16.MaterialRemind@list_row',
        'BE16.MaterialRemind@detail',
      ],
      'TenantBase.OnboardingCollection': ['detail@list_row'],
      'TenantBase.OnboardingQrCode': ['BE16.QrManage@list', 'BE16.QrShare@detail'],
      'TenantBase.OnboardingPreparation': ['BE16.PreparationComplete@detail', 'BE16.PreparationCompleteBatch@list'],
      'TenantBase.OnboardingMaterial': ['detail@list_row'],
      'TenantBase.OnboardingIntegration': [
        'BE16.IntegrationStart@list_row',
        'BE16.IntegrationStartBatch@list',
        'BE16.IntegrationTerminate@detail',
        'BE16.IntegrationRestart@detail',
        'BE16.IntegrationSyncTaskText@detail',
        'BE16.IntegrationRemind@detail',
        'BE16.IntegrationComplete@detail',
      ],
    };
    const operationsByObject = {
      'TenantBase.OnboardingCollection': ['view', 'create', 'update'],
      'TenantBase.OnboardingQrCode': ['view', 'create', 'update'],
      'TenantBase.OnboardingPreparation': ['view', 'update'],
      'TenantBase.OnboardingMaterial': ['view', 'update'],
      'TenantBase.OnboardingIntegration': ['view', 'create', 'update'],
    };
    const isDomainObject = (code: string) => Object.hasOwn(operationsByObject, code.split('/')[1]!);
    const buttons = STANDARD_GRANT_CODES.filter(
      (code) => code.includes('/button:BE16.') || (isDomainObject(code) && code.includes('/button:')),
    );
    const expectedButtons = hr.flatMap((profile) =>
      Object.entries(buttonsByObject).flatMap(([object, buttons]) =>
        buttons.map((button) => `${profile}/${object}/button:${button}`),
      ),
    );
    expect(buttons.sort()).toEqual(expectedButtons.sort());

    const operations = STANDARD_GRANT_CODES.filter((code) => isDomainObject(code) && code.includes('/op:'));
    const expectedOperations = hr.flatMap((profile) =>
      Object.entries(operationsByObject).flatMap(([object, operations]) =>
        operations.map((op) => `${profile}/${object}/op:${op}`),
      ),
    );
    expect(operations.sort()).toEqual(expectedOperations.sort());
    const mentorField = /\/TenantBase\.OnboardingIntegration\/field:mentor(EmployeeId|StartOn|EndOn):/;
    expect(STANDARD_GRANT_CODES.filter((code) => mentorField.test(code))).toEqual([]);
  });

  it('DEC-967 五类入职业务的任职状态字段仅给组织员工三类 HR 查看', () => {
    const hr = ['standard_hr_admin', 'standard_hr_specialist', 'standard_org_system_admin'];
    for (const field of ['collectionStatus', 'preparationStatus', 'materialStatus']) {
      expect(STANDARD_GRANT_CODES.filter((code) => code.includes(`/${RECORD}/field:${field}:`)).sort()).toEqual(
        hr.map((profile) => `${profile}/${RECORD}/field:${field}:view`),
      );
    }
  });

  it('DEC-415 入职域对象的看全部仅给组织员工两类预置管理员', () => {
    const objects = ['Collection', 'Integration', 'Material', 'Preparation', 'QrCode'];
    const expected = ['standard_hr_admin', 'standard_org_system_admin'].flatMap((profile) =>
      objects.map((object) => `${profile}/seeAll:TenantBase:entity:TenantBase.Onboarding${object}`),
    );
    expect(
      STANDARD_GRANT_CODES.filter((code) => code.includes('/seeAll:TenantBase:entity:TenantBase.Onboarding')).sort(),
    ).toEqual(expected.sort());
  });

  // DEC-439④：version 在合并时由 pnpm merge:main 统一定为 main + 1，不再在测试里钉“合并进来的 main 版本 / 指纹”快照
  // （那份快照在下一个改授权项编码的 PR 合并后必然失效，正是串行队列反复撞号的来源）。递增与历史由 AC-PLAT-F061-grants 守，
  // 本 PR 增删了哪些编码由 AC-PLAT-F061-grants 的动态基线（分叉点编码 + 声明清单，F-097）守。
  it('授权项编码含员工身份任职对象三个按钮与页面载体按钮；指纹与编码一致，保留组织调整 / F255A 和日工资标准版本下界（AC-QL-employee-profile）', () => {
    for (const button of EMPLOYEE_SELF_SERVICE_BUTTONS)
      expect(STANDARD_GRANT_CODES).toContain(buttonCode(EMP, RECORD, button));
    expect(STANDARD_GRANT_CODES).toContain(pageButtonCode);
    expect(STANDARD_GRANT_CODES).toContain(`${EMP}/${PAGES}/op:view`);
    expect(STANDARD_GRANT_CODES).toContain(`${EMP}/app:Qualification`);
    expect(grantCodesDigest(STANDARD_GRANT_CODES)).toBe(STANDARD_GRANT_DIGEST);
    expect(STANDARD_GRANT_VERSION).toBeGreaterThanOrEqual(36);
    // F-325：仅模块两类管理员获得工资字段，员工默认身份保持不变。
    expect(STANDARD_GRANT_CODES.filter((code) => code.includes('/field:dailyWageStandard:')).sort()).toEqual([
      'standard_hr_admin/TenantBase.EmployeeInformation/field:dailyWageStandard:edit',
      'standard_hr_admin/TenantBase.EmployeeInformation/field:dailyWageStandard:view',
      'standard_org_system_admin/TenantBase.EmployeeInformation/field:dailyWageStandard:edit',
      'standard_org_system_admin/TenantBase.EmployeeInformation/field:dailyWageStandard:view',
    ]);
    // F255A：机构 / 申请来源只读字段，合并时统一定号。
    expect(STANDARD_GRANT_VERSION).toBeGreaterThanOrEqual(33);
    // B7b 新增的项目人才标准引用字段、B6b 新增的模板复制按钮都在编码集合里
    expect(STANDARD_GRANT_CODES.some((code) => code.includes('/TalentReview.Project/field:criterionId:'))).toBe(true);
    expect(STANDARD_GRANT_CODES.some((code) => code.endsWith('/TalentReview.Template/button:copy@list'))).toBe(true);
  });
});
