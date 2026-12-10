/**
 * 甲-3 第 3 轮（DEC-1143② 越权 P2）：授予平台运营的所有路径共用同一把锁与同一个“有效运营”判定。
 * - grant-operator 与 bootstrap 交错：grant 先取得锁并停在写入上，bootstrap 必须等它提交，再被拒，零写入；
 * - “有效运营”与平台接口准入一致（账号与运营身份都是 active）：唯一运营的账号被停用后，换邮箱可以恢复，
 *   停用账号自身仍被拒（提示已停用而不是“已登记”），都不留半截写入。
 * 交错用例需要多个连接，只在真 PG 跑；停用用例 PGlite 与 PG 都跑。两个用例共用一个全新库、按顺序执行。
 */
import { isActivePlatformOperator, platformOperators, setUserStatus, sql, withPlatform } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { bootstrapOperator } from '../../apps/api/src/ops/bootstrap-operator.js';
import { platformCounts, rowsOf, userExists } from './support/jia3-deploy.js';
import { newUser, seedOperator } from './support/platform-api.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const newMeta = () => ({ actorUserId: null, commandId: `lock-${uniqueSuffix()}` });
const bootstrap = (email: string) =>
  bootstrapOperator(testDb().db, { email, displayName: '首位运营', createAccount: true }, newMeta);
const sleep = (ms: number) => new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), ms));

describe('AC-DEP-jia3 / DEC-1143②：grant-operator 与 bootstrap 共用同一把锁', () => {
  it.skipIf(!process.env.TEST_DATABASE_URL)(
    'grant-operator 先取得锁并停在写入上：bootstrap 要等它提交，之后被拒，账号 / 授权 / 审计 / 台账都不新增',
    async () => {
      const { db } = testDb();
      const target = await newUser(db, 'lock-target');
      const before = await platformCounts(db);

      // 另一个事务先占住 target 的运营行（未提交），让 grant 在写入处等待
      let release!: () => void;
      let holding!: () => void;
      const held = new Promise<void>((resolve) => (holding = resolve));
      const hold = new Promise<void>((resolve) => (release = resolve));
      const blocker = withPlatform(db, async (tx) => {
        await tx.insert(platformOperators).values({ userId: target.id });
        holding();
        await hold;
        throw new Error('rollback-blocker');
      }).catch((error: unknown) => {
        if (!String(error).includes('rollback-blocker')) throw error;
      });
      await held;

      const grant = bootstrapOperator(db, { email: target.email!, createAccount: false }, newMeta);
      const grantSettled = grant.then(
        () => undefined,
        () => undefined,
      );
      const email = `lock-boot-${uniqueSuffix()}@example.com`;
      let boot: Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }> | undefined;
      try {
        await sleep(500); // 给 grant 时间取到锁并停在写入上
        boot = bootstrap(email).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        // grant 还没提交时，bootstrap 不能越过它：必须还在等同一把锁（没有锁就会直接建号并授予）
        expect(await Promise.race([boot, sleep(2500)])).toBe('pending');
      } finally {
        release(); // 断言失败也要放开占位事务，否则测试库关不掉
        await blocker;
        await grantSettled;
        await boot;
      }
      await grant;
      const outcome = await boot!;
      expect(outcome.ok).toBe(false);
      expect(String((outcome as { error: unknown }).error)).toContain('grant-operator');
      expect(await userExists(db, email)).toBe(false);
      // 只有 grant 自己的一条授权：新增 1 名运营、1 条审计、1 条台账，bootstrap 没有任何写入
      expect(await platformCounts(db)).toEqual({
        users: before.users,
        operators: before.operators + 1,
        audits: before.audits + 1,
        ledger: before.ledger + 1,
      });
    },
    120_000,
  );
});

describe('AC-DEP-jia3 / DEC-1143②：全库“有效运营”的判定与平台接口一致', () => {
  /** 当前全库有效运营（运营身份与账号都是 active，与平台接口准入同一口径）。 */
  async function activeOperators(): Promise<{ id: string; revision: number }[]> {
    return withPlatform(testDb().db, async (tx) =>
      rowsOf<{ id: string; revision: number }>(
        await tx.execute(sql`SELECT u.id, u.revision FROM platform_operators po
          JOIN users u ON u.id = po.user_id WHERE po.status = 'active' AND u.status = 'active'`),
      ),
    );
  }

  it('唯一运营的账号被停用后：该账号自身被拒（已停用）且零写入；换邮箱 bootstrap 可以恢复', async () => {
    const { db } = testDb();
    for (const operator of await activeOperators()) {
      await setUserStatus(
        db,
        { userId: operator.id, status: 'disabled', expectedRevision: operator.revision },
        newMeta(),
      );
    }
    const sole = await seedOperator(db, 'sole');
    const [row] = await activeOperators();
    await setUserStatus(db, { userId: sole.id, status: 'disabled', expectedRevision: row!.revision }, newMeta());
    expect(await isActivePlatformOperator(db, sole.id)).toBe(false); // 平台接口认为它无效
    expect(await activeOperators()).toEqual([]);

    const before = await platformCounts(db);
    await expect(bootstrap(sole.email!)).rejects.toThrow('已停用');
    expect(await platformCounts(db)).toEqual(before);

    const recovered = await bootstrap(`recover-${uniqueSuffix()}@example.com`);
    expect(recovered).toMatchObject({ status: 'registered', userCreated: true });
    expect(await isActivePlatformOperator(db, recovered.userId)).toBe(true);
  });
});
