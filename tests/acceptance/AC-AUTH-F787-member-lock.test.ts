import './support/exit-gate-enforced.js';
import { type Db, type Tx, getUser, pgErrorCode, sql, withTenant } from '@italent/db';
import { addDays } from '@italent/domain';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { AppError } from '../../apps/api/src/errors.js';
import { registerExternalUser } from '../../apps/api/src/modules/permission/tenant-users.js';
import { lockBoundAccount, provisionEmployeeUser } from '../../apps/api/src/modules/permission/user-provisioning.js';
import { downstreamWorld } from './AC-EXIT-downstream-support.js';
import { member, newUser, rowsOf, stateOf, unmember } from './support/auth-s1a.js';
import { plantSession, SAME_ORIGIN, sessionApp } from './support/auth-session.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const today = '2026-10-06';
const now = new Date(today + 'T01:00:00Z');

async function fixture(db: Db, bound: boolean, missing = false) {
  const w = await downstreamWorld(db, uniqueSuffix(), today);
  const tenantId = w.session.tenant.id;
  const userId = w.session.user.id;
  const target = bound ? await w.applicantAccount(w.employee.id) : (await newUser(db)).id;
  const account = (await getUser(db, target))!;
  const membership = () =>
    w.sqlRows<{ status: string; revision: number }>(
      sql`SELECT status,revision FROM tenant_memberships WHERE user_id=${target}`,
    );
  if (!bound && !missing) await member(db, tenantId, target);
  const revision = missing ? 0 : (await unmember(db, tenantId, target, (await membership())[0]!.revision)).revision;
  expect(await membership()).toEqual(missing ? [] : [{ status: 'revoked', revision }]);
  const check = async () => {
    expect(await membership()).toEqual([{ status: 'active', revision: revision + 1 }]);
    expect((await stateOf(db, target))?.usable).toBe(1);
  };
  return { w, tenantId, userId, target, account, check };
}

async function backend(tx: Tx) {
  return rowsOf<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`))[0]!.pid;
}

// 仅接受被指定事务阻塞的 auth_hold_tenant。行锁通常不展示在 pg_locks，用等待者的 tuple 和事务号定位。
async function observe(db: Db, holder: number, completion: Promise<unknown>) {
  let done = false;
  void completion.then(
    () => (done = true),
    () => (done = true),
  );
  const deadline = performance.now() + 8000;
  while (!done && performance.now() < deadline) {
    const [wait] = rowsOf<{ member: boolean }>(
      await db.execute(sql`SELECT EXISTS (
        SELECT FROM pg_locks t WHERE t.pid=a.pid AND t.locktype='tuple'
          AND t.relation='tenant_memberships'::regclass AND t.granted
      ) AS member FROM pg_stat_activity a
      JOIN pg_locks w ON w.pid=a.pid AND NOT w.granted AND w.locktype='transactionid'
      JOIN pg_locks h ON h.transactionid=w.transactionid AND h.granted AND h.pid=${holder}
      WHERE a.datname=current_database() AND ${holder}::int=ANY(pg_blocking_pids(a.pid))
        AND a.query ILIKE '%auth_hold_tenant%'`),
    );
    if (wait) return wait.member ? '等待成员行' : '等待其他行';
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return done ? '已结束' : '未观察到';
}

describe.skipIf(testDbMode() !== 'pg')('DEC-1527 成员行锁（真 PG）', () => {
  it('U1 继任运行外键未提交时，带会话的直接重聘已提交并恢复成员', async () => {
    const { db } = database();
    const { w, tenantId, userId, target, account, check } = await fixture(db, true);
    await w.directLeave(addDays(today, -2), { exitTypeCode: 'voluntary' });
    await w.runScheduler(addDays(today, -1) + 'T01:00:00Z');
    const employee = await w.session.getEmployee(w.employee.id);
    await w.sqlRows(sql`INSERT INTO personnel_employee_versions
      (tenant_id,employee_id,revision,command_id,created_by,name,email)
      SELECT e.tenant_id,e.id,coalesce(max(v.revision),0)+1,${cmd().commandId},${userId},e.name,${account.email}
      FROM employment_employees e LEFT JOIN personnel_employee_versions v
      ON v.tenant_id=e.tenant_id AND v.employee_id=e.id WHERE e.id=${employee.id}
      GROUP BY e.tenant_id,e.id,e.name`);
    const { app, name } = await sessionApp(db, { clock: { now: now.getTime() } });
    const { token } = await plantSession(db, userId, { createdAt: now.getTime() });
    const key = cmd().commandId;
    let response!: Promise<Response>;
    const outcome = await withTenant(db, tenantId, async (tx) => {
      const pid = await backend(tx);
      await tx.execute(sql`INSERT INTO succession_calc_runs
        (tenant_id,kind,trigger,idempotency_key,request_hash,principal_user_id,owner_user_id,command_id,business_date)
        VALUES (${tenantId},'position_risk','manual',${key},'synthetic',${target},${target},${key},${today})`);
      // 同一行允许 NO KEY UPDATE、拒绝 UPDATE，确认外键已取得 KEY SHARE。
      const held = await db.execute(sql`SELECT granted FROM pg_locks WHERE pid=${pid}
        AND relation='tenant_memberships'::regclass AND mode='RowShareLock'`);
      expect(rowsOf(held)).toEqual([{ granted: true }]);
      let compatible = false;
      await expect(
        withTenant(db, tenantId, async (peer) => {
          const row = sql`SELECT id FROM tenant_memberships WHERE user_id=${target} AND status='revoked'`;
          expect(rowsOf(await peer.execute(sql`${row} FOR NO KEY UPDATE NOWAIT`))).toHaveLength(1);
          compatible = true;
          await peer.execute(sql`${row} FOR UPDATE NOWAIT`);
        }),
      ).rejects.toSatisfy((e: unknown) => pgErrorCode(e) === '55P03');
      expect(compatible).toBe(true);
      response = Promise.resolve(
        app.request('/api/tenant/employment/employees/' + employee.id + '/businesses', {
          method: 'POST',
          headers: {
            ...SAME_ORIGIN,
            cookie: name + '=' + token,
            'x-tenant-id': tenantId,
            'content-type': 'application/json',
            'if-match': '"' + employee.revision + '"',
            'idempotency-key': cmd().commandId,
          },
          body: JSON.stringify({
            kind: 'rehire',
            mode: 'direct',
            effectiveDate: today,
            fields: { departmentId: w.from.id },
          }),
        }),
      );
      const result = await observe(db, pid, response);
      if (result === '已结束') {
        const res = await response;
        expect(res.status, await res.clone().text()).toBe(201);
        await check();
      }
      return result;
    });
    const res = await response;
    expect(res.status, await res.text()).toBe(201);
    expect(await w.sqlRows(sql`SELECT principal_user_id FROM succession_calc_runs WHERE command_id=${key}`)).toEqual([
      { principal_user_id: target },
    ]);
    await check();
    expect(outcome).toBe('已结束');
  });

  for (const [a, b, missing] of [
    ['开通', '开通', true],
    ['开通', '开通', false],
    ['恢复', '恢复', false],
    ['开通', '恢复', false],
  ] as const) {
    it.each([true, false])('U2 ' + a + ' × ' + b + '，无原成员=' + missing + '，甲先=%s', async (forward) => {
      const { db } = database();
      const bound = b === '恢复';
      const { w, tenantId, userId, target, account, check } = await fixture(db, bound, missing);
      const makeWrite = async () => ({
        tenantId,
        userId,
        now,
        commandId: cmd().commandId,
        session: {
          userId,
          sessionId: (await plantSession(db, userId, { createdAt: now.getTime() })).id,
          epoch: '0',
          lockNow: () => now.toISOString(),
        },
      });
      const actors = [await makeWrite(), await makeWrite()];
      const run = async (tx: Tx, index: number) => {
        const ctx = actors[index]!;
        if ([a, b][index] === '开通') {
          await registerExternalUser(tx, ctx, {
            email: account.email!,
            displayName: account.displayName,
            businessIdentity: '顾问',
          });
        } else {
          await lockBoundAccount(tx, target, ctx);
          await provisionEmployeeUser(tx, ctx, {
            employeeId: w.employee.id,
            displayName: account.displayName,
            accountRequired: true,
          });
        }
      };
      const result = (error: unknown) => {
        if (error instanceof AppError && error.code === 'CONFLICT') return (error.details as { reason: string }).reason;
        throw error;
      };
      let second!: Promise<string>;
      let waiting = '';
      const first = await withTenant(db, tenantId, async (tx) => {
        const pid = await backend(tx);
        try {
          await run(tx, forward ? 0 : 1);
        } finally {
          // 已绑定时外部登记会被拒绝。在抛错回滚前保留真实入口取得的锁，观察恢复是否等待。
          second = withTenant(db, tenantId, (peer) => run(peer, forward ? 1 : 0)).then(() => 'ok', result);
          waiting = await observe(db, pid, second);
        }
      }).then(() => 'ok', result);
      const outcomes = [first, await second];
      const conflict = 'ACCOUNT_BOUND_TO_OTHER_PERSON';
      const mixed = forward ? [conflict, 'ok'] : ['ok', conflict];
      // 0277 在初读无成员、等到 state 后发现成员已出现时直接返回 conflict。
      const later = missing ? 'BUSY' : 'USER_ALREADY_MEMBER';
      expect(outcomes).toEqual(a !== b ? mixed : ['ok', bound ? 'ok' : later]);
      expect(waiting).toBe(!missing && !bound ? '等待成员行' : '等待其他行');
      await check();
    });
  }
});
