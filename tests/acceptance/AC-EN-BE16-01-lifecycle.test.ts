import { randomUUID } from 'node:crypto';
import { createApp } from '@italent/api';
import {
  and,
  auditEvents,
  employmentBusinessObjects,
  employmentEmployees,
  employmentOutbox,
  eq,
  onboardingCollectionJobs,
  onboardingCollectionTasks,
  onboardingEntryCases,
  pgErrorCode,
  sql,
  type Db,
  withTenant,
} from '@italent/db';
import { createTestDb, testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/approval/context.js';
import { completePendingEntry } from '../../apps/api/src/modules/employment/employee-status.js';
import { entryLifecyclePort } from '../../apps/api/src/modules/employment/onboarding-entry-port.js';
import { addPending, entryWorld, portContext } from './AC-EN-BE2a-support.js';
import { seedTenantWithMember } from './support/tenant-api.js';

/**
 * F-555：本文件的用例与钩子超时放宽到 120 秒（只作用于本文件；vitest.config.ts 的全局 30 秒与 CI 的 --testTimeout 不动，断言与用例不动）。
 * 为什么：migrateBefore 用例要先建库并迁移到“前一结构”（约 1.5 秒，228 条迁移同一事务的 DDL），再造数据、补跑余下迁移；共享 PG16 被其它会话抢占时 DDL 与建库 / 删库（FORCE）会拖长。
 * 单条用时本机实测最长 2.0 秒；共享 PG16 冒烟（app_owner）里同 sha 单条 2.6～30 秒以上、超时的用例两轮不同、与负载无单调关系，
 * 120 秒在那一轮全过、断言失败 0。
 */
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const testDb = useTestDb();
const now = new Date('2026-10-20T08:00:00Z');
const pendingDate = '2026-10-22';
const cases = onboardingEntryCases;
const NOT_CURRENT = { code: 'CONFLICT', details: { reason: 'ENTRY_CASE_NOT_CURRENT' } };
const ONBOARDING = '/api/tenant/onboarding';
const TASK_POOL = `${ONBOARDING}/integration/task-pool`;
const SCHEMES = `${ONBOARDING}/integration/schemes`;
const INTEGRATION = `${ONBOARDING}/integration`;

async function fixture(label: string, db = testDb().db) {
  const { tenant, user } = await seedTenantWithMember(db, label);
  return withTenant(db, tenant.id, async (tx) => {
    const [employee] = await tx.insert(employmentEmployees).values({ tenantId: tenant.id, name: label }).returning();
    const businessIds = [randomUUID(), randomUUID(), randomUUID()];
    await tx
      .insert(employmentBusinessObjects)
      .values(businessIds.map((id) => ({ id, tenantId: tenant.id, employeeId: employee!.id })));
    const context = () => ({
      tenantId: tenant.id,
      userId: user.id,
      timezone: tenant.timezone,
      commandId: randomUUID(),
      now,
    });
    return {
      db,
      run: <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, tenant.id, fn),
      context,
      entry: { employeeId: employee!.id, businessId: businessIds[0]!, pendingDate },
      replacements: [businessIds[1]!, businessIds[2]!] as const,
    };
  });
}

function install(db: Db) {
  const app = createApp({ db });
  return { port: entryLifecyclePort(), app };
}

describe('AC-EN-BE16-01 阶段事务端口', () => {
  it('建立阶段并随替换和取消恢复保持同一 ID，拒绝旧 ID 与删除后写入', async () => {
    const f = await fixture('ZZ_BE16_LIFECYCLE');
    const { entry, run, context, replacements } = f;
    const { port, app } = install(f.db);
    // 采集 / 准备配置（16a-1、16a-3a）、材料规则 / 清单（16a-4a）、采集任务（16a-2a）与扫码管理（16a-6a）路由不在本断言范围；其余入职路由只允许融入任务池（16b-0）
    const CONFIG_GROUPS = 'collection-(?:templates|rules)|preparation-(?:items|rules)';
    // 16a-7 欢迎信与手册配置（含预览）同属配置路由，装配断言只核对其余入职路由
    const CONFIG = new RegExp(
      `^${ONBOARDING}/(?:(?:${CONFIG_GROUPS}|welcome-letters|handbooks)(?:/:id(?:/preview)?)?|collection-settings)$`,
    );
    // 16a-3b 新增的七组方法 + 路径，精确列出：前缀正则会放过同前缀的意外路由
    const preparationWork = `${ONBOARDING}/entries/:businessId/preparations`;
    const preparationRoutes = new Set([
      `GET ${preparationWork}`,
      `POST ${preparationWork}/start`,
      `POST ${preparationWork}/remind`,
      `GET ${ONBOARDING}/my/preparations`,
      `GET ${ONBOARDING}/my/preparations/:id`,
      `POST ${ONBOARDING}/my/preparations/:id/complete`,
      `POST ${ONBOARDING}/my/preparations/complete-batch`,
    ]);
    // 扫码管理用精确的 method + path 集合，新增的 codes / add-schemes 路由必须在这里登记（P3）。
    const qrRoutes = new Set([
      `GET ${ONBOARDING}/codes`,
      `GET ${ONBOARDING}/codes/:id/preview`,
      `POST ${ONBOARDING}/codes`,
      `POST ${ONBOARDING}/codes/:id/reset`,
      `POST ${ONBOARDING}/codes/:id/revoke`,
      `GET ${ONBOARDING}/add-schemes`,
      `GET ${ONBOARDING}/add-schemes/:id`,
      `POST ${ONBOARDING}/add-schemes`,
      `PATCH ${ONBOARDING}/add-schemes/:id`,
      `DELETE ${ONBOARDING}/add-schemes/:id`,
    ]);
    const collectionTask = `${ONBOARDING}/entries/:businessId/collection`;
    const taskRoutes = new Set([
      `GET ${collectionTask}`,
      `POST ${collectionTask}/start`,
      `POST ${collectionTask}/remind`,
      `POST ${collectionTask}/comments`,
      `POST ${ONBOARDING}/collection/start-batch`,
    ]);
    const materialWork = `${ONBOARDING}/entries/:businessId/materials`;
    const materialRoutes = new Set([
      'GET /api/tenant/onboarding/material-rules',
      'GET /api/tenant/onboarding/material-rules/:id',
      'POST /api/tenant/onboarding/material-rules',
      'PATCH /api/tenant/onboarding/material-rules/:id',
      'DELETE /api/tenant/onboarding/material-rules/:id',
      `GET ${materialWork}`,
      `POST ${materialWork}/remind`,
      `POST ${materialWork}/:id/submit`,
      `POST ${materialWork}/:id/receive`,
      `POST ${materialWork}/:id/attachments`,
      `POST ${materialWork}/:id/attachments/:fileId/upload`,
      `GET ${materialWork}/:id/submissions/:submissionId/attachments/:fileId/content`,
    ]);
    const onboardingRoutes = app.routes.filter(({ path }) => path.startsWith(ONBOARDING));
    const keys = onboardingRoutes.map(({ method, path }) => `${method} ${path}`);
    expect(new Set(keys.filter((key) => materialRoutes.has(key)))).toEqual(materialRoutes);
    expect(new Set(keys.filter((key) => preparationRoutes.has(key)))).toEqual(preparationRoutes);
    expect(new Set(keys.filter((key) => qrRoutes.has(key)))).toEqual(qrRoutes);
    expect(
      onboardingRoutes
        .filter(
          ({ method, path }) =>
            !CONFIG.test(path) &&
            ![preparationRoutes, taskRoutes, materialRoutes, qrRoutes].some((routes) =>
              routes.has(`${method} ${path}`),
            ),
        )
        .map(({ method, path }) => `${method} ${path}`)
        .sort(),
    ).toEqual([
      `DELETE ${SCHEMES}/:id`,
      `DELETE ${TASK_POOL}/:id`,
      `GET ${INTEGRATION}/plans/:id`,
      `GET ${SCHEMES}`,
      `GET ${SCHEMES}/:id`,
      `GET ${TASK_POOL}`,
      `GET ${TASK_POOL}/:id`,
      `GET ${TASK_POOL}/categories`,
      `GET ${INTEGRATION}/views`,
      `GET ${INTEGRATION}/views/:view`,
      `GET ${ONBOARDING}/my/integration/plans`,
      `GET ${ONBOARDING}/my/integration/plans/:id`,
      `GET ${ONBOARDING}/my/integration/tasks/:id`,
      `PATCH ${SCHEMES}/:id`,
      `PATCH ${TASK_POOL}/:id`,
      `POST ${INTEGRATION}/plans`,
      `POST ${INTEGRATION}/plans/:id/restart`,
      `POST ${INTEGRATION}/plans/:id/sync-task-text`,
      `POST ${INTEGRATION}/plans/:id/terminate`,
      `POST ${INTEGRATION}/plans/start-batch`,
      `POST ${SCHEMES}`,
      `POST ${TASK_POOL}`,
      `POST ${INTEGRATION}/tasks/:id/remind`,
      `POST ${ONBOARDING}/my/integration/tasks/:id/complete`,
    ]);
    const created = await run((tx) => port.create(tx, context(), entry));
    expect(await run((tx) => port.create(tx, context(), entry))).toEqual(created);
    const replacement = { ...entry, kind: 'replace' as const, replacementBusinessId: replacements[0], pendingDate };
    await expect(run((tx) => port.apply(tx, context(), { ...replacement, intent: 'restore' }))).rejects.toMatchObject(
      NOT_CURRENT,
    );
    const replaced = await run((tx) => port.apply(tx, context(), { ...replacement, intent: 'preserve' }));
    expect(replaced).toMatchObject({
      id: created.id,
      rootBusinessId: entry.businessId,
      currentBusinessId: replacements[0],
      state: 'pending',
      revision: 2,
    });
    await expect(run((tx) => port.create(tx, context(), entry))).rejects.toMatchObject(NOT_CURRENT);
    await expect(run((tx) => port.apply(tx, context(), { ...entry, kind: 'cancel' }))).rejects.toMatchObject(
      NOT_CURRENT,
    );
    const current = { ...entry, businessId: replaced.currentBusinessId };
    const cancelled = await run((tx) => port.apply(tx, context(), { ...current, kind: 'cancel' }));
    expect(cancelled).toMatchObject({ id: created.id, state: 'cancelled', revision: 3 });
    expect(await run((tx) => port.apply(tx, context(), { ...current, kind: 'cancel' }))).toEqual(cancelled);
    const restored = await run((tx) =>
      port.apply(tx, context(), {
        ...current,
        kind: 'replace',
        intent: 'restore',
        replacementBusinessId: replacements[1],
        pendingDate: '2026-11-02',
      }),
    );
    expect(restored).toMatchObject({ id: created.id, state: 'pending', revision: 4, pendingDate: '2026-11-02' });
    const latest = { ...current, businessId: replacements[1] };
    const deleted = await run((tx) => port.apply(tx, context(), { ...latest, kind: 'delete' }));
    expect(deleted).toMatchObject({ id: created.id, state: 'deleted', revision: 5 });
    await expect(run((tx) => port.apply(tx, context(), { ...latest, kind: 'cancel' }))).rejects.toMatchObject(
      NOT_CURRENT,
    );
    expect(await run((tx) => tx.select().from(cases))).toEqual([deleted]);
    expect(await run((tx) => tx.select().from(employmentOutbox))).toEqual([]);
    const audits = await run((tx) => tx.select().from(auditEvents).where(eq(auditEvents.objectId, created.id)));
    expect(audits.map(({ action }) => action).sort()).toEqual(
      ['create', 'replace', 'cancel', 'replace', 'delete'].map((action) => `onboarding.entry_case.${action}`).sort(),
    );
  });

  it.each([
    { intent: 'preserve', expectedState: 'cancelled', action: '编辑' },
    { intent: 'restore', expectedState: 'pending', action: '改期恢复' },
  ] as const)('取消后的替换（$action）保留阶段和根业务，并记录实际状态流转', async ({ intent, expectedState }) => {
    const { db, entry, run, context, replacements } = await fixture(`ZZ_BE16_REPLACE_${intent}`);
    const { port } = install(db);
    const created = await run((tx) => port.create(tx, context(), entry));
    const cancelled = await run((tx) => port.apply(tx, context(), { ...entry, kind: 'cancel' }));
    const nextDate = '2026-11-02';
    const change = {
      ...entry,
      kind: 'replace' as const,
      intent,
      replacementBusinessId: replacements[0],
      pendingDate: nextDate,
    };
    const replaceContext = context();
    const replaced = await run((tx) => port.apply(tx, replaceContext, change));
    expect(replaced.state).toBe(expectedState);
    expect(replaced).toMatchObject({
      id: created.id,
      rootBusinessId: entry.businessId,
      currentBusinessId: replacements[0],
      pendingDate: nextDate,
      revision: cancelled.revision + 1,
    });
    expect(await run((tx) => tx.select().from(cases))).toEqual([replaced]);

    const ref = { ...entry, caseId: created.id, caseRevision: replaced.revision, businessRevision: 1 };
    await expect(run((tx) => port.lockForWrite(tx, context(), ref, [expectedState]))).rejects.toMatchObject(
      NOT_CURRENT,
    );
    const audits = await run((tx) =>
      tx
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.objectId, created.id), eq(auditEvents.commandId, replaceContext.commandId))),
    );
    expect(audits).toEqual([
      expect.objectContaining({
        action: 'onboarding.entry_case.replace',
        before: expect.objectContaining({
          id: created.id,
          rootBusinessId: entry.businessId,
          currentBusinessId: entry.businessId,
          pendingDate,
          state: 'cancelled',
          revision: cancelled.revision,
        }),
        after: expect.objectContaining({
          id: created.id,
          rootBusinessId: entry.businessId,
          currentBusinessId: replacements[0],
          pendingDate: nextDate,
          state: expectedState,
          revision: replaced.revision,
        }),
      }),
    ]);
  });

  it('业务头锁和阶段 revision 均复核；业务事务失败不留下阶段或审计', async () => {
    const { db, entry, run, context } = await fixture('ZZ_BE16_ROLLBACK');
    const { port } = install(db);
    const abort = new Error('ZZ_BE16_ROLLBACK');
    await expect(
      run(async (tx) => {
        await port.create(tx, context(), entry);
        throw abort;
      }),
    ).rejects.toBe(abort);
    expect(await run((tx) => tx.select().from(cases))).toEqual([]);
    const rows = await run((tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.objectType, 'onboarding-entry-case')),
    );
    expect(rows).toEqual([]);
    const created = await run((tx) => port.create(tx, context(), entry));
    const ref = { ...entry, caseId: created.id, caseRevision: 1, businessRevision: 1 };
    expect(await run((tx) => port.lockForWrite(tx, context(), ref, ['pending']))).toEqual(created);
    for (const override of [{ caseRevision: 0 }, { businessRevision: 0 }]) {
      await expect(
        run((tx) => port.lockForWrite(tx, context(), { ...ref, ...override }, ['pending'])),
      ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    }
    await expect(run((tx) => port.lockForWrite(tx, context(), ref, ['hired']))).rejects.toMatchObject(NOT_CURRENT);
  });

  it('只接收已到业务日的入职事实，阶段保存真实生效任职关联', async () => {
    const db = testDb().db;
    const w = await entryWorld(db, 'ZZ_BE16_HIRED');
    const { employee, recordId, business } = await addPending(w, '2026-10-19', 'ZZ_BE16_HIRED');
    const ctx = { ...portContext(w, business.revision), now };
    const { port } = install(db);
    await withTenant(db, ctx.tenantId, async (tx) => {
      const entry = { employeeId: employee.id, businessId: recordId };
      const created = await port.create(tx, ctx, { ...entry, pendingDate: business.record.effectiveDate });
      const hire = { ...entry, kind: 'hire' as const, hiredRecordId: recordId };
      await expect(port.apply(tx, ctx, { ...hire, hiredOn: '2026-10-30' })).rejects.toMatchObject(NOT_CURRENT);
      await completePendingEntry(tx, ctx, recordId, { probation: false });
      const [hired] = await tx.select().from(cases).where(eq(cases.id, created.id));
      expect(hired).toMatchObject({ id: created.id, state: 'hired', hiredRecordId: recordId, hiredOn: '2026-10-19' });
    });
  });
});

describe('AC-EN-BE16-01 阶段表约束', () => {
  it('拒绝组合外键跨租户、跨人员，拒绝当前业务重复与不完整入职事实', async () => {
    const a = await fixture('ZZ_BE16_FK_A');
    const b = await fixture('ZZ_BE16_FK_B');
    const { port } = install(a.db);
    await a.run((tx) => port.create(tx, a.context(), a.entry));
    const row = {
      tenantId: a.context().tenantId,
      employeeId: a.entry.employeeId,
      rootBusinessId: a.replacements[0],
      currentBusinessId: a.replacements[1],
      pendingDate,
    };
    for (const overrides of [
      { rootBusinessId: b.entry.businessId },
      { currentBusinessId: b.entry.businessId },
      { employeeId: b.entry.employeeId },
      { createdBy: b.context().userId },
    ]) {
      const code = await a.run((tx) => tx.insert(cases).values({ ...row, ...overrides })).catch(pgErrorCode);
      expect(code).toBe('23503');
    }
    const duplicate = await a
      .run((tx) => tx.insert(cases).values({ ...row, currentBusinessId: a.entry.businessId }))
      .catch(pgErrorCode);
    expect(duplicate).toBe('23505');
    const invalid = await a
      .run((tx) => tx.insert(cases).values({ ...row, state: 'hired', hiredOn: pendingDate }))
      .catch(pgErrorCode);
    expect(invalid).toBe('23514');
    expect(await b.run((tx) => tx.select().from(cases))).toEqual([]);
  });

  it.runIf(testDbMode() === 'pg')('PG16 无租户上下文时读不到，写入被 RLS 拒绝', async () => {
    const { db, entry, run, context, replacements } = await fixture('ZZ_BE16_NO_CONTEXT');
    const { port } = install(db);
    await run((tx) => port.create(tx, context(), entry));
    // 专门验证拒绝路径。超级用户 CI 分片先降为运行角色，app_owner 分片直接检查强制 RLS。
    const withoutTenant = <T>(fn: Parameters<typeof withTenant<T>>[2]) =>
      db.transaction(async (tx) => {
        const [role] = rowsOf<{ rolsuper: boolean }>(
          await tx.execute(sql`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`),
        );
        if (role?.rolsuper) await tx.execute(sql`SET LOCAL ROLE app_user`);
        return fn(tx);
      });
    expect(await withoutTenant((tx) => tx.select().from(cases))).toEqual([]);
    const denied = await withoutTenant((tx) =>
      tx.insert(cases).values({
        tenantId: context().tenantId,
        employeeId: entry.employeeId,
        rootBusinessId: replacements[0],
        currentBusinessId: replacements[0],
        pendingDate,
      }),
    ).catch(pgErrorCode);
    expect(denied).toBe('42501');
  });

  it.runIf(testDbMode() === 'pg')('两个 PG 会话真实等锁，替换提交后旧 ID 的写入失败', async () => {
    const { db, entry, run, context, replacements } = await fixture('ZZ_BE16_RACE');
    const { port } = install(db);
    const created = await run((tx) => port.create(tx, context(), entry));
    let markLocked!: (pid: number) => void;
    let release!: () => void;
    const locked = new Promise<number>((resolve) => {
      markLocked = resolve;
    });
    const proceed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const replacing = run(async (tx) => {
      const [row] = rowsOf<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`));
      await tx
        .select()
        .from(employmentBusinessObjects)
        .where(
          and(
            eq(employmentBusinessObjects.tenantId, context().tenantId),
            eq(employmentBusinessObjects.id, entry.businessId),
          ),
        )
        .for('update');
      await port.apply(tx, context(), {
        ...entry,
        kind: 'replace',
        intent: 'preserve',
        replacementBusinessId: replacements[0],
        pendingDate,
      });
      markLocked(row!.pid);
      await proceed;
    });
    const pid = await Promise.race([
      locked,
      replacing.then(() => {
        throw new Error('替换事务未触发屏障');
      }),
    ]);
    const write = run((tx) =>
      port.lockForWrite(tx, context(), { ...entry, caseId: created.id, caseRevision: 1, businessRevision: 1 }, [
        'pending',
      ]),
    );
    const rejected = expect(write).rejects.toMatchObject(NOT_CURRENT);
    try {
      await vi.waitFor(
        async () => {
          const rows = rowsOf<{ pid: number }>(
            await db.execute(sql`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
            AND ${pid}::int = ANY(pg_blocking_pids(pid))`),
          );
          expect(rows).toHaveLength(1);
        },
        { timeout: 5_000 },
      );
    } finally {
      release();
      await Promise.all([replacing, rejected]);
    }
    expect(await run((tx) => tx.select().from(cases))).toEqual([
      expect.objectContaining({ id: created.id, currentBusinessId: replacements[0], revision: 2 }),
    ]);
  });

  it('从上一结构升级只新增空阶段表，保留原任职业务', async () => {
    const handle = await createTestDb({ migrateBefore: '_be16_entry_cases' });
    try {
      const { run, entry } = await fixture('ZZ_BE16_UPGRADE', handle.db);
      await handle.migrate();
      expect(await run((tx) => tx.select().from(cases))).toEqual([]);
      expect(
        await run((tx) =>
          tx.select().from(employmentBusinessObjects).where(eq(employmentBusinessObjects.id, entry.businessId)),
        ),
      ).toEqual([expect.objectContaining({ id: entry.businessId, revision: 1 })]);
    } finally {
      await handle.close();
    }
  });
  it('AC-EN-BE16-02 升级保留已存在的阶段，未给旧阶段补建采集作业', async () => {
    const handle = await createTestDb({ migrateBefore: '_be16_collection_tasks' });
    try {
      const { run, entry, context } = await fixture('ZZ_BE16_COLLECTION_UPGRADE', handle.db);
      // 旧结构里还没有 0244 新增的 prep_* 列：只写旧列，不能用带全部列的 ORM 插入。
      const [old] = await run(async (tx) =>
        rowsOf<{ id: string }>(
          await tx.execute(sql`INSERT INTO onboarding_entry_cases
            (tenant_id, employee_id, root_business_id, current_business_id, pending_date)
            VALUES (${context().tenantId}, ${entry.employeeId}, ${entry.businessId}, ${entry.businessId},
              ${entry.pendingDate}) RETURNING id`),
        ),
      );
      await handle.migrate();
      expect(await run((tx) => tx.select().from(cases))).toMatchObject([
        {
          id: old!.id,
          prepEpoch: 0,
          prepCheckedAt: null,
          prepRetryAt: null,
          prepFailures: 0,
          prepRemindRetryAt: null,
          prepLaunchAttempt: 0,
          prepRemindAttempt: 0,
        },
      ]);
      expect(await run((tx) => tx.select().from(onboardingCollectionTasks))).toEqual([]);
      expect(await run((tx) => tx.select().from(onboardingCollectionJobs))).toEqual([]);
    } finally {
      await handle.close();
    }
  });
});
