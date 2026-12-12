/**
 * B-01 S1a-2 锁序（设计 §5.5.3；审查 P2-1、P2-2）：在真 PostgreSQL 上让两条写入入口确定性交错，断言不出现 40P01。
 * 交错靠“确认对方已在库里等锁”这一事实推进（pg_stat_activity 的 Lock 等待），不靠固定睡眠；
 * 没有观察到等待也算失败（说明两条路径根本没有相互排队，交错没有发生）。PGlite 单连接跳过。
 */
import {
  type Db,
  getUser,
  pgErrorCode,
  registerMembershipPrelockHook,
  registerMembershipRevokeHook,
  setTenantStatus,
  setUserStatus,
  sql,
} from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { provisionTenant } from '../../apps/api/src/modules/platform/provisioning.js';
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
