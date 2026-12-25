import { createUser, grantMembership, pgErrorCode, type Db } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { afterEach, expect, it, vi } from 'vitest';
import * as events from '../../apps/api/src/modules/esign/sign-events.js';
import { addDays } from '@italent/domain';
import { overrideSetting } from './AC-OF-BE14b1-support.js';
import { ESIGN, lifecycleWorld, ok, REJECT } from './AC-ESIGN-F505-s3-support.js';
import { settledOrBlocked, withRelease } from './support/pg-interleave.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
afterEach(() => {
  vi.restoreAllMocks();
});

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

async function setup(db: Db) {
  const w = await lifecycleWorld(db, uniqueSuffix());
  const tenant = w.tenant.id;
  const as = { tenant, user: w.user.id };
  const hr = await createUser(db, { email: uniqueSuffix() + '@example.com', displayName: '合成乙' }, cmd());
  await grantMembership(db, { tenantId: tenant, userId: hr.id, expectedRevision: 0 }, cmd());
  const template = await ok<{ id: string }>(
    await w.seeder.request('POST', ESIGN + '/templates', {
      ...as,
      ifMatch: 0,
      body: { code: uniqueSuffix(), name: '合成模板', body: '合成正文' },
    }),
    201,
  );
  async function start(path: string, revision: number) {
    const { taskId } = await ok<{ taskId: string }>(
      await w.seeder.request('POST', '/api/tenant/' + path + '/esign-tasks', {
        ...as,
        ifMatch: revision,
        body: { templateIds: [template.id] },
      }),
      201,
    );
    return taskId;
  }
  // 只选真实生成的 Offer 任务编号较小的组合。
  for (let i = 0; i < 24; i++) {
    const source = await w.offer({ personalEmail: uniqueSuffix() + '@example.com' });
    const original = await w.entryOf(source);
    const effectiveDate = addDays(original.effectiveDate, 1);
    const entry = await ok<{ id: string }>(await w.entryAction(original.id, 'postpone', { effectiveDate }));
    expect(entry.id).not.toBe(original.id);
    const offerId = await start('offers/' + source.id, source.revision);
    const entryId = await start('employment/pending-entries/' + entry.id, await w.businessRevision(entry.id));
    if (offerId >= entryId) continue;
    const tasks = [await w.read(offerId), await w.read(entryId)];
    for (const task of tasks) expect(task).toMatchObject({ status: 'signing', employeeId: original.employeeId });
    const items = tasks.map(({ id, revision }) => ({ id, revision }));
    const batch = () => w.seeder.request('POST', ESIGN + '/records/revoke', { tenant, user: hr.id, body: { items } });
    const cancel = () => w.cancelEntry(entry.id);
    const change = {
      单独取消: cancel,
      编辑同步: () => w.editOffer(source, { plannedEntryDate: addDays(effectiveDate, 1), syncPendingEntry: true }),
      拒绝: () => w.transfer(source, REJECT),
      失效: () => w.invalidate(source, { reasonCode: 'candidate_gave_up' }),
    };
    return { w, batch, change, offerId, entryId, tasks };
  }
  throw new Error('未取得所需编号顺序');
}

for (const action of ['单独取消', '编辑同步', '拒绝', '失效'] as const) {
  it.runIf(testDbMode() === 'pg').each([false, true])(
    'DEC-1501/1503 ' + action + '与批量撤销不得互等，批量先到=%s',
    async (batchFirst) => {
      const { db } = database();
      const codes: string[] = [];
      const observed: Db = Object.create(db);
      observed.transaction = (fn, config) =>
        db.transaction(fn, config).catch((error: unknown) => {
          const code = pgErrorCode(error);
          if (code) codes.push(code);
          throw error;
        });
      const { w, batch, change, offerId, entryId, tasks } = await setup(observed);
      const run = change[action];
      const held = signal();
      const resume = signal();
      const apply = events.applySignEvent;
      vi.spyOn(events, 'applySignEvent').mockImplementation(async (...args) => {
        const event = args[3];
        if (
          args[2].id === (batchFirst ? offerId : entryId) &&
          event.type === 'revoked' &&
          (event.cause === 'manual') === batchFirst
        ) {
          held.resolve();
          await resume.promise;
        }
        return apply(...args);
      });
      await withRelease(resume.resolve, async ({ track }) => {
        const first = track(batchFirst ? batch() : run());
        expect(await Promise.race([held.promise, first.then((r) => r.status)])).toBeUndefined();
        const second = track(batchFirst ? run() : batch());
        expect(await settledOrBlocked(db, second, 1)).toBe('blocked');
        resume.resolve();
        const [a, b] = await Promise.all([first, second]);
        expect({ codes, first: a.status, second: b.status }).toEqual({ codes: [], first: 200, second: 200 });
        const result = await (batchFirst ? a : b).json();
        expect(result.items).toEqual(
          tasks.map(({ id }) => (batchFirst ? { id, ok: true } : { id, ok: false, code: 'REVISION_CONFLICT' })),
        );
        if (action === '编辑同步') expect(await (batchFirst ? b : a).json()).toMatchObject({ entrySync: 'pushed' });
        for (const task of tasks) {
          expect(await w.read(task.id)).toMatchObject({ status: 'revoked', revision: task.revision + 1 });
          expect(
            await w.notices(task.id).then((rows) => rows.filter((row) => row.template.startsWith('esign_revoked_'))),
          ).toHaveLength(2);
        }
      });
    },
  );
}

it('DEC-1503 取消联动关闭时只撤销入职签署，已预锁的 Offer 签署保持原样', async () => {
  const { w, change, offerId, entryId, tasks } = await setup(database().db);
  await ok(await overrideSetting(w, 'offer.linkage', { entryCancelRejects: false, reapprovalAllowed: true }));
  await ok(await change.单独取消());
  expect(await w.read(offerId)).toEqual(tasks[0]);
  expect(await w.read(entryId)).toMatchObject({ status: 'revoked', revision: tasks[1]!.revision + 1 });
});
