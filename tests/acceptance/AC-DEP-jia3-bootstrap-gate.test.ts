/**
 * 甲-3 第 2 轮 P2-1（越权，DEC-1143②）：bootstrap-operator 只能在全库还没有任何有效平台运营时成功。
 * 已有运营时换邮箱重跑、同邮箱重复、两个邮箱并发，被拒的一方必须零写入（账号、运营身份、审计、命令台账都不变）。
 * 本文件的用例按顺序共用一个全新库：前面的用例留下的运营身份就是后面用例的前置状态；PGlite 与 PG 都跑。
 */
import { isActivePlatformOperator, revokePlatformOperator, setUserStatus } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { bootstrapOperator } from '../../apps/api/src/ops/bootstrap-operator.js';
import { platformCounts, userExists } from './support/jia3-deploy.js';
import { newUser } from './support/platform-api.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const newMeta = () => ({ actorUserId: null, commandId: `gate-${uniqueSuffix()}` });
const bootstrap = (email: string, displayName = '首位运营') =>
  bootstrapOperator(testDb().db, { email, displayName, createAccount: true }, newMeta);

describe('AC-DEP-jia3 / DEC-1143②：bootstrap 的全库首次门禁', () => {
  const first = `gate-a-${uniqueSuffix()}@example.com`;
  const second = `gate-b-${uniqueSuffix()}@example.com`;

  it('空库上两个不同邮箱同时 bootstrap：只有一个成功，被拒的一方不建号、不授权、不记审计', async () => {
    const { db } = testDb();
    const before = await platformCounts(db);
    expect(before.operators).toBe(0);
    const settled = await Promise.allSettled([bootstrap(first), bootstrap(second)]);
    const won = settled.filter((r) => r.status === 'fulfilled');
    const lost = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(String(lost[0]!.reason)).toContain('grant-operator');
    const after = await platformCounts(db);
    // 胜者：建号 + 授予各一条命令（台账 +2、审计 +2）；败者：整笔没有任何写入
    expect(after).toEqual({
      users: before.users + 1,
      operators: 1,
      audits: before.audits + 2,
      ledger: before.ledger + 2,
    });
    const winner = won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof bootstrap>>>;
    const loserEmail = winner.value.email === first ? second : first;
    expect(await userExists(db, loserEmail)).toBe(false);
    expect(await isActivePlatformOperator(db, winner.value.userId)).toBe(true);
  });

  it('已有有效运营时换邮箱重跑：拒绝，提示改用 grant-operator，数据一行不动', async () => {
    const { db } = testDb();
    const other = `gate-c-${uniqueSuffix()}@example.com`;
    const before = await platformCounts(db);
    await expect(bootstrap(other)).rejects.toThrow('grant-operator');
    expect(await platformCounts(db)).toEqual(before);
    expect(await userExists(db, other)).toBe(false);
  });

  it('已有有效运营时同邮箱重复：拒绝，保留“已登记”提示，数据一行不动', async () => {
    const { db } = testDb();
    const before = await platformCounts(db);
    const winnerEmail = (await userExists(db, first)) ? first : second;
    await expect(bootstrap(winnerEmail.toUpperCase())).rejects.toThrow('已登记');
    expect(await platformCounts(db)).toEqual(before);
  });

  it('全部运营被撤销后：停用账号仍被拒绝（零写入）；其余账号可再次 bootstrap，撤销过的同邮箱也可重新登记', async () => {
    const { db } = testDb();
    const winnerEmail = (await userExists(db, first)) ? first : second;
    const gone = await bootstrapOperator(db, { email: winnerEmail, createAccount: false }, newMeta);
    expect(gone.status).toBe('already-registered'); // grant-operator 口径对已登记账号仍是幂等的
    await revokePlatformOperator(db, { userId: gone.userId, expectedRevision: 1 }, newMeta());
    expect(await isActivePlatformOperator(db, gone.userId)).toBe(false);

    const disabled = await newUser(db, 'gate-disabled');
    await setUserStatus(
      db,
      { userId: disabled.id, status: 'disabled', expectedRevision: disabled.revision },
      newMeta(),
    );
    const before = await platformCounts(db);
    await expect(bootstrap(disabled.email!)).rejects.toThrow('已停用');
    expect(await platformCounts(db)).toEqual(before);

    const again = await bootstrap(winnerEmail);
    expect(again).toMatchObject({ status: 'registered', userId: gone.userId, userCreated: false });
    expect(await isActivePlatformOperator(db, gone.userId)).toBe(true);
  });
});
