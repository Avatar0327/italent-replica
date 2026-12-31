import { randomUUID } from 'node:crypto';
import {
  and,
  auditEvents,
  eq,
  exitImportBatches,
  importRowResults,
  importSheetChunks,
  sql,
  withTenant,
  type Db,
  type Tx,
} from '@italent/db';
import { MODULE_OBJECTS, onboardFileColumns, PERSONNEL_OBJECT, SUBSETS } from '@italent/domain';
import { expect } from 'vitest';
import { AppError } from '../../apps/api/src/errors.js';
import { ImportAuthorities } from '../../apps/api/src/modules/employment/import-authority.js';
import { ImportKindRegistry } from '../../apps/api/src/modules/employment/import-kind.js';
import { onboardAuthority } from '../../apps/api/src/modules/employment/onboard-authority.js';
import { onboardConflict } from '../../apps/api/src/modules/employment/onboard-conflict.js';
import { precheckOnboardBatch } from '../../apps/api/src/modules/employment/onboard-precheck.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { createPermissionAuthorizer } from '../../apps/api/src/modules/permission/authorizer.js';
import { objectCatalog } from '../../apps/api/src/modules/permission/catalog.js';
import { JOB_OBJECT_CODES } from '../../apps/api/src/modules/permission/module-route-access.js';
import { EMP_TODAY, loginEmailOf } from './AC-EMP-support.js';
import { fakeKind } from './AC-IMP-FW-S27-support.js';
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

export const objects = ['employee', 'profile', 'education', 'hire'] as const;
export type Person = (typeof objects)[number];
export const codes = {
  employee: MODULE_OBJECTS.employee.code,
  profile: PERSONNEL_OBJECT,
  education: SUBSETS.education.objectCode,
  hire: MODULE_OBJECTS.employmentRecord.code,
};
const organization = MODULE_OBJECTS.organization.code;
const buttons = { employee: 'Employee.Create', profile: 'update', education: 'create', hire: 'Employment.Create' };
export const scopeError = {
  status: 403,
  code: 'FORBIDDEN',
  message: '请联系具备整租户人员范围的管理员代办',
  details: { reason: 'IMPORT_SCOPE_REQUIRED' },
};
export const FILE = '合成入职.xlsx';
export const hired = '2026-09-01';
export type Cells = Record<string, string>;
export const row = (rowNo: number, extra: Cells = {}) => ({
  rowNo,
  values: {
    B: 'src' + rowNo,
    C: 'C' + rowNo,
    D: '合成甲' + rowNo,
    E: `u${rowNo}@example.com`,
    F: 'ORG',
    G: hired,
    ...extra,
  } as Cells,
});
export const many = (n: number) => Array.from({ length: n }, (_, i) => row(i + 2));
export const issue = (column: string, reason: string) => ({ column, reason });

/** 记录驱动实际下发的 SQL，不记录参数。事务里新建的会话也须用同一 logger。 */
export async function trace(db: Db, action: () => Promise<unknown>) {
  const session = Reflect.get(db, 'session') as { logger: unknown; options: Record<string, unknown> };
  const previous = { logger: session.logger, options: session.options };
  const statements: string[] = [];
  const logger = { logQuery: (s: string) => statements.push(s.replaceAll('"', '').toLowerCase()) };
  session.logger = logger;
  session.options = { ...session.options, logger };
  try {
    await action();
  } finally {
    Object.assign(session, previous);
  }
  return statements;
}

export async function refusal(action: () => Promise<unknown>) {
  try {
    await action();
    return null;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    const { status, code, message, details } = error;
    return { status, code, message, details };
  }
}

/** 提交人是普通角色，走真实授权器；四个对象默认都没有整租户范围，由 allExcept 给。 */
export async function precheckWorld(db: Db) {
  const time = { now: new Date(EMP_TODAY + 'T01:00:00Z') };
  const clock = () => time.now;
  const seed = await seedPermissionWorld(db);
  const setup = tenantApi(db, { clock });
  const tenantId = seed.tenant.id;
  const reader = await addMember(seed, 'importer');
  const profile = await createProfile(seed, 'onboard');
  // 部门编码按提交人能看的组织解析，只给查看。
  const view = (code: string) =>
    objectCatalog.get(code)!.fields.map((f) => ({ fieldCode: f.code, view: true, edit: false }));
  const none = { create: false, update: false, delete: false };
  const readable = { dataOperations: none, fields: view(organization), buttons: [] };
  expect((await setObjectPermission(seed, profile, readable, organization)).status).toBe(200);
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

  const run = <T>(fn: (tx: Tx) => Promise<T>) => withTenant(db, tenantId, fn);
  const written: number[] = [];
  const kinds = new ImportKindRegistry();
  kinds.register(
    fakeKind('onboard', {
      object: () => 'employee',
      readObjects: objects,
      fileColumns: onboardFileColumns,
      canOverwrite: async (_tx, _viewer, rows) => rows,
      conflict: onboardConflict,
      async writeUnit({ tx, batchId }, unit) {
        const { rowNos } = unit as { rowNos: number[] };
        written.push(...rowNos);
        await tx.execute(sql`UPDATE import_row_results
          SET status=CASE WHEN decision='overwrite' THEN 'overwritten' ELSE 'succeeded' END
          WHERE tenant_id=${tenantId} AND batch_id=${batchId} AND row_no=${rowNos[0]}`);
      },
    }),
  );
  const authorize = createPermissionAuthorizer(db, objectCatalog, clock);
  const ctx = { tenantId, timezone: seed.tenant.timezone, userId: reader.id, clock, kinds, authorities, authorize };
  const api = tenantApi(db, { authorize, clock, imports: { kinds, authorities } });

  async function create(path: string, body: object, ifMatch = 0) {
    const options = { user: seed.admin.id, tenant: tenantId, ifMatch, body };
    const response = await setup.request('POST', '/api/tenant/' + path, options);
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as { id: string };
  }
  const department = async (name = '合成部门' + uniqueSuffix(), code?: string) => {
    const parents = { admin: { parentId: tenantId } };
    return (await create('org/organizations', { name, code, establishedOn: '2025-01-01', parents })).id;
  };
  const business = (id: string, revision: number, body: object) =>
    create(`employment/employees/${id}/businesses`, { mode: 'direct', ...body }, revision);
  const hire = (id: string, departmentId: string, loginEmail = loginEmailOf(id)) =>
    business(id, 1, { kind: 'hire', effectiveDate: hired, fields: { departmentId }, loginEmail });
  const employee = async (code: string, departmentId?: string, loginEmail?: string) => {
    const { id } = await create('employment/employees', { code, name: '库内' + code, loginEmail });
    if (departmentId) await hire(id, departmentId, loginEmail);
    return id;
  };
  const education = (id: string) =>
    create(`personnel/employees/${id}/subsets/education`, { school: '合成学校', major: '合成专业' });

  /** 给导入人职位、职务的查看权和整租户范围。默认不给，只有核对职位、职务引用的用例才用。 */
  const viewJobs = async () => {
    for (const code of [JOB_OBJECT_CODES.positions, JOB_OBJECT_CODES.posts]) {
      const response = await setObjectPermission(seed, profile, { ...readable, fields: view(code) }, code);
      expect(response.status, await response.clone().text()).toBe(200);
      await run((tx) =>
        tx.execute(sql`INSERT INTO permission_identity_scopes
          (tenant_id,profile_id,app_code,target_kind,target_code,see_all,revision)
          VALUES (${tenantId},${profile.id},'TenantBase','entity',${code},true,1)`),
      );
    }
  };
  type JobKind = 'positions' | 'posts' | 'sequences';
  const job = async (kind: JobKind, code: string, body: object = {}) =>
    (await create('job/' + kind, { name: '合成' + code, code, startDate: '2025-01-01', ...body })).id;
  /** 走现有维护入口改职位、职务，自入职日起生效。 */
  const changeJob = async (kind: JobKind, id: string, revision: number, body: object) => {
    const options = { user: seed.admin.id, tenant: tenantId, ifMatch: revision };
    const patch = { ...options, body: { effectiveDate: hired, ...body } };
    const response = await setup.request('PATCH', `/api/tenant/job/${kind}/${id}`, patch);
    expect(response.status, await response.clone().text()).toBe(200);
  };

  const map = (sources: Record<string, string>) =>
    run(async (tx) => {
      const batch = randomUUID();
      await tx.execute(sql`INSERT INTO exit_import_batches (tenant_id,id,kind,command_id,submitted_by,file_name,total)
        VALUES (${tenantId},${batch},'onboard',${batch},${reader.id},'test.xlsx',1)`);
      for (const [source, id] of Object.entries(sources))
        await tx.execute(sql`INSERT INTO employee_import_mappings(tenant_id,source_code,employee_id,batch_id)
          VALUES (${tenantId},${source},${id},${batch})`);
    });
  const allExcept = (missing?: Person) =>
    run(async (tx) => {
      const all = [...objects.map((o) => [codes[o], o !== missing] as const), [organization, true] as const];
      for (const [code, seeAll] of all)
        await tx.execute(sql`INSERT INTO permission_identity_scopes
          (tenant_id,profile_id,app_code,target_kind,target_code,see_all,revision)
          VALUES (${tenantId},${profile.id},'TenantBase','entity',${code},${seeAll},1)
          ON CONFLICT (tenant_id,profile_id,app_code,target_kind,target_code) DO UPDATE SET see_all=excluded.see_all`);
    });
  /** 收回字段查看权；不给字段名就收回整个对象。 */
  const revoke = (object: Person, field?: string) =>
    run(async (tx) => {
      const where = sql`profile_id=${profile.id} AND object_code=${codes[object]}`;
      const fields = field ? sql`${where} AND field_code=${field}` : where;
      const gone = await tx.execute(sql`DELETE FROM permission_profile_fields WHERE ${fields} RETURNING field_code`);
      expect(rowsOf(gone).length).toBeGreaterThan(0);
      if (!field) await tx.execute(sql`DELETE FROM permission_profile_objects WHERE ${where}`);
    });

  const precheck = (rows: unknown, commandId: string = randomUUID()) =>
    run((tx) => precheckOnboardBatch(tx, ctx, commandId, { fileName: FILE, rows }));
  const facts = (batchId: string) =>
    run(async (tx) => {
      const own = eq(exitImportBatches.tenantId, tenantId);
      const [batch] = await tx
        .select()
        .from(exitImportBatches)
        .where(and(own, eq(exitImportBatches.id, batchId)));
      const { tenantId: t1, batchId: b1 } = importSheetChunks;
      const chunks = await tx
        .select()
        .from(importSheetChunks)
        .where(and(eq(t1, tenantId), eq(b1, batchId)))
        .orderBy(importSheetChunks.chunkNo);
      const { tenantId: t2, batchId: b2, rowNo } = importRowResults;
      const rows = await tx
        .select()
        .from(importRowResults)
        .where(and(eq(t2, tenantId), eq(b2, batchId)))
        .orderBy(rowNo);
      const audits = await tx.select().from(auditEvents).where(eq(auditEvents.objectId, batchId));
      expect(batch, '批次应已写入').toBeDefined();
      return { batch: batch!, chunks, rows, audits };
    });
  /** 三张导入表和审计的行数。 */
  const counts = () =>
    run(async (tx) => {
      const [found] = rowsOf<Record<'batches' | 'chunks' | 'results' | 'audits', number>>(
        await tx.execute(sql`SELECT (SELECT count(*)::int FROM exit_import_batches) AS batches,
          (SELECT count(*)::int FROM import_sheet_chunks) AS chunks,
          (SELECT count(*)::int FROM import_row_results) AS results,
          (SELECT count(*)::int FROM audit_events) AS audits`),
      );
      return found!;
    });
  const send = (method: 'GET' | 'PUT' | 'POST', batchId: string, path: string, body?: object) =>
    api.request(method, `/api/tenant/imports/batches/${batchId}/${path}`, { user: reader.id, tenant: tenantId, body });
  const history = () =>
    api.request('GET', '/api/tenant/imports/batches?kind=onboard', { user: reader.id, tenant: tenantId });
  return {
    ...{ db, ctx, time, run, department, employee, hire, business, education, map, allExcept },
    ...{ revoke, precheck, facts, counts, send, written, history, viewJobs, job, changeJob },
  };
}
export type PrecheckWorld = Awaited<ReturnType<typeof precheckWorld>>;
