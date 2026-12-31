import { randomUUID } from 'node:crypto';
import {
  createUser,
  desc,
  employeeImportMappings,
  employmentEmployees,
  employmentRecords,
  employmentTimeline,
  eq,
  grantMembership,
  personnelEducation,
  personnelEmployeeVersions,
  sql,
  withPlatform,
  type Db,
  type Tx,
} from '@italent/db';
import { expect } from 'vitest';
import { AppError } from '../../apps/api/src/errors.js';
import { ImportUnitError } from '../../apps/api/src/modules/employment/import-worker.js';
import { resolveOnboardRows, type ResolvedOnboardRow } from '../../apps/api/src/modules/employment/onboard-resolve.js';
import { writeOnboardRow } from '../../apps/api/src/modules/employment/onboard-write.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { objectCatalog } from '../../apps/api/src/modules/permission/catalog.js';
import { JOB_OBJECT_CODES } from '../../apps/api/src/modules/permission/module-route-access.js';
import { lockTenantInitGateShared } from '../../apps/api/src/tenant-init-gate.js';
import { codes, hired, precheckWorld, row, type Cells, type Person } from './AC-IMP-ONB-precheck-support.js';
import { seedLevelCreator } from './support/job-unit.js';
import { cmd, tenantApi } from './support/tenant-api.js';

/** 一行写入会碰到的全部表。零写入、零残留按逐行内容比对，已有行被改写也算残留。 */
const TABLES = [
  'employment_employees',
  'personnel_employee_versions',
  'personnel_education',
  'personnel_education_versions',
  'tenant_memberships',
  'permission_user_person_links',
  'employment_business_objects',
  'employment_payload_versions',
  'employment_state_events',
  'employment_records',
  'employment_timeline',
  'employment_cycles',
  'employment_outbox',
  'employee_import_mappings',
  'audit_events',
];
const digest = (table: string, where = sql`true`) => sql`
  SELECT count(*)::int AS n, md5(coalesce(string_agg(t::text, E'\n' ORDER BY t::text), '')) AS digest
  FROM ${sql.identifier(table)} t WHERE ${where}`;

/** 除 B～G 外全部可选列都填的一行。上级、职位等编码由 writeWorld 建好。 */
export const FULL: Cells = {
  H: 'POS',
  I: 'POST',
  J: 'LEVEL',
  K: '2020-01-01',
  L: '合成地点',
  M: '110000',
  N: '11010519491231002X',
  O: '13800000000',
  P: 'Personal.Mail@Example.com',
  Q: '男',
  R: '1949-12-31',
  S: '汉族',
  T: '群众',
  U: '合成户籍',
  V: '合成籍贯',
  W: '310000',
  X: '合成学校',
  Y: '合成专业',
  Z: '实习生',
  AA: '合成关系',
  AB: 'BOSS',
  AC: '合成备注',
};

export type Lack = 'function' | 'button' | 'scope';

export async function writeWorld(db: Db) {
  const x = await precheckWorld(db);
  await x.allExcept();
  await x.viewJobs();
  const { ctx, run } = x;
  const { tenantId, userId } = ctx;
  const orgId = await x.department('合成部门', 'ORG');
  const profileId = await run(async (tx) => {
    const found = rowsOf<{ id: string }>(
      await tx.execute(sql`SELECT id FROM permission_profiles WHERE code='onboard'`),
    );
    expect(found).toHaveLength(1);
    return found[0]!.id;
  });
  const job = x.job as (kind: string, code: string, body?: object) => Promise<string>;

  // viewJobs 只给职位、职务，职级另给查看权和整租户范围
  await run(async (tx) => {
    const code = JOB_OBJECT_CODES.levels;
    await tx.execute(sql`INSERT INTO permission_profile_objects
      (tenant_id,profile_id,object_code,can_create,can_update,can_delete)
      VALUES (${tenantId},${profileId},${code},false,false,false)`);
    for (const field of objectCatalog.get(code)!.fields)
      await tx.execute(sql`INSERT INTO permission_profile_fields
        (tenant_id,profile_id,object_code,field_code,can_view,can_edit)
        VALUES (${tenantId},${profileId},${code},${field.code},true,false)`);
    await tx.execute(sql`INSERT INTO permission_identity_scopes
      (tenant_id,profile_id,app_code,target_kind,target_code,see_all,revision)
      VALUES (${tenantId},${profileId},'TenantBase','entity',${code},true,1)`);
  });

  /** FULL 要用的上级、职务、职位、职级、用工关系。 */
  const references = async () => {
    const bossId = await x.employee('BOSS', orgId);
    const sequenceId = await job('sequences', 'SEQ');
    const typeId = await job('level-types', 'TYPE');
    // 职级要由有管理单元的人建；另用独立成员，不动提交人和管理员的数据范围
    const setup = tenantApi(db, { clock: ctx.clock });
    const as = { user: userId, tenant: tenantId };
    const user = await seedLevelCreator(db, (m, path, init) => setup.request(m, path, { ...as, ...init }), tenantId);
    const level = async (code: string, at: number, levelTypeId = typeId) => {
      const body = { name: '合成' + code, code, startDate: '2025-01-01', level: at, levelTypeId };
      const response = await setup.request('POST', '/api/tenant/job/levels', { ...as, user, ifMatch: 0, body });
      expect(response.status, await response.clone().text()).toBe(201);
      return ((await response.json()) as { id: string }).id;
    };
    const minLevelId = await level('LOW', 1);
    const levelId = await level('LEVEL', 2);
    const maxLevelId = await level('HIGH', 3);
    await level('ABOVE', 4);
    await level('OTHERTYPE', 2, await job('level-types', 'TYPE2'));
    const postId = await job('posts', 'POST', { sequenceId, levelTypeId: typeId, minLevelId, maxLevelId });
    const positionId = await job('positions', 'POS', { orgId, postId });
    const employmentType = randomUUID();
    await run((tx) =>
      tx.execute(sql`INSERT INTO employment_types(tenant_id,id,name,effective_date,enabled)
        VALUES (${tenantId},${employmentType},'合成关系','2025-01-01',true)`),
    );
    return { bossId, sequenceId, levelId, postId, positionId, employmentType };
  };

  /** 直接写批次行：映射表外键要求批次先存在，单独提交，不算进零写入的比对。 */
  const batch = () =>
    run(async (tx) => {
      const id = randomUUID();
      await tx.execute(sql`INSERT INTO exit_import_batches (tenant_id,id,kind,command_id,submitted_by,file_name,total)
        VALUES (${tenantId},${id},'onboard',${id},${userId},'test.xlsx',1)`);
      return id;
    });
  let last = 1;
  /** 走真实解析和引用解析。每次换一个行号，工号、邮箱、原系统编码随之不重复。 */
  const resolve = (cells: Cells = {}, rowNo = ++last) =>
    run(async (tx) => {
      const [found] = await resolveOnboardRows(tx, ctx, [row(rowNo, cells)]);
      expect(found!.errors).toEqual([]);
      return found!;
    });
  const write = (found: ResolvedOnboardRow, batchId: string) =>
    run(async (tx) => {
      // 框架在写单元事务的第一句取这把锁，建人端口会核对
      await lockTenantInitGateShared(tx, tenantId);
      return writeOnboardRow(tx, ctx, { id: batchId }, found);
    });
  const add = async (cells: Cells = {}) => write(await resolve(cells), await batch());

  const snapshot = async () => {
    const found: Record<string, unknown> = {};
    await run(async (tx) => {
      for (const table of TABLES)
        [found[table]] = rowsOf(await tx.execute(digest(table, sql`t.tenant_id = ${tenantId}`)));
    });
    await withPlatform(db, async (tx) => {
      for (const table of ['users', 'platform_audit_events']) [found[table]] = rowsOf(await tx.execute(digest(table)));
    });
    return found;
  };
  /** 执行一次必定失败的写入，核对所有表逐行没变，返回抛出的错误。 */
  const refused = async (action: () => Promise<unknown>): Promise<unknown> => {
    const before = await snapshot();
    const failure = await action().then(
      () => 'written',
      (error: unknown) => error,
    );
    expect(await snapshot()).toEqual(before);
    return failure;
  };
  const refusedRow = async (cells: Cells = {}) => {
    const [found, batchId] = [await resolve(cells), await batch()];
    return refused(() => write(found, batchId));
  };

  const person = (id: string) =>
    run(async (tx) => {
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      const [employee] = await tx.select().from(employmentEmployees).where(eq(employmentEmployees.id, id));
      const versions = personnelEmployeeVersions;
      const [profile] = await tx
        .select()
        .from(versions)
        .where(eq(versions.employeeId, id))
        .orderBy(desc(versions.revision))
        .limit(1);
      const education = await tx.select().from(personnelEducation).where(eq(personnelEducation.employeeId, id));
      const records = await tx.select().from(employmentRecords).where(eq(employmentRecords.employeeId, id));
      const timeline = await tx.select().from(employmentTimeline).where(eq(employmentTimeline.employeeId, id));
      const { employeeId } = employeeImportMappings;
      const mappings = await tx.select().from(employeeImportMappings).where(eq(employeeId, id));
      const accounts = rowsOf<{ userId: string; email: string; status: string; userType: string }>(
        await tx.execute(sql`SELECT m.user_id AS "userId", a.email, m.status, m.user_type AS "userType"
          FROM permission_user_person_links l
          JOIN tenant_memberships m ON m.tenant_id=l.tenant_id AND m.user_id=l.user_id
          CROSS JOIN LATERAL tenant_member_accounts(ARRAY[l.user_id]) a
          WHERE l.tenant_id=${tenantId} AND l.employee_id=${id}`),
      );
      return { employee, profile, education, records, timeline, mappings, accounts };
    });
  const audits = (batchId: string) =>
    run(async (tx) =>
      rowsOf<{ command: string; action: string; object: string }>(
        await tx.execute(sql`SELECT command_id AS command, action, object_id AS object FROM audit_events
          WHERE command_id LIKE ${`import:${batchId}:%`} ORDER BY command_id, action`),
      ),
    );
  /** 建登录账号的两条审计：平台一条、租户一条，按完整命令号等值查。 */
  const accountAudits = async (commandId: string) => {
    const read = (table: string, action: string) => sql`SELECT action, object_id AS object
      FROM ${sql.identifier(table)} WHERE command_id=${commandId} AND action=${action}`;
    return {
      platform: rowsOf(await withPlatform(db, (tx) => tx.execute(read('platform_audit_events', 'user.create')))),
      tenant: rowsOf(await run((tx) => tx.execute(read('audit_events', 'tenant_user.provision')))),
    };
  };

  const manualApi = tenantApi(db, { authorize: ctx.authorize, clock: ctx.clock });
  let manuals = 0;
  /** 同一个提交人走手工新建任职的真实接口：先建人，再新建入职。返回入职接口的状态、响应和人员 ID。 */
  const manualHire = async (fields: object) => {
    const code = `Manual${(manuals += 1)}`;
    const loginEmail = code.toLowerCase() + '@example.com';
    const send = (path: string, ifMatch: number, body: object) =>
      manualApi.request('POST', '/api/tenant/employment/employees' + path, {
        ...{ user: userId, tenant: tenantId, ifMatch, body },
      });
    const created = await send('', 0, { code, name: '合成' + code, loginEmail });
    expect(created.status, await created.clone().text()).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const body = { kind: 'hire', mode: 'direct', effectiveDate: hired, fields, loginEmail };
    const response = await send(`/${id}/businesses`, 1, body);
    return { id, status: response.status, body: (await response.json()) as { error?: unknown } };
  };

  type Grants = Record<string, unknown>[];
  type GrantTable = 'permission_profile_objects' | 'permission_profile_fields' | 'permission_profile_buttons';
  const insert = (tx: Tx, table: GrantTable, rows: Grants) =>
    tx.execute(sql`INSERT INTO ${sql.identifier(table)}
      SELECT * FROM jsonb_populate_recordset(NULL::${sql.identifier(table)}, ${JSON.stringify(rows)}::jsonb)`);
  /** 应用角色对权限明细只能删和插。取走符合条件的行，改完放回；执行后放回原样。 */
  async function regrant<T>(
    table: GrantTable,
    where: ReturnType<typeof sql>,
    change: (rows: Grants) => Grants,
    action: () => Promise<T>,
  ): Promise<T> {
    const swap = (next: (rows: Grants) => Grants) =>
      run(async (tx) => {
        const taken = rowsOf<Grants[number]>(
          await tx.execute(
            sql`DELETE FROM ${sql.identifier(table)} WHERE profile_id=${profileId} AND ${where} RETURNING *`,
          ),
        );
        await insert(tx, table, next(taken));
        return taken;
      });
    const original = await swap(change);
    expect(original.length, '应有可收回的授权').toBeGreaterThan(0);
    try {
      return await action();
    } finally {
      await swap(() => original);
    }
  }

  /** 改若干字段的查看权 / 写权，执行后还原。 */
  const withFields = <T>(
    fields: Partial<Record<Person, string[]>>,
    set: { can_view?: boolean; can_edit?: boolean },
    action: () => Promise<T>,
  ): Promise<T> => {
    const each = Object.entries(fields) as [Person, string[]][];
    const own = each.flatMap(([object, codesOf]) =>
      codesOf.map((field) => sql`(object_code=${codes[object]} AND field_code=${field})`),
    );
    const change = (rows: Grants) => {
      expect(rows).toHaveLength(own.length);
      expect(rows.every((r) => r.can_view === true && r.can_edit === true)).toBe(true);
      return rows.map((r) => ({ ...r, ...set }));
    };
    return regrant('permission_profile_fields', sql`(${sql.join(own, sql` OR `)})`, change, action);
  };
  /** 收回若干字段的写权，保留查看权。 */
  const without = <T>(fields: Partial<Record<Person, string[]>>, action: () => Promise<T>) =>
    withFields(fields, { can_edit: false }, action);

  /** 收回一个对象的功能权、按钮权或整租户范围，执行后还原；另外两样都保留。 */
  async function lacking<T>(object: Person, lack: Lack, action: () => Promise<T>): Promise<T> {
    const own = sql`object_code=${codes[object]}`;
    if (lack === 'button') return regrant('permission_profile_buttons', own, () => [], action);
    if (lack === 'scope') {
      await x.allExcept(object);
      return action().finally(() => x.allExcept());
    }
    // 删对象行会连带删掉字段和按钮，先取出来，随对象行一起放回
    const children = ['permission_profile_fields', 'permission_profile_buttons'] as const;
    const read = (tx: Tx, table: GrantTable) =>
      tx.execute(sql`SELECT * FROM ${sql.identifier(table)} WHERE profile_id=${profileId} AND ${own}`);
    const swap = (next: (rows: Grants) => Grants) =>
      run(async (tx) => {
        const kept = [
          rowsOf<Grants[number]>(await read(tx, children[0])),
          rowsOf<Grants[number]>(await read(tx, children[1])),
        ];
        expect(kept.every((rows) => rows.length > 0)).toBe(true);
        const taken = rowsOf<Grants[number]>(
          await tx.execute(
            sql`DELETE FROM permission_profile_objects WHERE profile_id=${profileId} AND ${own} RETURNING *`,
          ),
        );
        await insert(tx, 'permission_profile_objects', next(taken));
        for (const [i, table] of children.entries())
          if (!rowsOf(await read(tx, table)).length) await insert(tx, table, kept[i]!);
        return taken;
      });
    const original = await swap((rows) => rows.map((r) => ({ ...r, can_create: false, can_update: false })));
    try {
      return await action();
    } finally {
      await swap(() => original);
    }
  }

  /** 已有账号的成员，还没绑定人员：停用的内部成员，或外部成员。 */
  const member = async (email: string, kind: 'stopped' | 'external') => {
    const user = await createUser(db, { email, displayName: '合成成员' }, cmd());
    await grantMembership(db, { tenantId, userId: user.id, expectedRevision: 0 }, cmd());
    await run((tx) =>
      tx.execute(
        kind === 'stopped'
          ? sql`UPDATE tenant_memberships SET status='revoked', user_type='internal' WHERE user_id=${user.id}`
          : sql`UPDATE tenant_memberships SET user_type='external', business_identity='合成顾问'
              WHERE user_id=${user.id}`,
      ),
    );
    return user.id;
  };
  const membership = (id: string) =>
    run(async (tx) => {
      const found = await tx.execute(sql`SELECT status, user_type AS "userType" FROM tenant_memberships
        WHERE tenant_id=${tenantId} AND user_id=${id}`);
      return rowsOf<{ status: string; userType: string }>(found)[0];
    });

  return {
    ...{ ...x, orgId, profileId, job, references, batch, resolve, write, add, snapshot, refused, refusedRow },
    ...{ person, audits, accountAudits, manualHire, without, withFields, lacking, member, membership },
  };
}
export type WriteWorld = Awaited<ReturnType<typeof writeWorld>>;

/** 行错误：只比列号和原因码；不是 ImportUnitError 时原样返回，断言会直接显示差异。 */
export const rowErrors = (error: unknown) => (error instanceof ImportUnitError ? error.errors : error);

/** 对象级拒绝：403，且不能是行错误。正文一并返回，供逐字比对。 */
export const objectError = (error: unknown) => {
  if (!(error instanceof AppError) || error instanceof ImportUnitError) return error;
  const { status, code, message, details } = error;
  return { status, code, message, details };
};

/** 内部错误：普通 Error。业务错误和行错误返回 null，断言会直接变红。 */
export const internalError = (error: unknown) =>
  error instanceof Error && !(error instanceof AppError) ? error.message : null;

/** 错误对外能带出的全部文字。 */
export const wording = (error: unknown) => {
  const { message, details, errors, cause, stack } = error as ImportUnitError;
  return JSON.stringify([message, details, errors, String(cause), stack?.split('\n')[0]]);
};
