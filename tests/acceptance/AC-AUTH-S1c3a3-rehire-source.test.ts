import { AppError } from '../../apps/api/src/errors.js';
import * as events from '../../apps/api/src/modules/esign/sign-events.js';
import * as worker from '../../apps/api/src/modules/employment/exit-account-worker.js';
import * as rehire from '../../apps/api/src/modules/employment/rehire-account.js';
import { employeeStatusHooks } from '../../apps/api/src/modules/employment/status-hooks.js';
import * as store from '../../apps/api/src/modules/employment/exit-account-store.js';
import { offerSourceEvents } from '../../apps/api/src/modules/offer/source-events.js';
import { overrideSetting } from './AC-OF-BE14b1-support.js';
import { targetState } from './AC-OF-BE14b3-support.js';
import { getUser, pgErrorCode, sql, withTenant, type Db } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { afterEach, expect, it, vi } from 'vitest';
import * as records from '../../apps/api/src/modules/esign/record-access.js';
import * as binding from '../../apps/api/src/modules/permission/user-provisioning.js';
import { loginEmailOf } from './AC-EMP-support.js';
import { ok, taskFixture } from './AC-ESIGN-F505-s3-support.js';
import { OF_NOW } from './AC-OF-BE14a-support.js';
import { fullSocial, syncWorld } from './AC-OF-BE14b2-support.js';
import { rowsOf } from './support/auth-s1a.js';
import { plantSession, SAME_ORIGIN, sessionApp } from './support/auth-session.js';
import { settledOrBlocked, withRelease } from './support/pg-interleave.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
afterEach(() => {
  vi.restoreAllMocks();
});

async function fixture(db: Db, offerSource: boolean, restore = false) {
  const w = await syncWorld(db, uniqueSuffix());
  const tenantId = w.tenant.id;
  const employee = await w.departedIntern('合成重聘人员');
  const draft = await fullSocial(w, { personalEmail: loginEmailOf(employee.id) });
  await ok(
    await w.request('POST', `/${draft.id}/link-employee`, {
      ifMatch: draft.revision,
      body: { employeeId: employee.id },
    }),
  );
  const offer = await w.accepted({ id: draft.id, revision: draft.revision + 1 });
  const entry = await w.entryOf(offer);
  expect((await w.recordsOf(employee.id)).map((row) => row.kind)).toEqual(['hire', 'leave', 'rehire']);
  const clock = { now: OF_NOW.getTime() };
  const { app, name } = await sessionApp(db, { clock });
  const caller = async (userId: string) => {
    const actor = await plantSession(db, userId, { createdAt: clock.now });
    return async (method: string, path: string, body: object, rev = 0, key = uniqueSuffix()) =>
      app.request('/api/tenant/' + path, {
        method,
        headers: {
          ...SAME_ORIGIN,
          cookie: name + '=' + actor.token,
          'x-tenant-id': tenantId,
          'content-type': 'application/json',
          'if-match': '"' + rev + '"',
          'idempotency-key': key,
        },
        body: JSON.stringify(body),
      });
  };
  const hr = await caller(w.user.id);
  const template = await ok<{ id: string }>(
    await hr('POST', 'esign/templates', {
      code: uniqueSuffix(),
      name: '合成模板',
      body: '合成正文',
    }),
    201,
  );
  const entryPath = 'employment/pending-entries/' + entry.id;
  const offerPath = 'offers/' + offer.id;
  if (restore) {
    await ok(await overrideSetting(w, 'offer.linkage', { entryCancelRejects: false, reapprovalAllowed: true }));
    await ok(await w.entryAction(entry.id, 'cancel', {}));
  }
  const revision = await w.businessRevision(entry.id);
  const { taskId } = await ok<{ taskId: string }>(
    await hr(
      'POST',
      (offerSource ? offerPath : entryPath) + '/esign-tasks',
      { templateIds: [template.id] },
      offerSource ? offer.revision : revision,
    ),
    201,
  );
  const task = await taskFixture(db, tenantId, w.user.id).read(taskId);
  expect(task.status).toBe('signing');
  const userId = task.employeeSignerUserId!;
  const employeeCall = await caller(userId);
  const revoke = () =>
    employeeCall('POST', 'esign/records/revoke', { items: [{ id: taskId, revision: task.revision }] });
  const date = new Date(entry.effectiveDate);
  date.setUTCDate(date.getUTCDate() + 1);
  const effectiveDate = date.toISOString().slice(0, 10);
  const sign = () => employeeCall('POST', 'esign/mine/' + taskId + '/sign', { revision: task.revision });
  const replace = () =>
    offerSource && !restore
      ? hr('PUT', offerPath, { plannedEntryDate: effectiveDate, syncPendingEntry: true }, offer.revision)
      : hr('POST', entryPath + '/postpone', { effectiveDate }, revision);
  return { revoke, replace, sign, tenantId, entry, userId, taskId, w, offer, hr, offerPath, effectiveDate };
}

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

function observe(db: Db) {
  const codes: string[] = [];
  const observed: Db = Object.create(db);
  observed.transaction = (fn, config) =>
    db.transaction(fn, config).catch((error: unknown) => {
      const code = pgErrorCode(error);
      if (code) codes.push(code);
      throw error;
    });
  return { observed, codes };
}

it.runIf(testDbMode() === 'pg').each([false, true])(
  'DEC-1498 同类入口：重聘换单和本人撤销不得成环，Offer 编辑并同步=%s',
  async (offerSource) => {
    const { db } = database();
    const { observed, codes } = observe(db);
    const { revoke, replace, tenantId, entry, userId, taskId } = await fixture(observed, offerSource);
    const held = signal();
    const resume = signal();
    const load = records.loadVisibleSignTask;
    vi.spyOn(records, 'loadVisibleSignTask').mockImplementation(async (...args) => {
      const result = await load(...args);
      if (args[4] && result.id === taskId) {
        held.resolve();
        await resume.promise;
      }
      return result;
    });
    // 独立连接观测换单在取账号锁后、等待签署任务时是否已持入职阶段行。
    const caseFree = () =>
      withTenant(
        db,
        tenantId,
        async (tx) =>
          rowsOf(
            await tx.execute(sql`
      SELECT id FROM onboarding_entry_cases WHERE current_business_id=${entry.id}::uuid FOR UPDATE SKIP LOCKED
    `),
          ).length === 1,
      );
    const locks: string[] = [];
    const lock = binding.lockBoundAccount;
    vi.spyOn(binding, 'lockBoundAccount').mockImplementation(async (...args) => {
      await lock(...args);
      if (args[1] === userId) locks.push((await caseFree()) ? '账号已锁，阶段可取' : '账号已锁，阶段不可取');
    });
    await withRelease(resume.resolve, async ({ track }) => {
      const first = track(revoke());
      expect(await Promise.race([held.promise, first])).toBeUndefined();
      const second = track(replace());
      expect(await settledOrBlocked(db, second, 1)).toBe('blocked');
      locks.push((await caseFree()) ? '等待签署任务，阶段可取' : '等待签署任务，阶段不可取');
      resume.resolve();
      const results = await Promise.all([first, second]);
      expect({ codes, statuses: results.map((res) => res.status) }, locks.join(' → ')).toEqual({
        codes: [],
        statuses: [200, 200],
      });
      expect(await results[0]!.json()).toEqual({ items: [{ id: taskId, ok: true }] });
      if (offerSource) expect(await results[1]!.json()).toMatchObject({ entrySync: 'pushed' });
    });
  },
);

// 在持有签署行的请求内部暂停，另一路必须真的进入锁等待。撤销先到的两例沿用上方反向对照。
it.runIf(testDbMode() === 'pg').each([
  { offerSource: false, selfSign: true, replaceFirst: false },
  { offerSource: false, selfSign: true, replaceFirst: true },
  { offerSource: false, selfSign: false, replaceFirst: true },
  { offerSource: true, selfSign: false, replaceFirst: true },
])(
  'DEC-1498 签署交错 $offerSource / 本人签字 $selfSign / 换单先到 $replaceFirst',
  async ({ offerSource, selfSign, replaceFirst }) => {
    const { db } = database();
    const { observed, codes } = observe(db);
    const { replace, sign, revoke, taskId } = await fixture(observed, offerSource);
    const other = selfSign ? sign : revoke;
    const held = signal();
    const resume = signal();
    const apply = events.applySignEvent;
    vi.spyOn(events, 'applySignEvent').mockImplementation(async (...args) => {
      if (args[2].id === taskId && args[3].type === (replaceFirst ? 'revoked' : 'node_signed')) {
        held.resolve();
        await resume.promise;
      }
      return apply(...args);
    });
    await withRelease(resume.resolve, async ({ track }) => {
      const first = track(replaceFirst ? replace() : other());
      expect(await Promise.race([held.promise, first])).toBeUndefined();
      const second = track(replaceFirst ? other() : replace());
      expect(await settledOrBlocked(db, second, 1)).toBe('blocked');
      resume.resolve();
      const [changed, employee] = await Promise.all(replaceFirst ? [first, second] : [second, first]);
      expect({ codes, statuses: [changed.status, employee.status] }).toEqual({
        codes: [],
        statuses: [200, selfSign && replaceFirst ? 409 : 200],
      });
      if (offerSource) expect(await changed.json()).toMatchObject({ entrySync: 'pushed' });
      if (!selfSign)
        expect(await employee.json()).toEqual({ items: [{ id: taskId, ok: false, code: 'REVISION_CONFLICT' }] });
      else if (replaceFirst) expect(await employee.json()).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
    });
  },
);

it.runIf(testDbMode() === 'pg')('DEC-1498 保留已接受 Offer，取消后改期恢复 × 本人撤销 Offer 签署', async () => {
  const { db } = database();
  const { observed, codes } = observe(db);
  const { replace, revoke, taskId } = await fixture(observed, true, true);
  const held = signal();
  const resume = signal();
  const load = records.loadVisibleSignTask;
  vi.spyOn(records, 'loadVisibleSignTask').mockImplementation(async (...args) => {
    const row = await load(...args);
    if (args[4] && row.id === taskId) {
      held.resolve();
      await resume.promise;
    }
    return row;
  });
  const order: string[] = [];
  const publish = await import('../../apps/api/src/modules/offer/source-events.js');
  const original = publish.publishOfferChange;
  vi.spyOn(publish, 'publishOfferChange').mockImplementation(async (...args) => {
    await original(...args);
    order.push('恢复');
  });
  const lock = binding.lockBoundAccount;
  vi.spyOn(binding, 'lockBoundAccount').mockImplementation(async (...args) => {
    order.push('账号');
    return lock(...args);
  });
  await withRelease(resume.resolve, async ({ track }) => {
    const first = track(revoke());
    expect(await Promise.race([held.promise, first])).toBeUndefined();
    const second = track(replace());
    // 只改关联 ID 不触发来源撤销，恢复可在对方持有签署行时完成。
    const outcome = await settledOrBlocked(db, second, 1);
    resume.resolve();
    const results = await Promise.all([first, second]);
    expect({ codes, statuses: results.map((r) => r.status) }).toEqual({ codes: [], statuses: [200, 200] });
    expect(await results[0].json()).toEqual({ items: [{ id: taskId, ok: true }] });
    expect(outcome).toBe('settled');
    expect(order).toEqual(['恢复', '账号']);
  });
});

it.each(['EMAIL_TAKEN', 'AFTER_RENAME', 'SAVE_REJECTED', 'STORAGE'])(
  'DEC-1498 Offer 保存点隔离：%s',
  async (reason) => {
    const { db } = database();
    const { w, tenantId, userId, offer, entry, taskId, hr, offerPath, effectiveDate } = await fixture(db, true);
    // departedIntern 的直接离职没有门禁扩展行，补一条有待恢复的账号任务，使登记和撤回都真实落在保存点。
    await withTenant(db, tenantId, (tx) =>
      tx.execute(sql`
    INSERT INTO exit_account_tasks(tenant_id,business_id,employee_id,user_id,status,restore_requested,command_id)
      SELECT tenant_id,id,employee_id,${userId}::uuid,'disabled',true,'synthetic'
      FROM employment_records WHERE employee_id=${entry.employeeId}::uuid AND kind='leave'`),
    );
    const query = async (statement: ReturnType<typeof sql>) =>
      rowsOf(await withTenant(db, tenantId, (tx) => tx.execute(statement)));
    const snapshot = async () => ({
      target: await targetState(w, offer.id),
      user: await getUser(db, userId),
      tasks: await query(sql`SELECT * FROM exit_account_tasks WHERE employee_id=${entry.employeeId}::uuid`),
      stage: await query(sql`SELECT * FROM onboarding_entry_cases WHERE employee_id=${entry.employeeId}::uuid`),
    });
    const before = await snapshot();
    expect(before.tasks).toHaveLength(1);
    const personalEmail =
      reason === 'EMAIL_TAKEN' ? (await getUser(db, w.user.id))!.email : `new-${uniqueSuffix()}@example.com`;
    const drain = vi.spyOn(worker, 'drainExitAccounts');
    const rename = vi.spyOn(binding, 'changeRehireLoginEmail');
    const register = store.consumeAccountAfterCommit;
    const registered = vi.spyOn(store, 'consumeAccountAfterCommit').mockImplementation((...args) => {
      register(...args);
      if (reason === 'AFTER_RENAME') throw new AppError('CONFLICT', '合成业务拒绝', { reason });
      if (reason === 'STORAGE') throw new Error('synthetic storage failure');
    });
    if (reason === 'SAVE_REJECTED')
      vi.spyOn(offerSourceEvents, 'emit').mockRejectedValueOnce(new AppError('CONFLICT', '保存拒绝', { reason }));
    const response = await hr(
      'PUT',
      offerPath,
      { personalEmail, plannedEntryDate: effectiveDate, syncPendingEntry: true },
      offer.revision,
    );
    const failure = reason === 'EMAIL_TAKEN' || reason === 'AFTER_RENAME';
    if (failure) {
      const expected = {
        syncStatus: 'failed',
        syncReason: reason,
        plannedEntryDate: effectiveDate,
        revision: offer.revision + 1,
        syncAttempts: offer.syncAttempts + 1,
        pendingEntryBusinessId: entry.id,
      };
      expect(await ok(response)).toMatchObject({ ...expected, entrySync: 'failed' });
      expect(await w.read(offer.id)).toMatchObject(expected);
    } else {
      expect(response.status).toBe(reason === 'SAVE_REJECTED' ? 409 : 500);
      expect(await w.read(offer.id)).toMatchObject({ revision: offer.revision, plannedEntryDate: entry.effectiveDate });
    }
    expect(rename).toHaveBeenCalledTimes(reason === 'SAVE_REJECTED' ? 0 : 1);
    const afterRename = reason === 'AFTER_RENAME' || reason === 'STORAGE';
    if (afterRename)
      expect(await rename.mock.results[0]!.value).toMatchObject({ beforeRevision: before.user!.revision });
    expect(registered).toHaveBeenCalledTimes(afterRename ? 1 : 0);
    expect(drain).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
    const expectedCount = failure ? 1 : 0;
    expect(
      await query(sql`SELECT id FROM audit_events WHERE object_id=${offer.id} AND action='offer.update'`),
    ).toHaveLength(expectedCount);
    expect(
      await query(sql`SELECT id FROM audit_events WHERE object_id=${taskId} AND action='esign.task.revoked'`),
    ).toHaveLength(expectedCount);
    expect(await taskFixture(db, tenantId, w.user.id).read(taskId)).toMatchObject({
      status: failure ? 'revoked' : 'signing',
    });
  },
);

it('DEC-1498 同次换单多次登记只执行最后一条，成功回执重放不再执行', async () => {
  const { db } = database();
  const { w, userId, offer, hr, offerPath, effectiveDate } = await fixture(db, true);
  const materialized = employeeStatusHooks.recordMaterialized;
  vi.spyOn(employeeStatusHooks, 'recordMaterialized').mockImplementation(async (tx, ctx, event) => {
    if (event.kind === 'rehire') await materialized(tx, ctx, { ...event, recordId: crypto.randomUUID() });
    await materialized(tx, ctx, event);
  });
  const apply = vi.spyOn(rehire, 'applyRehireAccount');
  const personalEmail = `changed-${uniqueSuffix()}@example.com`;
  const key = uniqueSuffix();
  const issue = () =>
    hr(
      'PUT',
      offerPath,
      { personalEmail, plannedEntryDate: effectiveDate, syncPendingEntry: true },
      offer.revision,
      key,
    );
  const result = await ok(await issue());
  expect(result).toMatchObject({ entrySync: 'pushed' });
  expect(await ok(await issue())).toEqual(result);
  const current = await w.read(offer.id);
  expect(current.pendingEntryBusinessId).not.toBe(offer.pendingEntryBusinessId);
  expect(apply).toHaveBeenCalledOnce();
  expect(apply.mock.calls[0]![2].recordId).toBe(current.pendingEntryBusinessId);
  expect((await getUser(db, userId))?.email).toBe(personalEmail.toLowerCase());
});
