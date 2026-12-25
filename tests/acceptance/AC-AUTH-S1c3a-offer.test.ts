import { type Db, sql, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as binding from '../../apps/api/src/modules/permission/user-provisioning.js';
import { OF_NOW } from './AC-OF-BE14a-support.js';
import { syncWorld } from './AC-OF-BE14b2-support.js';
import { member, newUser, rowsOf } from './support/auth-s1a.js';
import { plantSession, sessionApp, waitUntilBlocked } from './support/auth-session.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
afterEach(() => {
  vi.restoreAllMocks();
});

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

async function fixture(db: Db, same = false) {
  const w = await syncWorld(db, uniqueSuffix());
  const tenantId = w.tenant.id;
  const h = await newUser(db);
  await member(db, tenantId, h.id);
  const candidate = await newUser(db);
  await w.timing({ enabled: false });
  const accepted = await w.accepted(await w.social({ personalEmail: candidate.email }));
  const offer = await w.read(accepted.id);
  const created = await w.seeder.request('POST', '/api/tenant/employment/employees', {
    tenant: tenantId,
    user: h.id,
    ifMatch: 0,
    body: { name: '独立入职', code: 'H_' + uniqueSuffix() },
  });
  expect(created.status).toBe(201);
  const employee = (await created.json()) as { id: string; revision: number };
  const clock = { now: OF_NOW.getTime() };
  const { app, name } = await sessionApp(db, { clock });
  const actor = await plantSession(db, w.user.id, { createdAt: clock.now });
  const hiring = await plantSession(db, h.id, { createdAt: clock.now });
  const syncId = cmd().commandId;
  const post = async (path: string, token: string, rev: number, body: unknown, key = cmd().commandId) => {
    const response = await app.request('/api/tenant/' + path, {
      method: 'POST',
      headers: {
        origin: 'http://localhost',
        'sec-fetch-site': 'same-origin',
        cookie: name + '=' + token,
        'x-tenant-id': tenantId,
        'content-type': 'application/json',
        'if-match': '"' + rev + '"',
        'idempotency-key': key,
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const sync = () => post('offers/' + offer.id + '/sync', actor.token, offer.revision, {}, syncId);
  const hire = () =>
    post('employment/employees/' + employee.id + '/businesses', hiring.token, employee.revision, {
      kind: 'hire',
      mode: 'direct',
      loginEmail: same ? candidate.email : w.user.email,
      effectiveDate: OF_NOW.toISOString().slice(0, 10),
      fields: { employType: 'internal', departmentId: w.department.id },
    });
  return { w, employee, actor, offer, tenantId, sync, hire, syncId };
}

describe.skipIf(testDbMode() !== 'pg')('DEC-1478 立即同步与直接入职（真 PG，PGlite 跳过）', () => {
  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])('同邮箱=%s，Offer 先行=%s', async (same, offerFirst) => {
    const { db } = database();
    const { employee, sync, hire } = await fixture(db, same);
    const held = barrier(),
      resume = barrier();
    const pause = async () => {
      held.resolve();
      await resume.promise;
    };
    const original = binding.provisionEmployeeUser;
    vi.spyOn(binding, 'provisionEmployeeUser').mockImplementation(async (tx, write, input) => {
      const isHire = input.employeeId === employee.id;
      if (!offerFirst && isHire) await pause();
      const result = await original(tx, write, input);
      if (offerFirst && !isHire) await pause();
      return result;
    });
    const one = offerFirst ? sync() : hire();
    expect(await Promise.race([held.promise, one])).toBeUndefined();
    const two = offerFirst ? hire() : sync();
    const blocked = await waitUntilBlocked(db, 1, 3000).finally(resume.resolve);
    const [synced, hired] = await Promise.all(offerFirst ? [one, two] : [two, one]);
    expect(blocked).toBe(true);
    expect(synced).toMatchObject({
      status: 200,
      body:
        same && !offerFirst
          ? { syncStatus: 'failed', syncReason: 'ACCOUNT_BOUND_TO_OTHER_PERSON' }
          : { syncStatus: 'success', hasPendingEntry: true },
    });
    if (same && offerFirst) {
      expect(hired.status).toBe(409);
      expect(JSON.stringify(hired.body)).toContain('ACCOUNT_BOUND_TO_OTHER_PERSON');
    } else expect(hired).toMatchObject({ status: 201 });
  });
});

describe.skipIf(testDbMode() !== 'pg')('DEC-1476 Offer 保存点内只传 WriteContext（真 PG，PGlite 跳过）', () => {
  it.each([false, true])('在建号点校验整条事务链的会话，失效=%s', async (revoke) => {
    const { db } = database();
    const { w, actor, tenantId, offer, sync, syncId } = await fixture(db);
    const original = binding.provisionEmployeeUser;
    let nestedError: unknown;
    let locked = false;
    vi.spyOn(binding, 'provisionEmployeeUser').mockImplementation(
      async (tx, { userId, tenantId, commandId, now }, request) => {
        if (revoke)
          await db.execute(sql`UPDATE auth_sessions SET revoked_at=now(),revoke_reason='logout'
        WHERE id=${actor.id}`);
        try {
          const result = await original(tx, { userId, tenantId, commandId, now }, request);
          // 在保存点内探测会话行，排除只在外层写台账前复核。
          locked = await db.transaction(
            async (peer) =>
              !rowsOf(
                await peer.execute(sql`SELECT id FROM auth_sessions
          WHERE id=${actor.id} FOR UPDATE SKIP LOCKED`),
              ).length,
          );
          return result;
        } catch (error) {
          nestedError = error;
          throw error;
        }
      },
    );
    const response = await sync();
    if (!revoke) {
      expect(response).toMatchObject({ status: 200, body: { syncStatus: 'success' } });
      expect(locked).toBe(true);
      return;
    }
    expect(response.status).toBe(401);
    expect(nestedError).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await w.read(offer.id)).toEqual(offer);
    const receipts = await withTenant(db, tenantId, (tx) =>
      tx.execute(sql`SELECT command_id FROM command_ledger
      WHERE command_id=${syncId} UNION ALL SELECT code FROM employment_employees WHERE code=${'OFR-' + offer.id}`),
    );
    expect(rowsOf(receipts)).toEqual([]);
  });
});

it.runIf(testDbMode() === 'pg')('跨租户立即同步互用对方邮箱，第二笔在建号阶段等待（真 PG，PGlite 跳过）', async () => {
  const { db } = database();
  const a = await fixture(db);
  const b = await fixture(db);
  await a.w.force(a.offer.id, 'personal_email', b.w.user.email!);
  await b.w.force(b.offer.id, 'personal_email', a.w.user.email!);
  const held = barrier(),
    resume = barrier();
  const original = binding.provisionEmployeeUser;
  let secondBound = false;
  vi.spyOn(binding, 'provisionEmployeeUser').mockImplementation(async (tx, write, input) => {
    const result = await original(tx, write, input);
    if (write.tenantId === a.tenantId) {
      held.resolve();
      await resume.promise;
    } else secondBound = true;
    return result;
  });
  const one = a.sync();
  expect(await Promise.race([one, held.promise])).toBeUndefined();
  const two = b.sync();
  try {
    expect(await waitUntilBlocked(db, 1, 3000)).toBe(true);
    expect(secondBound).toBe(false);
  } finally {
    resume.resolve();
  }
  for (const result of await Promise.all([one, two])) {
    expect(result).toMatchObject({ status: 200, body: { syncStatus: 'success', hasPendingEntry: true } });
  }
  expect(secondBound).toBe(true);
});
