/** BE-16 16a-3b Offer 同步的准备投影（AC-OF-10 准备子项、AC-EN-BE16-02）：重复同步事件不多生任务与回执，通知不伪称已发送。 */
import { approvalNotifications, eq, onboardingPreparationTasks, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { startEmploymentActivationScheduler } from '../../apps/api/src/modules/employment/activation-scheduler.js';
import { syncWorld } from './AC-OF-BE14b2-support.js';
import { tenantApi } from './support/tenant-api.js';

const useDb = useTestDb();
const base = '/api/tenant/onboarding';
const employment = '/api/tenant/employment';

async function json(res: Response, status = 200) {
  expect(res.status, await res.clone().text()).toBe(status);
  return res.json();
}

it('AC-OF-10 Offer 同步待入职后，准备任务按生产轮询发起一次，通知保持待投递', async () => {
  const { db } = useDb();
  const w = await syncWorld(db, 'ZZ_BE16_OFFER_PREPARATION');
  let now = new Date('2026-10-17T12:00:00Z');
  const api = tenantApi(db, { clock: () => now });
  const actor = { tenant: w.tenant.id, user: w.user.id };
  const poll = async () => {
    const errors: unknown[] = [];
    await startEmploymentActivationScheduler(db, { clock: () => now, onError: (e) => errors.push(e) }).stop();
    expect(errors).toEqual([]);
  };
  const item = await json(
    await api.request('POST', base + '/preparation-items', {
      ...actor,
      ifMatch: 0,
      body: { category: 'other', code: 'ZZ_BE16_OFFER_PREP', name: 'ZZ_BE16_OFFER_PREP', fields: [] },
    }),
    201,
  );
  await json(
    await api.request('POST', base + '/preparation-rules', {
      ...actor,
      ifMatch: 0,
      body: {
        itemId: item.id,
        name: 'ZZ_BE16_OFFER_PREP_RULE',
        priority: 1,
        orgIds: [w.department.id],
        startDaysBefore: null,
        assignees: [{ kind: 'member', id: w.user.id }],
      },
    }),
    201,
  );
  const offer = await w.accepted(await w.social({ name: 'ZZ_BE16_OFFER_PREPARATION' }));
  const entry = await w.entryOf(offer);
  const status = async () => {
    const r = await json(await api.request('GET', employment + '/pending-entries?view=all', actor));
    return r.items.find((row: { id: string }) => row.id === entry.id)?.preparationStatus;
  };
  expect(await status()).toBe('not_started');
  await poll();
  expect(await status()).toBe('in_progress');
  await poll();
  const tasks = () => withTenant(db, w.tenant.id, (tx) => tx.select().from(onboardingPreparationTasks));
  expect(await tasks()).toHaveLength(1);
  const notices = await withTenant(db, w.tenant.id, (tx) =>
    tx.select().from(approvalNotifications).where(eq(approvalNotifications.businessType, 'onboarding_preparation')),
  );
  expect(notices).toMatchObject([{ kind: 'todo', status: 'pending', recipientUserId: w.user.id }]);
  // 同一 Offer 的同步事件重复到达（客户端重试 / 事件重放）：不多生任务，不多发待办通知
  const replay = await w.sync(offer, (await w.read(offer.id)).revision);
  expect(replay.status).toBeLessThan(500);
  await poll();
  expect(await tasks()).toHaveLength(1);
  const after = await withTenant(db, w.tenant.id, (tx) =>
    tx.select().from(approvalNotifications).where(eq(approvalNotifications.businessType, 'onboarding_preparation')),
  );
  expect(after).toHaveLength(1);
  now = new Date('2026-10-18T12:00:00Z');
  await poll();
  expect(await tasks()).toHaveLength(1);
});
