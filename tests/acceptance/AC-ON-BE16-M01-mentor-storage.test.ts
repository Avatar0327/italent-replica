import { randomUUID } from 'node:crypto';
import { createApp, routeManifest } from '@italent/api';
import {
  employmentCycles,
  employmentEmployees,
  permissionGrants,
  permissionProfileButtons,
  permissionProfileFields,
  pgErrorCode,
  sql,
  type Db,
  type Tx,
  withTenant,
} from '@italent/db';
import { buttonResource, STANDARD_PROFILES, standardGrantItems } from '@italent/domain';
import { createTestDb, testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { planScopes } from '../../apps/api/src/modules/onboarding/integration-views-access.js';
import { createPermissionAuthorizer } from '../../apps/api/src/modules/permission/authorizer.js';
import { objectCatalog } from '../../apps/api/src/modules/permission/catalog.js';
import { editableModuleFields, scopeAllowsInTransaction } from '../../apps/api/src/modules/permission/module-access.js';
import { installProfileRows } from '../../apps/api/src/modules/permission/standard-profiles.js';
import { withHeldLock, settledOrBlocked } from './support/pg-interleave.js';
import { REQUIRED } from './support/route-policy/required/index.js';
import { seedTenantWithMember } from './support/tenant-api.js';

const testDb = useTestDb();
const realPostgres = testDbMode() === 'pg';
const objectCode = 'TenantBase.OnboardingIntegration';
const buttonCode = 'BE16.IntegrationMentorMaintain';
const level = 'list_row';
const fields = ['mentorEmployeeId', 'mentorStartOn', 'mentorEndOn'] as const;
const now = new Date('2026-12-10T12:00:00Z');
const start = '2026-12-10';
const boundary = '2026-12-15';

interface Relation {
  id: string;
  tenantId: string;
  employeeId: string;
  staffId: string;
  mentorEmployeeId: string;
  mentorStaffId: string;
  startOn: string;
  endOn: string | null;
  createdBy: string;
  updatedBy: string;
  revokedBy: string | null;
  revokedAt: Date | null;
  revision: number;
}

/** 直连存储契约，避免把 HTTP 校验或应用层预查误当成数据库拒绝。 */
const insert = (tx: Tx, row: Relation) =>
  tx.execute(sql`INSERT INTO onboarding_integration_mentor_relations
    (id, tenant_id, employee_id, staff_id, mentor_employee_id, mentor_staff_id,
     start_on, end_on, created_by, updated_by, revoked_by, revoked_at, revision)
    VALUES (${row.id}, ${row.tenantId}, ${row.employeeId}, ${row.staffId}, ${row.mentorEmployeeId},
      ${row.mentorStaffId}, ${row.startOn}, ${row.endOn}, ${row.createdBy}, ${row.updatedBy},
      ${row.revokedBy}, ${row.revokedAt?.toISOString() ?? null}, ${row.revision})`);

async function fixture(db: Db, label: string) {
  const { tenant, user } = await seedTenantWithMember(db, label);
  const run = <T>(fn: (tx: Tx) => Promise<T>) => withTenant(db, tenant.id, fn);
  return run(async (tx) => {
    const [subject, mentor, other] = await tx
      .insert(employmentEmployees)
      .values(['新员工', '导师甲', '导师乙'].map((name) => ({ tenantId: tenant.id, name })))
      .returning({ id: employmentEmployees.id });
    const [first, second, alpha, beta] = await tx
      .insert(employmentCycles)
      .values(
        [subject!, subject!, mentor!, other!].map(({ id }, i) => ({
          tenantId: tenant.id,
          employeeId: id,
          entryDate: i === 1 ? '2026-12-08' : '2026-12-01',
          entryType: i === 1 ? 'rehire' : 'hire',
          employType: 'internal',
        })),
      )
      .returning({ id: employmentCycles.id });
    const relation = (overrides: Partial<Relation> = {}): Relation => ({
      id: randomUUID(),
      tenantId: tenant.id,
      employeeId: subject!.id,
      staffId: first!.id,
      mentorEmployeeId: mentor!.id,
      mentorStaffId: alpha!.id,
      startOn: start,
      endOn: null,
      createdBy: user.id,
      updatedBy: user.id,
      revokedBy: null,
      revokedAt: null,
      revision: 1,
      ...overrides,
    });
    return {
      run,
      tenant,
      user,
      relation,
      nextCycle: second!.id,
      secondMentor: { mentorEmployeeId: other!.id, mentorStaffId: beta!.id },
      add: (row: Relation) => run((t) => insert(t, row)),
      ids: () =>
        run(async (t) =>
          rowsOf<{ id: string }>(
            await t.execute(sql`SELECT id FROM onboarding_integration_mentor_relations ORDER BY id`),
          ).map(({ id }) => id),
        ),
    };
  });
}

const outcome = (operation: Promise<unknown>) => operation.then(() => 'ok', pgErrorCode);

describe('AC-ON-BE16-M01 导师授权与路由契约', () => {
  it('登记独立维护动作及可单独授予的导师身份、起始日和失效日字段', () => {
    const definition = objectCatalog.get(objectCode)!;
    expect(definition.buttons, '融入对象须登记独立导师维护动作，拥有 update 才能使用').toContainEqual({
      code: buttonCode,
      level,
      requires: 'update',
    });
    for (const code of fields) expect(definition.fields).toContainEqual({ code, system: false });
  });

  it('任何标准身份都不预置导师授权；即使租户显式授权，人事专员的空范围仍不准入', async () => {
    const mentorGrants = standardGrantItems().filter(
      (item) =>
        'objectCode' in item &&
        item.objectCode === objectCode &&
        ((item.kind === 'button' && item.buttonCode === buttonCode) ||
          (item.kind === 'field' && fields.some((code) => code === item.fieldCode))),
    );
    expect(mentorGrants).toEqual([]);
    const db = testDb().db;
    const w = await fixture(db, 'be16m01_scope');
    const specialist = STANDARD_PROFILES.find(({ code }) => code === 'standard_hr_specialist')!;
    const context = { tenantId: w.tenant.id, userId: w.user.id, timezone: w.tenant.timezone };
    const { id: profileId } = await w.run(async (tx) => {
      const installed = await installProfileRows(
        tx,
        { tenantId: context.tenantId, actorUserId: context.userId, commandId: randomUUID(), now },
        specialist,
      );
      await tx.insert(permissionGrants).values({
        tenantId: context.tenantId,
        userId: context.userId,
        profileId: installed.id,
      });
      return installed;
    });
    const clock = () => now;
    const authorize = createPermissionAuthorizer(db, objectCatalog, clock);
    const action = { ...context, action: 'object.button', resource: buttonResource(objectCode, buttonCode, level) };
    expect(await authorize({ ...context, action: 'object.view', resource: objectCode })).toBe(true);
    expect(await authorize(action)).toBe(false);
    expect(await w.run((tx) => editableModuleFields(authorize, tx, { ...context, now }, objectCode))).not.toContain(
      fields[0],
    );
    await w.run(async (tx) => {
      await tx
        .insert(permissionProfileButtons)
        .values({ tenantId: context.tenantId, profileId, objectCode, buttonCode, level });
      await tx.insert(permissionProfileFields).values(
        fields.map((fieldCode) => ({
          tenantId: context.tenantId,
          profileId,
          objectCode,
          fieldCode,
          canView: true,
          canEdit: true,
        })),
      );
    });
    expect(await authorize(action)).toBe(true);
    expect(await authorize({ ...context, action: 'object.update', resource: objectCode, fields })).toBe(true);
    await w.run(async (tx) => {
      const scopes = await planScopes(tx, { authorize, clock }, context);
      for (const scope of [scopes.employment, scopes.integration]) {
        expect(scope).toMatchObject({ all: false, hasDataPermission: false });
        expect(await scopeAllowsInTransaction(tx, scope, { personId: w.relation().employeeId })).toBe(false);
      }
    });
  });

  it('应用路由清单与 F-039 登记均无导师关系入口', () => {
    const app = createApp({ db: testDb().db });
    expect(app.routes.filter(({ path }) => /\/mentor(?:-|\/|$)/i.test(path))).toEqual([]);
    expect(routeManifest(app).declared.filter(({ path }) => /\/mentor(?:-|\/|$)/i.test(path))).toEqual([]);
    expect(Object.keys(REQUIRED).filter((key) => /\/mentor(?:-|\/|$)/i.test(key))).toEqual([]);
  });
});

describe('AC-ON-BE16-M01 融入导师关系存储', () => {
  it('升级后保留旧周期，允许邻接和跨周期重叠；作废行保留且不挡新关系', async () => {
    const handle = await createTestDb({ migrateBefore: '_be16_mentor_relations' });
    try {
      const w = await fixture(handle.db, 'be16m01_upgrade');
      await handle.migrate();
      expect(await w.ids()).toEqual([]);
      const first = w.relation({ endOn: boundary });
      const second = w.relation({ ...w.secondMentor, startOn: boundary });
      const nextCycle = w.relation({ staffId: w.nextCycle });
      await w.add(first);
      await w.add(second);
      await w.add(nextCycle);
      expect(await outcome(w.add(w.relation({ startOn: boundary })))).toBe('23P01');
      await w.run((tx) =>
        tx.execute(sql`UPDATE onboarding_integration_mentor_relations
        SET revoked_at = ${now.toISOString()}, revoked_by = ${w.user.id}, revision = 2
        WHERE tenant_id = ${w.tenant.id} AND id = ${second.id}`),
      );
      const replacement = w.relation({ startOn: boundary });
      await w.add(replacement);
      expect(await w.ids()).toEqual([first.id, second.id, nextCycle.id, replacement.id].sort());
    } finally {
      await handle.close();
    }
  });

  it('普通角色拒绝错配员工/周期、跨租户引用、自我带教以及无效日期和作废记录', async () => {
    const db = testDb().db;
    const a = await fixture(db, 'be16m01_refs_a');
    const b = await fixture(db, 'be16m01_refs_b');
    const local = a.relation();
    const foreign = b.relation();
    for (const invalid of [
      { employeeId: a.secondMentor.mentorEmployeeId },
      { staffId: randomUUID() },
      { staffId: foreign.staffId, employeeId: foreign.employeeId },
      { mentorEmployeeId: a.secondMentor.mentorEmployeeId },
      { mentorStaffId: randomUUID() },
      { mentorEmployeeId: foreign.mentorEmployeeId, mentorStaffId: foreign.mentorStaffId },
      { createdBy: b.user.id },
      { updatedBy: b.user.id },
      { revokedBy: b.user.id, revokedAt: now },
    ])
      expect(await outcome(a.add(a.relation(invalid))), JSON.stringify(invalid)).toBe('23503');

    for (const invalid of [
      { mentorEmployeeId: local.employeeId, mentorStaffId: a.nextCycle },
      { startOn: '-infinity' },
      { endOn: 'infinity' },
      { endOn: start },
      { endOn: '2026-12-09' },
      { revision: 0 },
      { revokedBy: a.user.id },
      { revokedAt: now },
    ])
      expect(await outcome(a.add(a.relation(invalid))), JSON.stringify(invalid)).toBe('23514');
    expect(await a.ids()).toEqual([]);
    expect(await b.ids()).toEqual([]);
  });

  it('RLS 过滤跨租户读和更新，阻止写入他租户及把本行迁往他租户', async () => {
    const db = testDb().db;
    const a = await fixture(db, 'be16m01_rls_a');
    const b = await fixture(db, 'be16m01_rls_b');
    const own = a.relation();
    const foreign = b.relation();
    await a.add(own);
    await b.add(foreign);
    expect(await a.ids()).toEqual([own.id]);
    expect(await b.ids()).toEqual([foreign.id]);
    expect(await outcome(a.add(b.relation()))).toBe('42501');
    expect(
      await outcome(
        a.run((tx) =>
          tx.execute(sql`UPDATE onboarding_integration_mentor_relations
      SET tenant_id = ${b.tenant.id}, employee_id = ${foreign.employeeId}, staff_id = ${foreign.staffId},
          mentor_employee_id = ${foreign.mentorEmployeeId}, mentor_staff_id = ${foreign.mentorStaffId},
          created_by = ${b.user.id}, updated_by = ${b.user.id}
      WHERE id = ${own.id}`),
        ),
      ),
    ).toBe('42501');
    expect(
      await a.run(async (tx) =>
        rowsOf(
          await tx.execute(sql`UPDATE onboarding_integration_mentor_relations
      SET revision = 2 WHERE id = ${foreign.id} RETURNING id`),
        ),
      ),
    ).toEqual([]);
    expect(
      await outcome(
        a.run((tx) =>
          tx.execute(sql`DELETE FROM onboarding_integration_mentor_relations
      WHERE id = ${own.id}`),
        ),
      ),
    ).toBe('42501');
    const [policy] = rowsOf<{ enabled: boolean; forced: boolean; using: string; check: string }>(
      await db.execute(sql`
      SELECT c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced, p.qual AS using, p.with_check AS check
      FROM pg_class c JOIN pg_policies p ON p.tablename = c.relname
      WHERE c.oid = 'onboarding_integration_mentor_relations'::regclass
        AND p.schemaname = 'public' AND p.policyname = 'tenant_isolation'`),
    );
    expect(policy).toMatchObject({ enabled: true, forced: true, using: '(tenant_id = current_tenant_id())' });
    expect(policy?.check).toBe(policy?.using);
    if (realPostgres) {
      const [role] = rowsOf<{ rolsuper: boolean; rolbypassrls: boolean }>(
        await db.execute(sql`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`),
      );
      // 普通角色分片以表属主、不带 GUC 直接查询，验证 FORCE 生效。
      if (!role?.rolsuper && !role?.rolbypassrls)
        expect(rowsOf(await db.execute(sql`SELECT id FROM onboarding_integration_mentor_relations`))).toEqual([]);
    }
    expect(await a.ids()).toEqual([own.id]);
    expect(await b.ids()).toEqual([foreign.id]);
  });

  it.skipIf(!realPostgres)('PG16 两个事务交错写同周期重叠关系，第二笔等待第一笔并被排他拒绝', async () => {
    const db = testDb().db;
    const w = await fixture(db, 'be16m01_overlap');
    const first = w.relation();
    const second = w.relation({ ...w.secondMentor, startOn: boundary });
    await withHeldLock({ run: w.run, take: (tx) => insert(tx, first) }, async (holder) => {
      const competing = holder.track(outcome(w.add(second)));
      expect(await settledOrBlocked(db, competing, 1)).toBe('blocked');
      await holder.release();
      expect(await competing).toBe('23P01');
    });
    expect(await w.ids()).toEqual([first.id]);
  });
});
