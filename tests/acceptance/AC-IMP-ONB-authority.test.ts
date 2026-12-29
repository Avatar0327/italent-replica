import { randomUUID } from 'node:crypto';
import { type Db, type Tx, sql, withTenant } from '@italent/db';
import { MODULE_OBJECTS, ONBOARD_COLUMNS, PERSONNEL_OBJECT, SUBSETS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, expect, it, vi } from 'vitest';
import { AppError } from '../../apps/api/src/errors.js';
import { createPermissionAuthorizer } from '../../apps/api/src/modules/permission/authorizer.js';
import { objectCatalog } from '../../apps/api/src/modules/permission/catalog.js';
import { ImportAuthorities, importAuthority } from '../../apps/api/src/modules/employment/import-authority.js';
import { ImportKindRegistry } from '../../apps/api/src/modules/employment/import-kind.js';
import {
  onboardAuthority,
  requireOnboardImportEntry,
} from '../../apps/api/src/modules/employment/onboard-authority.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { EMP_TODAY, loginEmailOf } from './AC-EMP-support.js';
import {
  addMember,
  createProfile,
  grant,
  makeGrantable,
  seedPermissionWorld,
  setObjectPermission,
} from './AC-PRM-support.js';
import { tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const clock = () => new Date(EMP_TODAY + 'T01:00:00Z');
const objects = ['employee', 'profile', 'education', 'hire'] as const;
type Person = (typeof objects)[number];
const codes = {
  employee: MODULE_OBJECTS.employee.code,
  profile: PERSONNEL_OBJECT,
  education: SUBSETS.education.objectCode,
  hire: MODULE_OBJECTS.employmentRecord.code,
};
const buttons = {
  employee: 'Employee.Create',
  profile: 'update',
  education: 'create',
  hire: 'Employment.Create',
};
const scopeError = {
  status: 403,
  name: 'AppError',
  code: 'FORBIDDEN',
  message: '请联系具备整租户人员范围的管理员代办',
  details: { reason: 'IMPORT_SCOPE_REQUIRED' },
};

async function world(db: Db) {
  const seed = await seedPermissionWorld(db);
  const setup = tenantApi(db, { clock });
  const api = tenantApi(db, { authorize: undefined, clock });
  const tenantId = seed.tenant.id;
  const reader = await addMember(seed, 'importer');
  const profile = await createProfile(seed, 'onboard');
  const authorities = new ImportAuthorities();
  for (const object of objects) {
    authorities.register(object, onboardAuthority(object));
    const definition = objectCatalog.get(codes[object])!;
    const response = await setObjectPermission(
      seed,
      profile,
      {
        dataOperations: { create: object !== 'profile', update: object === 'profile', delete: false },
        fields: definition.fields.map((f) => ({ fieldCode: f.code, view: true, edit: !f.system })),
        buttons: definition.buttons
          .filter((b) => b.code === buttons[object])
          .map((b) => ({ buttonCode: b.code, level: b.level })),
      },
      definition.code,
    );
    expect(response.status, await response.clone().text()).toBe(200);
  }
  await makeGrantable(seed, [profile.id]);
  expect((await grant(seed, reader.id, profile.id)).status).toBe(201);
  const ctx = {
    tenantId,
    timezone: seed.tenant.timezone,
    userId: reader.id,
    clock,
    kinds: new ImportKindRegistry(),
    authorities,
    authorize: createPermissionAuthorizer(db, objectCatalog, clock),
  };

  async function create(path: string, body: object, ifMatch = 0, user = seed.admin.id) {
    const response = await setup.request('POST', '/api/tenant/' + path, { user, tenant: tenantId, ifMatch, body });
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as { id: string };
  }
  const department = async () =>
    (
      await create('org/organizations', {
        name: '合成部门' + uniqueSuffix(),
        establishedOn: EMP_TODAY,
        parents: { admin: { parentId: tenantId } },
      })
    ).id;
  const employee = async (code = uniqueSuffix(), loginEmail?: string) =>
    (await create('employment/employees', { code, name: '合成人员', loginEmail })).id;
  const hire = async (id: string, departmentId: string, loginEmail = loginEmailOf(id)) =>
    (
      await create(
        `employment/employees/${id}/businesses`,
        {
          kind: 'hire',
          mode: 'direct',
          effectiveDate: EMP_TODAY,
          fields: { departmentId },
          loginEmail,
        },
        1,
      )
    ).id;
  const education = async (id: string, user?: string) =>
    (await create(`personnel/employees/${id}/subsets/education`, { school: '合成学校', major: '合成专业' }, 0, user))
      .id;
  async function targets(departmentId: string) {
    const id = await employee();
    return { employee: id, profile: id, hire: await hire(id, departmentId), education: await education(id) };
  }
  async function restrict(orgId: string) {
    const result = await api.request('PUT', `/api/tenant/permission/scopes/${reader.id}/TenantBase`, {
      ...seed.asAdmin,
      ifMatch: 0,
      body: { kind: 'org_range', orgRanges: [{ orgId, includeDescendants: false }] },
    });
    expect(result.status, await result.clone().text()).toBe(200);
  }
  const run = <T>(fn: (tx: Tx) => Promise<T>) => withTenant(db, tenantId, fn);
  const allExcept = async (missing?: Person) =>
    run(async (tx) => {
      for (const object of objects) {
        await tx.execute(sql`INSERT INTO permission_identity_scopes
        (tenant_id,profile_id,app_code,target_kind,target_code,see_all,revision)
        VALUES (${tenantId},${profile.id},'TenantBase','entity',${codes[object]},${object !== missing},1)
        ON CONFLICT (tenant_id,profile_id,app_code,target_kind,target_code) DO UPDATE SET see_all=excluded.see_all`);
      }
    });
  return { ctx, run, allExcept, profileId: profile.id, restrict, department, targets, employee, hire, education };
}

async function entry(x: Awaited<ReturnType<typeof world>>) {
  try {
    await x.run((tx) => requireOnboardImportEntry(tx, x.ctx));
    return null;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { ...error, name: error.name, message: error.message, status: error.status };
  }
}

let x: Awaited<ReturnType<typeof world>>;
beforeAll(async () => {
  x = await world(database().db);
});

it.each(objects)('AC-IMP-ONB V1/V2 S-29 只缺 %s 整租户范围时同形拒绝', async (missing) => {
  await x.allExcept(missing);
  await x.run(async (tx) => {
    for (const object of objects) {
      const auth = await importAuthority(tx, x.ctx, object, 'precheck');
      expect(auth.keyDomainAll, object).toBe(object !== missing);
    }
  });
  expect(await entry(x)).toStrictEqual(scopeError);
});

it('AC-IMP-ONB V1 四对象都看全部才放行，应用级授权也有效', async () => {
  const y = await world(database().db);
  expect(await entry(y)).toStrictEqual(scopeError);
  await y.run((tx) =>
    tx.execute(sql`INSERT INTO permission_identity_scopes
    (tenant_id,profile_id,app_code,target_kind,target_code,see_all,revision)
    VALUES (${y.ctx.tenantId},${y.profileId},'TenantBase','app','',true,1)`),
  );
  expect(await entry(y)).toBeNull();
  await x.allExcept();
  expect(await entry(x)).toBeNull();
});

it.each(objects)('AC-IMP-ONB V1 缺 %s 按钮、功能权时先报普通 FORBIDDEN', async (object) => {
  const y = await world(database().db);
  const where = sql`profile_id=${y.profileId} AND object_code=${codes[object]}`;
  await y.run((tx) => tx.execute(sql`DELETE FROM permission_profile_buttons WHERE ${where}`));
  const denied = { status: 403, code: 'FORBIDDEN', details: undefined };
  expect(await entry(y)).toMatchObject(denied);
  await y.run(async (tx) => {
    await tx.execute(sql`DELETE FROM permission_profile_objects WHERE ${where}`);
    await tx.execute(sql`INSERT INTO permission_profile_objects
      (tenant_id,profile_id,object_code,can_create,can_update,can_delete)
      VALUES (${y.ctx.tenantId},${y.profileId},${codes[object]},false,false,false)`);
    const level = object === 'profile' || object === 'hire' ? 'detail' : 'list';
    await tx.execute(sql`INSERT INTO permission_profile_buttons
      (tenant_id,profile_id,object_code,button_code,level)
      VALUES (${y.ctx.tenantId},${y.profileId},${codes[object]},${buttons[object]},${level})`);
  });
  expect(await entry(y)).toMatchObject(denied);
});

// 记录驱动实际下发的 SQL，不记录参数。事务创建的新会话也须用同一 logger。
async function traceEntry(db: Db, y: Awaited<ReturnType<typeof world>>) {
  const session = Reflect.get(db, 'session') as { logger: unknown; options: Record<string, unknown> };
  const previous = { logger: session.logger, options: session.options };
  const statements: string[] = [];
  const logger = { logQuery: (s: string) => statements.push(s.replaceAll('"', '').toLowerCase()) };
  const count = () =>
    y.run(async (tx) => rowsOf(await tx.execute(sql`SELECT count(*)::int AS n FROM exit_import_batches`)));
  const before = await count();
  session.logger = logger;
  session.options = { ...session.options, logger };
  try {
    expect(await entry(y)).toStrictEqual(scopeError);
  } finally {
    Object.assign(session, previous);
  }
  expect(await count()).toEqual(before);
  const text = statements.join('\n');
  expect(text).toContain('permission_profile_buttons');
  expect(text).toContain('permission_identity_scopes');
  expect(text).not.toMatch(/\b(?:insert|update|delete|merge|truncate)\b/);
  expect(text).not.toMatch(/\b(?:personnel_\w+|employment_(?!custom_field_objects\b)\w+|users)\b/);
  expect(text).not.toMatch(/\b(?:\w+_import_mappings|exit_import_\w+|import_\w+)\b/);
}

it('AC-IMP-ONB V3 S-16 绑定员工的提交人，无占用、范围外人员占用、另有教育和入职业务均同形，入口不碰业务表', async () => {
  const db = database().db;
  const y = await world(db);
  const { tenantId, userId } = y.ctx;
  const linked = randomUUID();
  await y.run(async (tx) => {
    await tx.execute(sql`INSERT INTO employment_employees (tenant_id,id,name) VALUES (${tenantId},${linked},'提交人')`);
    await tx.execute(sql`INSERT INTO permission_user_person_links (tenant_id,user_id,employee_id,revision)
      VALUES (${tenantId},${userId},${linked},1)`);
  });
  const check = () => traceEntry(db, y);
  await check();
  const email = uniqueSuffix() + '@example.com';
  const id = await y.employee('Outside', email);
  const batch = randomUUID();
  await y.run(async (tx) => {
    await tx.execute(sql`INSERT INTO exit_import_batches (tenant_id,id,command_id,submitted_by,file_name,kind,total)
      VALUES (${tenantId},${batch},${batch},${userId},'test.xlsx','onboard',1)`);
    await tx.execute(sql`INSERT INTO employee_import_mappings (tenant_id,source_code,employee_id,batch_id)
      VALUES (${tenantId},'Source-A',${id},${batch})`);
  });
  await check();
  await y.hire(id, await y.department(), email);
  await y.education(id);
  await check();
  for (const missing of objects) {
    await y.allExcept(missing);
    await check();
  }
  await y.allExcept();
  expect(await entry(y)).toBeNull();
});

it('AC-IMP-ONB V4 DEC-082 创建人能读自己的旧教育记录，新增不放宽到该员工', async () => {
  const y = await world(database().db);
  const education = await y.education(await y.employee(), y.ctx.userId);
  const policy = randomUUID();
  await y.run(async (tx) => {
    await tx.execute(sql`INSERT INTO permission_scope_policies
      (id,tenant_id,app_code,object_code,target_kind,target_code,creator_field)
      VALUES (${policy},${y.ctx.tenantId},'TenantBase',${codes.education},'entity',${codes.education},'createdBy')`);
    await tx.execute(sql`INSERT INTO permission_scope_policy_rules (tenant_id,policy_id,dimension)
      VALUES (${y.ctx.tenantId},${policy},'using_user')`);
    const auth = await importAuthority(tx, y.ctx, 'education', 'execute');
    expect(await auth.scopePredicate({ id: education, access: 'read' })).toBe(true);
    expect(auth.keyDomainAll).toBe(false);
    expect(await auth.scopePredicate({ id: education, access: 'write' })).toBe(false);
  });
});

it('AC-IMP-ONB V5/V7 S-27 四个范围独立，三处同源，看全部也不跨租户', async () => {
  const y = await world(database().db);
  const other = await world(database().db);
  const foreign = await other.targets(await other.department());
  const org = await y.department();
  const inside = await y.targets(org);
  const outside = await y.targets(await y.department());
  await y.restrict(org);
  for (const missing of [...objects, undefined]) {
    await y.allExcept(missing);
    await y.run(async (tx) => {
      for (const object of objects) {
        let keys: ReadonlySet<string> | undefined;
        for (const purpose of ['precheck', 'execute', 'view'] as const) {
          const auth = await importAuthority(tx, y.ctx, object, purpose);
          expect(auth.keyDomainAll, object).toBe(object !== missing);
          keys ??= auth.writeKeys;
          expect(auth.writeKeys).toEqual(keys);
          for (const access of ['read', 'write'] as const) {
            const allows = (target: typeof inside) => auth.scopePredicate({ id: target[object], access });
            expect(await allows(inside), object).toBe(true);
            expect(await allows(outside), object).toBe(object !== missing);
            expect(await allows(foreign), object).toBe(false);
          }
          expect(await auth.scopePredicate({ detailFields: [] })).toBe(false);
        }
      }
    });
  }
});

it('AC-IMP-ONB V6 全部模板列、补丁派生键和顶层键随当前字段权裁剪，撤一个不影响其余', async () => {
  const y = await world(database().db);
  const derived = {
    employee: [],
    profile: ['name', 'idType'],
    education: ['isHighestEducation', 'isMainMajor'],
    hire: ['kind', 'mode', 'effectiveDate'],
  };
  const revoked = { employee: 'code', profile: 'backupMail', education: 'school', hire: 'effectiveDate' };
  await y.allExcept();
  await y.run(async (tx) => {
    for (const object of objects) {
      const expected = new Set<string>(derived[object]);
      for (const col of ONBOARD_COLUMNS) if (col.object === codes[object]) expected.add(col.field);
      const get = async () => (await importAuthority(tx, y.ctx, object, 'execute')).writeKeys;
      expect(await get(), object).toEqual(expected);
      await tx.execute(sql`DELETE FROM permission_profile_fields WHERE profile_id=${y.profileId}
        AND object_code=${codes[object]} AND field_code=${revoked[object]}`);
      expect(expected.delete(revoked[object])).toBe(true);
      expect(await get(), object).toEqual(expected);
    }
    await requireOnboardImportEntry(tx, y.ctx);
  });
});

it.each(objects)('AC-IMP-ONB DEC-1584① 保留整租户范围，撤掉 %s 查看权后不可读', async (object) => {
  const y = await world(database().db);
  const id = (await y.targets(await y.department()))[object];
  await y.allExcept();
  const check = async (visible: boolean) => {
    expect(await y.ctx.authorize({ ...y.ctx, action: 'object.view', resource: codes[object] })).toBe(visible);
    await y.run(async (tx) => {
      const authority = await importAuthority(tx, y.ctx, object, 'view');
      expect(authority.keyDomainAll).toBe(true);
      expect(await authority.scopePredicate({ id, access: 'write' })).toBe(true);
      expect(await authority.scopePredicate({ id, access: 'read' })).toBe(visible);
    });
  };
  await check(true);
  // object.view 由对象清单中的记录授予，独立于身份的看全部配置。
  await y.run((tx) =>
    tx.execute(sql`DELETE FROM permission_profile_objects
      WHERE profile_id=${y.profileId} AND object_code=${codes[object]}`),
  );
  await check(false);
});

it('AC-IMP-ONB DEC-1584③ 同一提交人的入口结论与四个 keyDomainAll 一致', async () => {
  const y = await world(database().db);
  async function check(missing?: Person) {
    const domains = await y.run(async (tx) => {
      const result: boolean[] = [];
      for (const object of objects) result.push((await importAuthority(tx, y.ctx, object, 'precheck')).keyDomainAll);
      return result;
    });
    expect(domains).toEqual(objects.map((object) => object !== missing));
    expect(await entry(y)).toStrictEqual(domains.every(Boolean) ? null : scopeError);
  }
  for (const missing of [...objects, undefined]) {
    await y.allExcept(missing);
    await check(missing);
  }
  await y.run(async (tx) => {
    await tx.execute(sql`UPDATE permission_identity_scopes SET see_all=false WHERE profile_id=${y.profileId}`);
    await tx.execute(sql`INSERT INTO permission_identity_scopes
      (tenant_id,profile_id,app_code,target_kind,target_code,see_all,revision)
      VALUES (${y.ctx.tenantId},${y.profileId},'TenantBase','app','',true,1)`);
  });
  await check();
});

it('AC-IMP-ONB DEC-1584③ 员工看全部读完即撤权，入口不重读、不查询任职业务表', async () => {
  const y = await world(database().db);
  const id = await y.employee();
  await y.run((tx) =>
    tx.execute(sql`INSERT INTO permission_user_person_links (tenant_id,user_id,employee_id,revision)
      VALUES (${y.ctx.tenantId},${y.ctx.userId},${id},1)`),
  );
  await y.allExcept();
  await y.run(async (tx) => {
    const statements: string[] = [];
    const session = Reflect.get(tx, 'session') as { logger: unknown };
    const previous = session.logger;
    session.logger = { logQuery: (s: string) => statements.push(s.replaceAll('"', '').toLowerCase()) };
    const execute = tx.execute.bind(tx);
    const readsAll = (s: string) => /\bfrom\s+permission_identity_scopes\b/.test(s);
    let revoked = false;
    // 两个驱动都等首条授权查询真实返回，再在同一租户事务中确定性地插入撤权。
    const spy = vi.spyOn(tx, 'execute').mockImplementation((async (query) => {
      const result = await execute(query);
      if (!revoked && readsAll(statements.at(-1) ?? '')) {
        const changed = await execute(sql`UPDATE permission_identity_scopes SET see_all=false
          WHERE profile_id=${y.profileId} AND target_code=${codes.employee} AND see_all RETURNING target_code`);
        expect(rowsOf(changed)).toHaveLength(1);
        revoked = true;
      }
      return result;
    }) as typeof tx.execute);
    try {
      const outcome = await requireOnboardImportEntry(tx, y.ctx).catch((error: unknown) => error);
      expect(revoked).toBe(true);
      expect(statements.join('\n')).not.toMatch(/\bemployment_(timeline|records)\b/);
      expect(statements.filter(readsAll)).toHaveLength(4);
      expect(outcome).toBeUndefined();
    } finally {
      spy.mockRestore();
      session.logger = previous;
    }
  });
  expect(await entry(y)).toStrictEqual(scopeError);
});

it('AC-IMP-ONB V3 DEC-1584④ 仅动态负责人提供功能权和按钮，入口判范围不查任职业务表', async () => {
  const db = database().db;
  const y = await world(db);
  const personInChargeId = await y.employee();
  await y.hire(personInChargeId, await y.department());
  // 使用新员工入职自动绑定的账号，四个对象的普通授权仍只属于原提交人。
  const userId = await y.run(async (tx) => {
    await tx.execute(sql`UPDATE permission_profiles SET code='department_manager_self_service'
      WHERE id=${y.profileId}`);
    const links = await tx.execute(sql`SELECT user_id FROM permission_user_person_links
      WHERE employee_id=${personInChargeId}`);
    return rowsOf<{ user_id: string }>(links)[0]!.user_id;
  });
  const manager = { ...y, ctx: { ...y.ctx, userId } };
  expect(await entry(manager)).toMatchObject({ status: 403, code: 'FORBIDDEN', details: undefined });
  const response = await tenantApi(db, { clock }).request('POST', '/api/tenant/org/organizations', {
    user: userId,
    tenant: y.ctx.tenantId,
    ifMatch: 0,
    body: {
      name: '合成负责组织',
      establishedOn: EMP_TODAY,
      parents: { admin: { parentId: y.ctx.tenantId } },
      personInChargeId,
    },
  });
  expect(response.status, await response.clone().text()).toBe(201);
  await traceEntry(db, manager);
});
