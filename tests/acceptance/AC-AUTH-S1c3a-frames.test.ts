import { afterTransactionCommit, sql, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { it, expect } from 'vitest';
import { holdTenant, lockMemberUsers, recheckTenant } from '../../apps/api/src/modules/auth/session-resolver.js';
import { insertSession, newTenant, newUser, member, rowsOf } from './support/auth-s1a.js';

const database = useTestDb();

it.runIf(testDbMode() === 'pg')(
  'DEC-1476 保存点登记贯通父子帧，其他事务及提交后任务不继承（真 PG，PGlite 跳过）',
  async () => {
    const { db } = database();
    const { id: tenantId } = await newTenant(db);
    const { id: userId } = await newUser(db);
    await member(db, tenantId, userId);
    const session = { userId, sessionId: await insertSession(db, userId), epoch: '0', lockNow: () => null };
    let after: unknown = '未执行';
    await withTenant(db, tenantId, async (tx) => {
      await tx.transaction((child) => recheckTenant(child, { userId, session }));
      await tx.transaction((child) => child.transaction((inner) => lockMemberUsers(inner, { userId })));
      const skipped = await db.transaction((peer) =>
        peer.execute(sql`SELECT id FROM users WHERE id=${userId} FOR UPDATE SKIP LOCKED`),
      );
      expect(rowsOf(skipped)).toEqual([]);
      expect(await holdTenant(tx, { userId })).toBeNull();
      expect(await withTenant(db, tenantId, (other) => holdTenant(other, { userId }))).toBeUndefined();
      afterTransactionCommit(tx, 'check-frame', async (root) => {
        after = await withTenant(root, tenantId, (other) => holdTenant(other, { userId }));
      });
    });
    expect(after).toBeUndefined();
  },
);
