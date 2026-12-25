import { pgErrorCode, sql, withTenant, type Db } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as notifications from '../../apps/api/src/modules/approval/notifications.js';
import * as records from '../../apps/api/src/modules/esign/records.js';
import * as access from '../../apps/api/src/modules/esign/record-access.js';
import * as binding from '../../apps/api/src/modules/permission/user-provisioning.js';
import { loginEmailOf } from './AC-EMP-support.js';
import { ok, taskFixture } from './AC-ESIGN-F505-s3-support.js';
import { OF_NOW } from './AC-OF-BE14a-support.js';
import { fullSocial, syncWorld } from './AC-OF-BE14b2-support.js';
import { member, newUser, rowsOf } from './support/auth-s1a.js';
import { plantSession, SAME_ORIGIN, sessionApp } from './support/auth-session.js';
import { settledOrBlocked, withRelease } from './support/pg-interleave.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
afterEach(() => {
  vi.restoreAllMocks();
});

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(mode: 'switch' | 'reuse' | 'unlinked' | 'empty' | 'records' = 'switch', paired = false) {
  const { db } = database();
  const codes: string[] = [];
  const observed: Db = Object.create(db);
  observed.transaction = (fn, config) =>
    db.transaction(fn, config).catch((error: unknown) => {
      const code = pgErrorCode(error);
      if (code) codes.push(code);
      throw error;
    });
  const w = await syncWorld(db, uniqueSuffix());
  const tenantId = w.tenant.id;
  const x = await newUser(db);
  await member(db, tenantId, x.id);
  await w.timing({ enabled: false });
  const intern = await w.internEmployee('合成实习生');
  const draft = await fullSocial(w, { personalEmail: mode === 'reuse' ? loginEmailOf(intern.id) : x.email });
  if (mode !== 'unlinked')
    await ok(
      await w.request('POST', `/${draft.id}/link-employee`, {
        ifMatch: draft.revision,
        body: { employeeId: intern.id },
      }),
    );
  const accepted = await w.accepted(await w.get(draft.id));
  expect(accepted.pendingEntryBusinessId).toBeNull();
  const clock = { now: OF_NOW.getTime() };
  const { app, name } = await sessionApp(observed, { clock });
  const caller = async (userId: string) => {
    const { token } = await plantSession(db, userId, { createdAt: clock.now });
    return async (path: string, body: object, rev = 0, key = uniqueSuffix()) =>
      app.request('/api/tenant/' + path, {
        method: 'POST',
        headers: {
          ...SAME_ORIGIN,
          cookie: name + '=' + token,
          'x-tenant-id': tenantId,
          'content-type': 'application/json',
          'if-match': '"' + rev + '"',
          'idempotency-key': key,
        },
        body: JSON.stringify(body),
      });
  };
  const hr = await caller(w.user.id);
  const account = await caller(x.id);
  const tasks = taskFixture(db, tenantId, w.user.id);
  const path = 'offers/' + accepted.id;
  async function initiate() {
    const template = await ok<{ id: string }>(
      await hr('esign/templates', {
        code: uniqueSuffix(),
        name: '合成录用模板',
        body: '合成签署正文',
      }),
      201,
    );
    const { taskId } = await ok<{ taskId: string }>(
      await hr(path + '/esign-tasks', { templateIds: [template.id] }, accepted.revision),
      201,
    );
    const task = await tasks.read(taskId);
    expect(task).toMatchObject({ status: 'signing', employeeId: intern.id, offerId: accepted.id });
    return task;
  }
  const task = mode === 'unlinked' || mode === 'empty' ? undefined : await initiate();
  const pair = [];
  if (paired) {
    const other = await fullSocial(w, { personalEmail: x.email });
    await ok(
      await w.request('POST', `/${other.id}/link-employee`, {
        ifMatch: other.revision,
        body: { employeeId: intern.id },
      }),
    );
    const template = await ok<{ id: string }>(
      await hr('esign/templates', {
        code: uniqueSuffix(),
        name: '合成批量模板',
        body: '合成签署正文',
      }),
      201,
    );
    for (const source of [accepted, await w.accepted(await w.get(other.id))]) {
      const { taskId } = await ok<{ taskId: string }>(
        await account('offers/' + source.id + '/esign-tasks', { templateIds: [template.id] }, source.revision),
        201,
      );
      const signing = await tasks.read(taskId);
      expect(signing).toMatchObject({ status: 'signing', initiatorUserId: x.id, employeeId: intern.id });
      pair.push({ signing, source });
    }
  }
  if (mode === 'switch' || mode === 'empty') {
    const current = await ok<{ revision: number }>(await w.employment('GET', '/employees/' + intern.id));
    const date = new Date(OF_NOW);
    date.setUTCDate(date.getUTCDate() + 7);
    await ok(
      await w.employment('POST', `/interns/${intern.id}/regularize`, {
        ifMatch: current.revision,
        body: {
          effectiveDate: date.toISOString().slice(0, 10),
          departmentId: w.department.id,
          probation: false,
          confirmed: true,
        },
      }),
      201,
    );
    expect((await w.recordsOf(intern.id)).map((row) => row.kind)).toEqual(['hire', 'intern_regularization']);
  }
  const sync = () => hr(path + '/sync', {}, accepted.revision);
  const action = (name: 'revoke' | 'remind', key = uniqueSuffix()) =>
    account(
      'esign/records/' + name,
      {
        items: [{ id: task!.id, revision: task!.revision }],
      },
      0,
      key,
    );
  return { db, w, tenantId, intern, task, tasks, action, sync, codes, x, accepted, pair, caller };
}

describe.skipIf(testDbMode() !== 'pg')('DEC-1488 签署任务与账号', () => {
  it.each([true, false])('C5/C6 关联实习生独立转正，立即同步换人，撤销先取锁=%s', async (revokeFirst) => {
    const { db, w, intern, task, tasks, action, sync, codes, x, accepted } = await fixture();
    const held = signal();
    const resume = signal();
    const load = access.loadVisibleSignTask;
    const provision = binding.provisionEmployeeUser;
    if (revokeFirst) {
      vi.spyOn(access, 'loadVisibleSignTask').mockImplementation(async (...args) => {
        const result = await load(...args);
        if (args[4] && result.id === task!.id) {
          held.resolve();
          await resume.promise;
        }
        return result;
      });
    } else {
      vi.spyOn(binding, 'provisionEmployeeUser').mockImplementation(async (...args) => {
        const result = await provision(...args);
        held.resolve();
        await resume.promise;
        return result;
      });
    }
    await withRelease(resume.resolve, async ({ track }) => {
      const one = track(revokeFirst ? action('revoke') : sync());
      expect(await Promise.race([held.promise, one])).toBeUndefined();
      const two = track(revokeFirst ? sync() : action('revoke'));
      expect(await settledOrBlocked(db, two, 1)).toBe('blocked');
      resume.resolve();
      const [synced, revoked] = await Promise.all(revokeFirst ? [two, one] : [one, two]);
      expect(codes).toEqual([]);
      expect(await ok(synced)).toMatchObject({ syncStatus: 'success', hasPendingEntry: true });
      const entry = await w.entryOf(await w.read(accepted.id));
      expect(entry.employeeId).not.toBe(intern.id);
      expect(
        await tasks.query(sql`SELECT user_id FROM permission_user_person_links
        WHERE employee_id=${entry.employeeId}::uuid`),
      ).toEqual([{ user_id: x.id }]);
      const id = task!.id;
      const receipt = revokeFirst ? { id, ok: true } : { id, ok: false, code: 'REVISION_CONFLICT' };
      expect(await ok(revoked)).toEqual({ items: [receipt] });
      expect(await tasks.read(id)).toMatchObject({
        status: 'revoked',
        revision: task!.revision + 1,
        revokeCause: revokeFirst ? 'manual' : 'source_changed',
        revokedBy: revokeFirst ? x.id : w.user.id,
      });
      expect(
        await tasks.query(sql`SELECT 1 FROM audit_events
        WHERE object_id=${id} AND action='esign.task.revoked'`),
      ).toHaveLength(1);
      expect(await tasks.notices(id)).toHaveLength(2);
    });
  });

  it.each(['reuse', 'unlinked', 'empty'] as const)('C7 非换人或没有在签任务 %s', async (mode) => {
    const { sync, task, tasks, intern, w, accepted } = await fixture(mode);
    const provision = binding.provisionEmployeeUser;
    let locks: unknown[] | undefined;
    vi.spyOn(binding, 'provisionEmployeeUser').mockImplementation(async (tx, ...rest) => {
      // SELECT FOR UPDATE 即使没有命中行也会取得表级 RowShareLock。
      locks = rowsOf(
        await tx.execute(sql`SELECT mode FROM pg_locks WHERE pid=pg_backend_pid()
        AND relation='esign_tasks'::regclass AND mode='RowShareLock'`),
      );
      return provision(tx, ...rest);
    });
    expect(await ok(await sync())).toMatchObject({
      syncStatus: 'success',
      syncTarget: mode === 'reuse' ? 'intern_regularization' : 'pending_entry',
    });
    const result = await w.read(accepted.id);
    if (mode === 'empty') {
      expect(await tasks.query(sql`SELECT 1 FROM esign_tasks WHERE offer_id=${accepted.id}::uuid`)).toEqual([]);
      expect((await w.entryOf(result)).employeeId).not.toBe(intern.id);
    } else expect(locks).toEqual([]);
    if (task) {
      expect(await tasks.read(task.id)).toEqual(task);
      expect(await tasks.notices(task.id)).toEqual([]);
    }
  });
});

describe.skipIf(testDbMode() !== 'pg')('C8 电子签记录并发冲突', () => {
  for (const name of ['remind', 'revoke'] as const) {
    it.each(['40P01', '55P03', '40001'])(name + ' %s 可按原键重提', async (code) => {
      const { db, tenantId, task, tasks, action, codes } = await fixture('records');
      const id = task!.id;
      const key = uniqueSuffix();
      const submit = () => action(name, key);
      const execute = records.actOnRecords;
      const trim = records.trimReceipts;
      const receipts = () => tasks.query(sql`SELECT 1 FROM command_ledger WHERE command_id=${key}`);
      const audits = () => tasks.query(sql`SELECT 1 FROM audit_events WHERE command_id=${key} AND object_id=${id}`);
      const before = await tasks.notices(id);
      // 投影已在独立事务中。这里由 PG 抛出序列化失败，命令已提交，只能重放。
      if (code === '40001') {
        vi.spyOn(records, 'trimReceipts').mockImplementationOnce(async (tx, ...args) => {
          const result = await trim(tx, ...args);
          await tx.execute(sql`DO $$ BEGIN RAISE serialization_failure; END $$`);
          return result;
        });
      } else {
        // 子项完成后再冲突，证明通知、审计、任务和台账一起回滚。
        vi.spyOn(records, 'actOnRecords').mockImplementationOnce(async (tx, ...args) => {
          const result = await execute(tx, ...args);
          await tx.execute(sql`SELECT pg_advisory_xact_lock(31)`);
          if (code === '55P03') await tx.execute(sql`SET LOCAL lock_timeout='100ms'`);
          await tx.execute(sql`SELECT pg_advisory_xact_lock(32)`);
          return result;
        });
      }
      const response =
        code === '40001'
          ? await submit()
          : await withTenant(db, tenantId, async (peer) => {
              await peer.execute(sql`SELECT pg_advisory_xact_lock(32)`);
              const request = submit();
              if (code === '40P01') {
                // 请求先进入锁等待，另一事务再补成环。
                expect(await settledOrBlocked(db, request, 1)).toBe('blocked');
                await peer.execute(sql`SELECT pg_advisory_xact_lock(31)`);
              }
              return request;
            });
      expect(codes).toContain(code);
      const body = await response.json();
      expect({ status: response.status, body }).toMatchObject({
        status: 409,
        body: {
          error: {
            code: 'CONFLICT',
            message: expect.stringContaining('刷新'),
            details: { reason: 'ESIGN_CONCURRENT_CONFLICT' },
          },
        },
      });
      if (code !== '40001') {
        expect(await tasks.read(id)).toEqual(task);
        expect(await tasks.notices(id)).toEqual(before);
        expect(await audits()).toHaveLength(0);
        expect(await receipts()).toHaveLength(0);
      } else expect(await receipts()).toHaveLength(1);
      expect(await ok(await submit())).toEqual({ items: [{ id, ok: true }] });
      expect(await audits()).toHaveLength(1);
      expect(await receipts()).toHaveLength(1);
      expect((await tasks.read(id)).status).toBe(name === 'revoke' ? 'revoked' : 'signing');
      expect(await tasks.notices(id)).toHaveLength(before.length + (name === 'revoke' ? 2 : 1));
    });
  }
});

describe.skipIf(testDbMode() !== 'pg')('DEC-1488 P2-1 批量通知与换人同步', () => {
  for (const action of ['revoke', 'remind'] as const) {
    it.each([true, false])(action + ' 同步先到=%s', async (syncFirst) => {
      const { db, w, tenantId, tasks, pair, x, caller, codes, intern } = await fixture('empty', true);
      // 两份真实 Offer 都能换人，选择任务编号靠后的那份同步。
      pair.sort((a, b) => a.signing.id.localeCompare(b.signing.id));
      const first = pair[0]!.signing;
      const { signing: s1, source } = pair[1]!;
      await ok(await tasks.sign(first, first.employeeSignerUserId!));
      const s0 = await tasks.read(first.id);
      expect(s0).toMatchObject({ status: 'signing', currentNode: 'enterprise', initiatorUserId: x.id });
      const other = await newUser(db);
      await member(db, tenantId, other.id);
      const operator = await caller(other.id);
      const hr = await caller(w.user.id);
      const sync = () => hr('offers/' + source.id + '/sync', {}, source.revision);
      const batch = () =>
        operator('esign/records/' + action, {
          items: [s1, s0].map(({ id, revision }) => ({ id, revision })),
        });
      const held = signal();
      const resume = signal();
      if (syncFirst) {
        const provision = binding.provisionEmployeeUser;
        vi.spyOn(binding, 'provisionEmployeeUser').mockImplementation(async (...args) => {
          held.resolve();
          await resume.promise;
          return provision(...args);
        });
      } else {
        const notify = notifications.notifyMessage;
        vi.spyOn(notifications, 'notifyMessage').mockImplementation(async (...args) => {
          await notify(...args);
          const [, , target, notice] = args;
          if ('businessId' in target && target.businessId === s0.id && notice.recipientUserId === x.id) {
            held.resolve();
            await resume.promise;
          }
        });
      }
      await withRelease(resume.resolve, async ({ track }) => {
        const one = track(syncFirst ? sync() : batch());
        expect(await Promise.race([held.promise, one])).toBeUndefined();
        const two = track(syncFirst ? batch() : sync());
        expect(await settledOrBlocked(db, two, 1)).toBe('blocked');
        resume.resolve();
        const [synced, acted] = await Promise.all(syncFirst ? [one, two] : [two, one]);
        expect(codes).toEqual([]);
        expect(await ok(synced)).toMatchObject({ syncStatus: 'success', hasPendingEntry: true });
        const entry = await w.entryOf(await w.read(source.id));
        expect(entry.employeeId).not.toBe(intern.id);
        expect(
          await tasks.query(sql`SELECT user_id FROM permission_user_person_links
          WHERE employee_id=${entry.employeeId}::uuid`),
        ).toEqual([{ user_id: x.id }]);
        expect(await ok(acted)).toEqual({
          items: [
            syncFirst ? { id: s1.id, ok: false, code: 'REVISION_CONFLICT' } : { id: s1.id, ok: true },
            { id: s0.id, ok: true },
          ],
        });
        expect((await tasks.notices(s0.id)).filter((n) => n.recipient === x.id)).toHaveLength(1);
        expect((await tasks.read(s1.id)).revokeCause).toBe(
          !syncFirst && action === 'revoke' ? 'manual' : 'source_changed',
        );
      });
    });
  }
});

describe('DEC-1488 P2-3 签署命令与独立投影', () => {
  for (const name of ['remind', 'revoke'] as const) {
    it.each([true, false])(name + ' 投影 40P01，重放=%s', async (replay) => {
      const { action, tasks, codes } = await fixture('records');
      const key = uniqueSuffix();
      if (replay) await ok(await action(name, key));
      vi.spyOn(records, 'trimReceipts').mockImplementationOnce(async (tx) => {
        await tx.execute(sql`DO $$ BEGIN RAISE deadlock_detected; END $$`);
        throw new Error('PG 未按预期拒绝投影');
      });
      const response = await action(name, key);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: { code: 'CONFLICT', details: { reason: 'ESIGN_CONCURRENT_CONFLICT' } },
      });
      expect(codes).toContain('40P01');
      expect(await tasks.query(sql`SELECT 1 FROM command_ledger WHERE command_id=${key}`)).toHaveLength(1);
      expect(await tasks.query(sql`SELECT outcome FROM audit_command_failures WHERE command_id=${key}`)).toEqual([]);
      await ok(await action(name, key));
    });
  }
});
