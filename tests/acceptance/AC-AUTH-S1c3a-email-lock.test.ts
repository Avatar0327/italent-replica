import { sql, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { provisionEmployeeUser } from '../../apps/api/src/modules/permission/user-provisioning.js';
import { downstreamWorld } from './AC-EXIT-downstream-support.js';
import { insertSession, member, newUser, rowsOf, stateOf } from './support/auth-s1a.js';
import { waitUntilBlocked } from './support/auth-session.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

const database = useTestDb();
describe.skipIf(testDbMode() !== 'pg')('DEC-1476 同邮箱绑定（真 PG，PGlite 跳过）', () => {
  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])('已有成员=%s，会话命令先行=%s', async (existing, interactiveFirst) => {
    const { db } = database();
    const w = await downstreamWorld(db, uniqueSuffix(), '2026-10-06');
    const tenantId = w.session.tenant.id;
    const userId = w.session.user.id;
    const target = await newUser(db);
    if (existing) await member(db, tenantId, target.id);
    const sessionId = await insertSession(db, userId);
    const session = { userId, sessionId, epoch: '0', lockNow: () => null };
    const leader = await w.session.employee('先建档');
    const second = await w.session.employee('后建档');
    const held = barrier();
    const resume = barrier();
    const provision = (first: boolean) =>
      withTenant(db, tenantId, async (tx) => {
        const write = {
          tenantId,
          userId,
          commandId: cmd().commandId,
          now: new Date(),
          ...(interactiveFirst === first ? { session } : {}),
        };
        const result = await provisionEmployeeUser(tx, write, {
          employeeId: first ? leader.id : second.id,
          displayName: target.displayName,
          loginEmail: first ? '  ' + target.email!.toUpperCase() + ' ' : target.email!,
        });
        if (first) {
          held.resolve();
          await resume.promise;
        }
        return result;
      });
    const one = provision(true);
    await Promise.race([held.promise, one]);
    const two = provision(false);
    const settled = Promise.allSettled([one, two]);
    const locks = await (async () => {
      expect(await waitUntilBlocked(db, 1, 3000)).toBe(true);
      return rowsOf(
        await db.execute(sql`SELECT locktype FROM pg_locks,
        (SELECT hashtextextended(${tenantId}::uuid::text || ':person-link-email:' || ${target.email},0) AS k) expected
        WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND NOT granted AND classid=(k>>32)::int::oid AND objid=(k & 4294967295)::oid`),
      );
    })().finally(resume.resolve);
    expect(await settled).toMatchObject([
      { status: 'fulfilled', value: { userId: target.id } },
      { status: 'rejected', reason: { code: 'CONFLICT', details: { reason: 'ACCOUNT_BOUND_TO_OTHER_PERSON' } } },
    ]);
    expect(locks).toEqual([{ locktype: 'advisory' }]);
    const membership = await withTenant(db, tenantId, (tx) =>
      tx.execute(sql`SELECT m.status,l.employee_id
      FROM tenant_memberships m JOIN permission_user_person_links l USING (tenant_id,user_id)
      WHERE m.user_id=${target.id}`),
    );
    expect(rowsOf(membership)).toEqual([{ status: 'active', employee_id: leader.id }]);
    expect((await stateOf(db, target.id))?.usable).toBe(1);
  });
});
