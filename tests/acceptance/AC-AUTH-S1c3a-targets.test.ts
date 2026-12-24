import './support/exit-gate-enforced.js';
import { type Db, type Tx, getUser, pgErrorCode, setUserStatus, sql, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, it, expect, vi } from 'vitest';
import { runCommand } from '../../apps/api/src/commands.js';
import { holdTenant } from '../../apps/api/src/modules/auth/session-resolver.js';
import { registerAvatar } from '../../apps/api/src/modules/avatar/service.js';
import {
  saveAccountSettings,
  defaultAccountSettings,
} from '../../apps/api/src/modules/employment/exit-account-store.js';
import { applyRehireAccount } from '../../apps/api/src/modules/employment/rehire-account.js';
import { schemeCreate } from '../../apps/api/src/modules/onboarding/integration-schemes-input.js';
import { saveIntegrationScheme } from '../../apps/api/src/modules/onboarding/integration-schemes.js';
import * as users from '../../apps/api/src/modules/permission/tenant-users.js';
import { lockBoundAccount, provisionEmployeeUser } from '../../apps/api/src/modules/permission/user-provisioning.js';
import { downstreamWorld } from './AC-EXIT-downstream-support.js';
import { insertSession, member, rowsOf, stateOf, unmember } from './support/auth-s1a.js';
import { waitUntilBlocked } from './support/auth-session.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const today = '2026-10-06';
const now = new Date(today + 'T01:00:00Z');
async function setup(db: Db) {
  const w = await downstreamWorld(db, uniqueSuffix(), today);
  const { id: tenantId, timezone } = w.session.tenant;
  const target = await w.applicantAccount(w.employee.id);
  const user = (await getUser(db, target))!;
  const external = { email: user.email!, displayName: user.displayName, businessIdentity: '顾问' };
  const employee = { employeeId: w.employee.id, displayName: user.displayName, loginEmail: user.email! };
  const write = async (userId: string) => ({
    tenantId,
    userId,
    timezone,
    commandId: cmd().commandId,
    expectedRevision: 0,
    now,
    session: { userId, sessionId: await insertSession(db, userId), epoch: '0', lockNow: () => null },
  });
  return {
    w,
    tenantId,
    target,
    user,
    external,
    employee,
    actor: await write(w.session.user.id),
    owner: await write(target),
  };
}
type Write = Awaited<ReturnType<typeof setup>>['actor'];
const avatar = (tx: Tx, ctx: Write) =>
  registerAvatar(
    tx,
    { ...ctx, expectedRevision: 1 },
    { filename: 'a.png', contentType: 'image/png', byteSize: 1, sha256: '0'.repeat(64) },
  );
const raw: string[] = [];
function command(db: Db, ctx: Write, run: (tx: Tx) => Promise<unknown>) {
  return runCommand(db, ctx, {
    id: ctx.commandId,
    fingerprint: 'target',
    execute: async (tx) => {
      try {
        return { status: 200, body: await run(tx) };
      } catch (error) {
        const code = pgErrorCode(error);
        if (code) raw.push(code);
        throw error;
      }
    },
  });
}
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}
type Attempt = () => Promise<unknown>;
async function observe(run: Attempt) {
  try {
    await run();
    return 'ok';
  } catch (error) {
    return pgErrorCode(error) ?? (error as { code?: string }).code ?? String(error);
  }
}
async function race(db: Db, leader: (pause: () => Promise<void>) => Promise<unknown>, follower: Attempt) {
  raw.length = 0;
  const held = barrier(),
    release = barrier();
  const first = observe(() =>
    leader(async () => {
      held.resolve();
      await release.promise;
    }),
  );
  expect(await Promise.race([held.promise, first])).toBeUndefined();
  const second = observe(follower);
  const waiting = await waitUntilBlocked(db, 1, 1500);
  release.resolve();
  const results = await Promise.all([first, second]);
  expect([...raw, ...results]).not.toContain('40P01');
  expect(waiting, results.join('/')).toBe(true);
  return results;
}

describe.skipIf(testDbMode() !== 'pg')('目标锁（真 PG，PGlite 跳过）', () => {
  it.each(['重聘', '外部登记', '首次入职', '停用', '本人'])('A5 重聘与%s竞争同一账号', async (kind) => {
    const { db } = database();
    const { w, actor, owner, target, external, employee, user } = await setup(db);
    const other = { ...actor, commandId: cmd().commandId };
    const another = kind === '首次入职' ? (await w.session.employee('未绑定')).id : '';
    const first = kind === '本人' ? owner : actor;
    const lead = (pause: () => Promise<void>) =>
      command(db, first, async (tx) => {
        await lockBoundAccount(tx, target, first);
        // 首次返回即排斥 SHARE，但与 KEY SHARE 相容，不能靠后续 UPDATE 升锁。
        let keyShare = false;
        await expect(
          db.transaction(async (peer) => {
            await peer.execute(sql`SELECT id FROM users WHERE id=${target} FOR KEY SHARE NOWAIT`);
            keyShare = true;
            await peer.execute(sql`SELECT id FROM users WHERE id=${target} FOR SHARE NOWAIT`);
          }),
        ).rejects.toSatisfy((e: unknown) => pgErrorCode(e) === '55P03');
        expect(keyShare).toBe(true);
        await pause();
        return { target };
      });
    const follow = () =>
      kind === '停用'
        ? setUserStatus(db, { userId: target, status: 'disabled', expectedRevision: user.revision }, cmd())
        : command(db, other, async (tx) => {
            if (kind === '外部登记') return users.registerExternalUser(tx, other, external);
            if (kind === '首次入职') return provisionEmployeeUser(tx, other, { ...employee, employeeId: another });
            await lockBoundAccount(tx, target, other);
            return { target };
          });
    expect(await race(db, lead, follow)).toEqual(['ok', ['外部登记', '首次入职'].includes(kind) ? 'CONFLICT' : 'ok']);
  });

  for (const kind of ['离职设置', '引用自己的集成方案'])
    it.each(['本人', '重聘'])('A10 本人保存' + kind + '与重聘交错，%s先行', async (first) => {
      const { db } = database();
      const { w, actor, owner, tenantId, target } = await setup(db);
      const email = 'new-' + uniqueSuffix() + '@example.com';
      await w.sqlRows(sql`INSERT INTO personnel_employee_versions
      (tenant_id,employee_id,revision,command_id,created_by,name,email)
    SELECT e.tenant_id,e.id,COALESCE(max(v.revision),0)+1,${cmd().commandId},${actor.userId},e.name,${email}
    FROM employment_employees e
    LEFT JOIN personnel_employee_versions v ON v.tenant_id=e.tenant_id AND v.employee_id=e.id
    WHERE e.id=${w.employee.id} GROUP BY e.tenant_id,e.id,e.name`);
      const [record] = await w.sqlRows<{ id: string }>(sql`SELECT record_id AS id FROM employment_timeline
    WHERE employee_id=${w.employee.id} ORDER BY start_date DESC LIMIT 1`);
      await withTenant(db, tenantId, (tx) =>
        tx.execute(sql`INSERT INTO exit_account_settings(tenant_id)
    VALUES(${tenantId}) ON CONFLICT DO NOTHING`),
      );
      const save = (pause?: () => Promise<void>) =>
        command(db, owner, async (tx) => {
          if (kind === '离职设置') await saveAccountSettings(tx, owner, defaultAccountSettings);
          else {
            const orgIds = [w.from.id];
            const input = schemeCreate.parse({ orgIds, failureRecipientId: target, name: { 'zh-CN': '融入' } });
            await saveIntegrationScheme(
              tx,
              owner,
              { orgIds, personIds: [], all: false, hasDataPermission: true },
              { input },
            );
          }
          await pause?.();
          return { kind };
        });
      const rehire = (pause?: () => Promise<void>) =>
        command(db, actor, async (tx) => {
          await applyRehireAccount(tx, actor, {
            employeeId: w.employee.id,
            recordId: record!.id,
            kind: 'rehire',
            effectiveDate: today,
            lastWorkDate: null,
            employeeStatus: 3,
          });
          await pause?.();
          return { target };
        });
      expect(first === '本人' ? await race(db, save, rehire) : await race(db, rehire, save)).toEqual(['ok', 'ok']);
      expect((await getUser(db, target))?.email).toBe(email);
    });

  for (const kind of ['登记', '恢复']) {
    it.each(['头像', '成员'])('A10 补 ' + kind + ' × 头像，%s先取锁', async (first) => {
      const { db } = database();
      const { tenantId, actor, owner, employee, external, target } = await setup(db);
      const restore = kind === '恢复';
      const enter = barrier(),
        resume = barrier();
      const provision = users.provisionAccount;
      // 恢复已读到 revoked，平台重授后本人已可提交头像，再让恢复取得账号锁，重现两条真实路径。
      if (restore) {
        const [current] = await withTenant(db, tenantId, async (tx) =>
          rowsOf<{ revision: number }>(
            await tx.execute(sql`SELECT revision FROM tenant_memberships WHERE user_id=${target}`),
          ),
        );
        const revoked = await unmember(db, tenantId, target, current!.revision);
        vi.spyOn(users, 'provisionAccount').mockImplementationOnce(async (...args) => {
          enter.resolve();
          await resume.promise;
          return provision(...args);
        });
        const pending = command(db, actor, (tx) => provisionEmployeeUser(tx, actor, employee));
        await Promise.race([enter.promise, pending]);
        await member(db, tenantId, target, revoked.revision);
        const update = () => pending;
        const picture = (pause?: () => Promise<void>) =>
          command(db, owner, async (tx) => {
            const value = await avatar(tx, owner);
            await pause?.();
            return value;
          });
        try {
          if (first === '头像') {
            expect(
              await race(db, picture, () => {
                resume.resolve();
                return update();
              }),
            ).toEqual(['ok', 'ok']);
          } else {
            // 暂停恢复的成员更新，在同一事务里保留原锁。
            const save = users.updateMembership;
            const done = barrier(),
              release = barrier();
            vi.spyOn(users, 'updateMembership').mockImplementationOnce(async (...args) => {
              const row = await save(...args);
              done.resolve();
              await release.promise;
              return row;
            });
            resume.resolve();
            await Promise.race([done.promise, pending]);
            const result = await race(
              db,
              async (pause) => {
                await pause();
                release.resolve();
                await pending;
              },
              picture,
            );
            expect(result).toEqual(['ok', 'ok']);
          }
        } finally {
          resume.resolve();
          vi.restoreAllMocks();
        }
      } else {
        const registration = (pause?: () => Promise<void>) =>
          command(db, actor, async (tx) => {
            if (pause) {
              await holdTenant(tx, actor, undefined, external.email);
              await pause();
            }
            return users.registerExternalUser(tx, actor, external);
          });
        const picture = (pause?: () => Promise<void>) =>
          command(db, owner, async (tx) => {
            const value = await avatar(tx, owner);
            await pause?.();
            return value;
          });
        const results =
          first === '头像' ? await race(db, picture, registration) : await race(db, registration, picture);
        expect(results.sort()).toEqual(['CONFLICT', 'ok']);
      }
      const rows = await withTenant(db, tenantId, (tx) =>
        tx.execute(sql`SELECT status FROM tenant_memberships WHERE user_id=${target}`),
      );
      expect(rowsOf(rows)).toEqual([{ status: 'active' }]);
      expect((await stateOf(db, target))?.usable).toBe(1);
    });
  }
});
