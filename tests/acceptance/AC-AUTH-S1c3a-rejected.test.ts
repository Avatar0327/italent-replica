import { sql, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { downstreamWorld } from './AC-EXIT-downstream-support.js';
import { insertSession, newUser, rowsOf } from './support/auth-s1a.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();

describe.skipIf(testDbMode() !== 'pg')('DEC-1476 失效会话不碰目标（真 PG，PGlite 跳过）', () => {
  it.each(['绑定账号', '邮箱', '未绑定账号'])('%s：先拒绝，既不等目标状态行也不留下锁', async (kind) => {
    const { db } = database();
    const w = await downstreamWorld(db, uniqueSuffix(), '2026-10-06');
    const tenantId = w.session.tenant.id;
    const actor = w.session.user.id;
    const other = await newUser(db);
    const target = kind === '绑定账号' ? await w.applicantAccount(w.employee.id) : other.id;
    const sessionId = await insertSession(db, actor, { revokedAt: new Date(), reason: 'logout' });
    const update = kind === '邮箱' ? null : target;
    const email = kind === '邮箱' ? other.email : null;
    await withTenant(db, tenantId, async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout='400ms'`);
      const check = async () => {
        const result = await tx.execute(sql`SELECT current_user AS role, outcome, account_id
          FROM auth_hold_tenant(${sessionId}, 0, NULL, ${update}, ${email})`);
        expect(rowsOf(result)).toEqual([{ role: 'app_user', outcome: 'unauthenticated', account_id: null }]);
      };
      await db.transaction(async (peer) => {
        await peer.execute(sql`SELECT user_id FROM auth_account_state WHERE user_id=${target} FOR UPDATE`);
        await check();
      });
      await check();
      // 受限函数已返回，外层事务仍开着。另一连接必须能取得所有相关行的排他锁。
      await db.transaction(async (peer) => {
        await peer.execute(sql`SELECT id FROM tenants WHERE id=${tenantId} FOR UPDATE NOWAIT`);
        await peer.execute(sql`SELECT id FROM users WHERE id IN (${actor},${target}) FOR UPDATE NOWAIT`);
        await peer.execute(sql`SELECT user_id FROM auth_account_state
          WHERE user_id IN (${actor},${target}) FOR UPDATE NOWAIT`);
        await peer.execute(sql`SELECT id FROM auth_sessions WHERE id=${sessionId} FOR UPDATE NOWAIT`);
      });
      await withTenant(db, tenantId, (peer) =>
        peer.execute(sql`SELECT id FROM tenant_memberships
        WHERE user_id=${target} FOR UPDATE NOWAIT`),
      );
    });
  });
});
