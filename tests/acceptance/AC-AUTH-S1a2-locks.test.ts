/**
 * B-01 S1a-2 锁序（设计 §5.5.3；审查 P2-1、P2-2）：在真 PostgreSQL 上让两条写入入口确定性交错，断言不出现 40P01。
 * 交错靠“确认对方已在库里等锁”这一事实推进（pg_stat_activity 的 Lock 等待），不靠固定睡眠；
 * 没有观察到等待也算失败（说明两条路径根本没有相互排队，交错没有发生）。PGlite 单连接跳过。
 */
import './support/exit-gate-enforced.js';
import {
  type Db,
  getUser,
  pgErrorCode,
  registerMembershipPrelockHook,
  registerMembershipRevokeHook,
  revokeMembership,
  setTenantStatus,
  setUserStatus,
  sql,
  withTenant,
} from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { downstreamWorld } from './AC-EXIT-downstream-support.js';
import { provisionTenant } from '../../apps/api/src/modules/platform/provisioning.js';
import { lockOrganizationSettings } from '../../apps/api/src/modules/org/locks.js';
import { createWorld } from './AC-IN-BE-R2d4c-support.js';
import { expectConsistent, member, newTenant, newUser, rowsOf, stateOf } from './support/auth-s1a.js';
import { newUser as platformUser, seedOperator } from './support/platform-api.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const testDb = useTestDb();
const check = (actual: unknown, expected: unknown) => expect(actual).toEqual(expected);

function deferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** 轮询：库里至少有 n 个后端在等锁；返回是否在时限内观察到。 */
async function waitUntilBlocked(db: Db, n: number, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const [row] = rowsOf<{ n: number }>(
      await db.execute(sql`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`),
    );
    if ((row?.n ?? 0) >= n) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

const outcome = (r: PromiseSettledResult<unknown>) =>
  r.status === 'fulfilled' ? 'ok' : (pgErrorCode(r.reason) ?? String(r.reason));

describe.skipIf(testDbMode() !== 'pg')(
  'AC-AUTH-S1a2-08 P2-1：停租 × 离职账号停用，租户行用 NO KEY UPDATE，不成环',
  () => {
    it('账号停用事务持 users 行锁并写租户审计（KEY SHARE）时，停租事务排队等待而不是互等', async () => {
      const { db } = testDb();
      // 停用路径的挂接点（审批接管等）由应用装配；本用例只关心锁，用空挂接点。
      registerMembershipPrelockHook(async () => undefined);
      registerMembershipRevokeHook(async () => undefined);
      const [tenant, user] = [await newTenant(db), await newUser(db)];
      await member(db, tenant.id, user.id);
      const row = await getUser(db, user.id);
      const holding = deferred();
      let suspendWaited = false;
      const disable = setUserStatus(
        db,
        { userId: user.id, status: 'disabled', expectedRevision: row!.revision },
        cmd(),
        {
          sourceTenants: [{ id: tenant.id, timezone: 'Asia/Shanghai' }],
          before: async () => holding.resolve(),
          // 离职结算在持有 users 行锁时写租户内审计，对租户行取 KEY SHARE
          after: async (ctx) => {
            suspendWaited = await waitUntilBlocked(db, 1, 8000);
            await ctx.auditTenant(tenant.id, {
              action: 'test.s1a2.exit_settle',
              objectType: 'tenant',
              objectId: tenant.id,
              before: null,
              after: { settled: true },
            });
          },
        },
      );
      await holding.promise;
      const suspend = setTenantStatus(db, { tenantId: tenant.id, status: 'suspended', expectedRevision: 1 }, cmd());
      const settled = await Promise.allSettled([disable, suspend]);
      expect(settled.map(outcome)).toEqual(['ok', 'ok']);
      expect(suspendWaited).toBe(true);
      expect(await stateOf(db, user.id)).toEqual({ epoch: '1', usable: 0, operator: false });
      await expectConsistent(db, user.id, check);
    });
  },
);

describe.skipIf(testDbMode() !== 'pg')(
  'AC-AUTH-S1a2-09 P2-2：并发开通反序授予同一对账号，先按层、按账号主键序一次取齐锁',
  () => {
    it('两条真实开通命令（首位管理员与异常管理员互换）在状态行上互相排队后都成功，无 40P01', async () => {
      const { db } = testDb();
      const ops = await seedOperator(db, `s1a2-ops-${uniqueSuffix()}`);
      const [a, b] = [
        await platformUser(db, `s1a2-a-${uniqueSuffix()}`),
        await platformUser(db, `s1a2-b-${uniqueSuffix()}`),
      ];
      const now = new Date('2026-12-11T08:00:00Z');
      const open = (first: string, exception: string) =>
        provisionTenant(
          db,
          {
            code: `s1a2-${uniqueSuffix()}`,
            name: 'S1a2 开通交错',
            firstAdminUserId: first,
            exceptionAdminUserId: exception,
          },
          cmd(ops.id),
          now,
        );
      // 第三方事务先持有两个账号的状态行锁：开通命令只能在状态行上等，放行后才看得出取锁顺序。
      const held = deferred();
      const release = deferred();
      const gate = db.transaction(async (tx) => {
        await tx.execute(sql`SELECT user_id FROM auth_account_state WHERE user_id IN (${a.id}::uuid, ${b.id}::uuid)
        ORDER BY user_id FOR UPDATE`);
        held.resolve();
        await release.promise;
      });
      await held.promise;
      const first = open(a.id, b.id);
      const second = open(b.id, a.id);
      const blocked = await waitUntilBlocked(db, 2, 8000);
      release.resolve();
      await gate;
      const settled = await Promise.allSettled([first, second]);
      expect(settled.map(outcome)).toEqual(['ok', 'ok']);
      expect(blocked).toBe(true);
      for (const u of [a, b]) {
        expect((await stateOf(db, u.id))?.usable).toBe(2);
        await expectConsistent(db, u.id, check);
      }
    });
  },
);

describe.skipIf(testDbMode() !== 'pg')(
  'AC-AUTH-S1a2-10 P2-1（第 2 轮）：直接重聘恢复成员 × 移出租户（对已撤销成员再次撤销），修复后重聘等撤销持有的账号锁',
  () => {
    it('撤销在成员行上排队、重聘等撤销持有的账号锁；放开后两笔都成功，无 40P01', async () => {
      const { db } = testDb();
      const x = await downstreamWorld(db, `s1a2-rehire-${uniqueSuffix()}`);
      const tenantId = x.session.tenant.id;
      const userId = await x.applicantAccount(x.employee.id);
      // 档案有联系邮箱，重聘落地时才会走“改登录名”（持 users NO KEY UPDATE），这是原锁环的起点
      await x.sqlRows(sql`
        INSERT INTO personnel_employee_versions(tenant_id, employee_id, revision, command_id, created_by, name, email)
        SELECT e.tenant_id, e.id, COALESCE(max(v.revision), 0) + 1, 's1a2-fixture', ${x.session.user.id}::uuid, e.name,
          ${`rehire.${uniqueSuffix()}@example.com`}
        FROM employment_employees e
        LEFT JOIN personnel_employee_versions v ON v.tenant_id = e.tenant_id AND v.employee_id = e.id
        WHERE e.tenant_id = ${tenantId} AND e.id = ${x.employee.id}::uuid
        GROUP BY e.tenant_id, e.id, e.name`);
      await x.directLeave('2026-10-04', { exitTypeCode: 'voluntary' });
      await x.runScheduler('2026-10-05T01:00:00Z');
      x.setNow('2026-10-06T01:00:00.000Z');
      const membershipRevision = () =>
        withTenant(
          db,
          tenantId,
          async (tx) =>
            rowsOf<{ revision: number }>(
              await tx.execute(sql`SELECT revision FROM tenant_memberships WHERE user_id = ${userId}::uuid`),
            )[0]!.revision,
        );
      await revokeMembership(db, { tenantId, userId, expectedRevision: await membershipRevision() }, cmd());
      const revoked = await membershipRevision();

      // 第三方事务先占住成员行：移出租户先排到成员行上，重聘后发起，等撤销持有的账号锁
      const held = deferred();
      const release = deferred();
      const gate = withTenant(db, tenantId, async (tx) => {
        await tx.execute(sql`SELECT 1 FROM tenant_memberships WHERE user_id = ${userId}::uuid FOR UPDATE`);
        held.resolve();
        await release.promise;
      });
      await held.promise;
      const removal = revokeMembership(db, { tenantId, userId, expectedRevision: revoked }, cmd());
      const removalQueued = await waitUntilBlocked(db, 1, 8000);
      const employee = await x.session.getEmployee(x.employee.id);
      const rehire = x.session.request('POST', `/employees/${x.employee.id}/businesses`, {
        ifMatch: employee.revision,
        body: { kind: 'rehire', mode: 'direct', effectiveDate: '2026-10-06', fields: { departmentId: x.from.id } },
      });
      const bothQueued = await waitUntilBlocked(db, 2, 20_000);
      release.resolve();
      await gate;
      const [removed, rehired] = await Promise.allSettled([removal, rehire]);
      expect([removalQueued, bothQueued]).toEqual([true, true]);
      expect(outcome(removed!)).toBe('ok');
      expect(rehired!.status === 'fulfilled' ? rehired.value.status : outcome(rehired!)).toBe(201);
      await expectConsistent(db, userId, check);
    });
  },
);

describe('AC-AUTH-S1a2-11 租户侧取锁入口：只给 app_user 执行，不新增 auth_* 函数', () => {
  it('tenant_lock_account(uuid) 固定 search_path、SECURITY DEFINER；PUBLIC 无执行权，app_user 可执行', async () => {
    const rows = rowsOf<{ definer: boolean; config: string[] | null; pub: boolean; app_user: boolean }>(
      await testDb().db.execute(sql`SELECT p.prosecdef AS definer, p.proconfig AS config,
          has_function_privilege('public', p.oid, 'EXECUTE') AS pub,
          has_function_privilege('app_user', p.oid, 'EXECUTE') AS app_user
        FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'tenant_lock_account'`),
    );
    expect(rows.map((r) => ({ ...r, config: r.config?.includes('search_path=public, pg_temp') ?? false }))).toEqual([
      { definer: true, config: true, pub: false, app_user: true },
    ]);
  });
});

/** 联系邮箱：重聘落地时才会走“改登录名”（持 users NO KEY UPDATE），这是账号锁的起点。 */
async function giveContactEmail(db: Db, tenantId: string, employeeId: string, by: string) {
  await withTenant(db, tenantId, (tx) =>
    tx.execute(sql`
      INSERT INTO personnel_employee_versions(tenant_id, employee_id, revision, command_id, created_by, name, email)
      SELECT e.tenant_id, e.id, COALESCE(max(v.revision), 0) + 1, 's1a2-fixture', ${by}::uuid, e.name,
        ${`rehire.${uniqueSuffix()}@example.com`}
      FROM employment_employees e
      LEFT JOIN personnel_employee_versions v ON v.tenant_id = e.tenant_id AND v.employee_id = e.id
      WHERE e.tenant_id = ${tenantId} AND e.id = ${employeeId}::uuid
      GROUP BY e.tenant_id, e.id, e.name`),
  );
}

/** 持有指定租户的组织设置锁（任职部门校验取的那把），直到 release。 */
function holdOrgLock(db: Db, tenantId: string, release: Promise<void>) {
  const held = deferred();
  const done = withTenant(db, tenantId, async (tx) => {
    await lockOrganizationSettings(tx, tenantId);
    held.resolve();
    await release;
  });
  return { held: held.promise, done };
}

describe.skipIf(testDbMode() !== 'pg')(
  'AC-AUTH-S1a2-12 P2（第 3 轮）：通用重聘 × 另一名员工首次入职误填该账号的登录邮箱，先组织锁后账号锁，不成环',
  () => {
    it('首次入职先排到组织锁、重聘后排；放开后重聘 201，首次入职业务 409 ACCOUNT_BOUND_TO_OTHER_PERSON，无 40P01', async () => {
      const { db } = testDb();
      const x = await downstreamWorld(db, `s1a2-misfill-${uniqueSuffix()}`);
      const tenantId = x.session.tenant.id;
      const userId = await x.applicantAccount(x.employee.id);
      await giveContactEmail(db, tenantId, x.employee.id, x.session.user.id);
      await x.directLeave('2026-10-04', { exitTypeCode: 'voluntary' });
      await x.runScheduler('2026-10-05T01:00:00Z');
      x.setNow('2026-10-06T01:00:00.000Z');
      const [account] = await withTenant(db, tenantId, async (tx) =>
        rowsOf<{ email: string }>(
          await tx.execute(sql`SELECT email FROM tenant_member_accounts(ARRAY[${userId}]::uuid[])`),
        ),
      );
      const accountEmail = account!.email;
      const other = await x.session.employee('误填邮箱的新员工');
      const rehiree = await x.session.getEmployee(x.employee.id);

      const release = deferred();
      const gate = holdOrgLock(db, tenantId, release.promise);
      await gate.held;
      // 首次入职先排队等组织锁；其后重聘才发起（FIFO），放开时先拿到组织锁的是首次入职
      const firstHire = x.session.request('POST', `/employees/${other.id}/businesses`, {
        ifMatch: other.revision,
        body: {
          kind: 'hire',
          mode: 'direct',
          effectiveDate: '2026-10-06',
          fields: { departmentId: x.from.id },
          loginEmail: accountEmail,
        },
      });
      const firstQueued = await waitUntilBlocked(db, 1, 8000);
      const rehire = x.session.request('POST', `/employees/${x.employee.id}/businesses`, {
        ifMatch: rehiree.revision,
        body: { kind: 'rehire', mode: 'direct', effectiveDate: '2026-10-06', fields: { departmentId: x.from.id } },
      });
      const bothQueued = await waitUntilBlocked(db, 2, 20_000);
      release.resolve();
      await gate.done;
      const [hired, rehired] = await Promise.allSettled([firstHire, rehire]);
      expect([firstQueued, bothQueued]).toEqual([true, true]);
      expect(rehired!.status === 'fulfilled' ? rehired.value.status : outcome(rehired!)).toBe(201);
      const hireResponse = hired!.status === 'fulfilled' ? hired.value : undefined;
      expect(hireResponse ? hireResponse.status : outcome(hired!)).toBe(409);
      expect(await hireResponse!.json()).toMatchObject({
        error: { details: { reason: 'ACCOUNT_BOUND_TO_OTHER_PERSON' } },
      });
      await expectConsistent(db, userId, check);
    });
  },
);

describe.skipIf(testDbMode() !== 'pg')(
  'AC-AUTH-S1a2-13 P2（第 3 轮）：实习生重聘入口（联系邮箱改名 + 恢复已撤销成员），先取租户行再取账号锁',
  () => {
    it('租户行被占住（停租同级锁）时重聘在租户行上排队，此时它还没有持有账号行锁', async () => {
      const { db } = testDb();
      const c = await createWorld(db, `s1a2-intern-${uniqueSuffix()}`);
      const tenantId = c.w.session.tenant.id;
      const left = await c.leftIntern('锁序实习生');
      const userId = (
        await withTenant(db, tenantId, async (tx) =>
          rowsOf<{ user_id: string }>(
            await tx.execute(sql`SELECT user_id FROM permission_user_person_links
              WHERE employee_id = ${left.employee.id}::uuid`),
          ),
        )
      )[0]!.user_id;
      await giveContactEmail(db, tenantId, left.employee.id, c.w.session.user.id);
      const [membership] = await withTenant(db, tenantId, async (tx) =>
        rowsOf<{ revision: number }>(
          await tx.execute(sql`SELECT revision FROM tenant_memberships WHERE user_id = ${userId}::uuid`),
        ),
      );
      await revokeMembership(db, { tenantId, userId, expectedRevision: membership!.revision }, cmd());

      const held = deferred();
      const release = deferred();
      const gate = db.transaction(async (tx) => {
        await tx.execute(sql`SELECT 1 FROM tenants WHERE id = ${tenantId}::uuid FOR NO KEY UPDATE`);
        held.resolve();
        await release.promise;
      });
      await held.promise;
      const { revision } = await c.w.session.getEmployee(left.employee.id);
      const rehire = c.create(
        {
          kind: 'rehire',
          employeeId: left.employee.id,
          effectiveDate: '2026-10-01',
          fields: { departmentId: c.w.org.id },
          contract: { typeId: c.typeId, companyId: c.companyId, termType: 'fixed', endDate: '2027-09-30' },
        },
        { ifMatch: revision },
      );
      const queued = await waitUntilBlocked(db, 1, 20_000);
      // 排队时的账号行：别的事务能立刻以 NOWAIT 取到排他锁，说明重聘在等租户行时没有拿着账号行锁
      const probe = await db
        .transaction(async (tx) => {
          await tx.execute(sql`SELECT 1 FROM users WHERE id = ${userId}::uuid FOR UPDATE NOWAIT`);
          return 'free';
        })
        .catch((error) => pgErrorCode(error) ?? String(error));
      release.resolve();
      await gate;
      const response = await rehire;
      expect(queued).toBe(true);
      expect(probe).toBe('free');
      expect(response.status, await response.clone().text()).toBe(201);
    });
  },
);

describe.skipIf(testDbMode() !== 'pg')(
  'AC-AUTH-S1a2-14 P2（第 4 轮）：无联系邮箱的当天重聘（已自动停用、成员已撤销），同步启用前先取租户行再取账号锁',
  () => {
    it('租户行被占住时重聘在租户行上排队，此时它还没有持有账号行锁；放锁后 201 且账号启用', async () => {
      const { db } = testDb();
      const x = await downstreamWorld(db, `s1a2-noemail-${uniqueSuffix()}`);
      const tenantId = x.session.tenant.id;
      const userId = await x.applicantAccount(x.employee.id);
      // 不写联系邮箱：重聘不走“改登录名”分支，直接进同步启用（设计 §5.5.3 的第三条入口）
      await x.directLeave('2026-10-04', { exitTypeCode: 'voluntary' });
      await x.runScheduler('2026-10-05T01:00:00Z');
      x.setNow('2026-10-06T01:00:00.000Z');
      expect((await getUser(db, userId))?.status).toBe('disabled');
      const [membership] = await withTenant(db, tenantId, async (tx) =>
        rowsOf<{ revision: number }>(
          await tx.execute(sql`SELECT revision FROM tenant_memberships WHERE user_id = ${userId}::uuid`),
        ),
      );
      await revokeMembership(db, { tenantId, userId, expectedRevision: membership!.revision }, cmd());

      const held = deferred();
      const release = deferred();
      const gate = db.transaction(async (tx) => {
        await tx.execute(sql`SELECT 1 FROM tenants WHERE id = ${tenantId}::uuid FOR NO KEY UPDATE`);
        held.resolve();
        await release.promise;
      });
      await held.promise;
      const employee = await x.session.getEmployee(x.employee.id);
      const rehire = x.session.request('POST', `/employees/${x.employee.id}/businesses`, {
        ifMatch: employee.revision,
        body: { kind: 'rehire', mode: 'direct', effectiveDate: '2026-10-06', fields: { departmentId: x.from.id } },
      });
      const queued = await waitUntilBlocked(db, 1, 20_000);
      // 排队时的账号行：别的事务能立刻以 NOWAIT 取到排他锁，说明重聘在等租户行时没有拿着账号行锁
      const probe = await db
        .transaction(async (tx) => {
          await tx.execute(sql`SELECT 1 FROM users WHERE id = ${userId}::uuid FOR UPDATE NOWAIT`);
          return 'free';
        })
        .catch((error) => pgErrorCode(error) ?? String(error));
      release.resolve();
      await gate;
      const response = await rehire;
      expect(queued).toBe(true);
      expect(probe).toBe('free');
      expect(response.status, await response.clone().text()).toBe(201);
      expect((await getUser(db, userId))?.status).toBe('active');
    });
  },
);
