import './support/exit-gate-enforced.js';
import { type Db, getUser, setUserStatus, sql, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, it, expect, vi } from 'vitest';
import { runCommand } from '../../apps/api/src/commands.js';
import {
  defaultAccountSettings,
  readAccountSettings,
  saveAccountSettings,
} from '../../apps/api/src/modules/employment/exit-account-store.js';
import * as worker from '../../apps/api/src/modules/employment/exit-account-worker.js';
import { applyRehireAccount } from '../../apps/api/src/modules/employment/rehire-account.js';
import { downstreamWorld } from './AC-EXIT-downstream-support.js';
import { insertSession, rowsOf } from './support/auth-s1a.js';
import { waitUntilBlocked } from './support/auth-session.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const today = '2026-10-06';
const now = new Date(today + 'T01:00:00Z');
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

async function setup(db: Db, kind: string) {
  const w = await downstreamWorld(db, uniqueSuffix(), today);
  const { id: tenantId, timezone } = w.session.tenant;
  const target = await w.applicantAccount(w.employee.id);
  if (kind === 'worker') {
    const pending = vi.spyOn(worker, 'drainExitAccounts').mockResolvedValue();
    try {
      await w.directLeave('2026-10-04', { exitTypeCode: 'voluntary' });
      await w.runScheduler('2026-10-05T01:00:00Z');
    } finally {
      pending.mockRestore();
    }
  }
  const account = (await getUser(db, target))!;
  expect(account.status).toBe('active');
  const write = async (userId: string) => ({
    tenantId,
    userId,
    timezone,
    now,
    commandId: cmd().commandId,
    expectedRevision: 0,
    session: { userId, sessionId: await insertSession(db, userId), epoch: '0', lockNow: () => null },
  });
  const actor = await write(w.session.user.id);
  const owner = await write(target);
  const email = 'changed-' + uniqueSuffix() + '@example.com';
  if (kind === '重聘')
    await w.sqlRows(sql`INSERT INTO personnel_employee_versions
      (tenant_id,employee_id,revision,command_id,created_by,name,email)
    SELECT e.tenant_id,e.id,COALESCE(max(v.revision),0)+1,${cmd().commandId},${actor.userId},e.name,${email}
    FROM employment_employees e
    LEFT JOIN personnel_employee_versions v ON v.tenant_id=e.tenant_id AND v.employee_id=e.id
    WHERE e.id=${w.employee.id} GROUP BY e.tenant_id,e.id,e.name`);
  const [record] = await w.sqlRows<{ id: string }>(sql`SELECT record_id AS id FROM employment_timeline
    WHERE employee_id=${w.employee.id} ORDER BY start_date DESC LIMIT 1`);
  const read = () => withTenant(db, tenantId, (tx) => readAccountSettings(tx, tenantId));
  const audits = () => w.sqlRows(sql`SELECT id FROM audit_events WHERE action='employment.exit_account.settings'`);
  expect(await w.sqlRows(sql`SELECT tenant_id FROM exit_account_settings`)).toEqual([]);
  expect(await read()).toEqual(defaultAccountSettings);
  return { w, actor, owner, target, account, tenantId, record: record!, email, read, audits };
}

describe.skipIf(testDbMode() !== 'pg')('DEC-1476 无设置行时本人首次保存（真 PG，PGlite 跳过）', () => {
  for (const kind of ['平台停用', '重聘', 'worker']) {
    it.each([true, false])(kind + ' × 本人，保存先行=%s', async (saveFirst) => {
      const { db } = database();
      const { w, actor, owner, target, account, tenantId, record, email, read, audits } = await setup(db, kind);
      const held = barrier(),
        resume = barrier();
      const pause = async () => {
        held.resolve();
        await resume.promise;
      };
      const save = () =>
        runCommand(db, owner, {
          id: owner.commandId,
          fingerprint: 'first-save',
          execute: async (tx) => {
            const value = await saveAccountSettings(tx, owner, defaultAccountSettings);
            if (saveFirst) await pause();
            return { status: 200, body: value };
          },
        });
      const platform: Db = Object.create(db);
      platform.transaction = (fn, config) =>
        db.transaction(async (tx) => {
          const result = await fn(tx);
          // 只在停用已落地但未提交的那笔事务停靠，排除 worker 在途的只读发现事务。
          if (
            !saveFirst &&
            rowsOf(
              await tx.execute(sql`SELECT pid FROM pg_locks WHERE pid=pg_backend_pid()
              AND relation='users'::regclass AND mode='RowExclusiveLock'`),
            ).length
          )
            await pause();
          return result;
        }, config);
      const change = async () => {
        if (kind === 'worker') return worker.drainExitAccounts(platform, tenantId, now);
        if (kind === '平台停用')
          return setUserStatus(
            platform,
            { userId: target, status: 'disabled', expectedRevision: account.revision },
            cmd(),
          );
        return runCommand(db, actor, {
          id: actor.commandId,
          fingerprint: 'rehire',
          execute: async (tx) => {
            await applyRehireAccount(tx, actor, {
              employeeId: w.employee.id,
              recordId: record.id,
              kind: 'rehire',
              effectiveDate: today,
              lastWorkDate: null,
              employeeStatus: 3,
            });
            if (!saveFirst) await pause();
            return { status: 200, body: { target } };
          },
        });
      };
      const first = saveFirst ? save() : change();
      expect(await Promise.race([held.promise, first])).toBeUndefined();
      const second = saveFirst ? change() : save();
      const results = Promise.allSettled(saveFirst ? [first, second] : [second, first]);
      const blocked = await waitUntilBlocked(db, 1, 2000)
        .then(async (waiting) => {
          if (!waiting) return false;
          return (
            rowsOf(
              await db.execute(sql`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
          AND wait_event_type='Lock' AND query ILIKE '%exit_account_settings%'`),
            ).length === 1
          );
        })
        .finally(resume.resolve);
      const [saved, changed] = await results;
      expect(blocked).toBe(true);
      expect(changed.status).toBe('fulfilled');
      const rejected = !saveFirst && kind !== '重聘';
      if (rejected) expect(saved).toMatchObject({ status: 'rejected', reason: { code: 'UNAUTHENTICATED' } });
      else expect(saved).toMatchObject({ status: 'fulfilled', value: { status: 200 } });
      expect(await getUser(db, target)).toMatchObject(kind === '重聘' ? { email } : { status: 'disabled' });
      expect(await read()).toEqual({ ...defaultAccountSettings, revision: rejected ? 0 : 1 });
      expect(await audits()).toHaveLength(rejected ? 0 : 1);
      expect(await w.sqlRows(sql`SELECT tenant_id FROM exit_account_settings`)).toHaveLength(1);
    });
  }
});
