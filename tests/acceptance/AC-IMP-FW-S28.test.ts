import { randomUUID } from 'node:crypto';
import { eq, orgObjects, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { ensureOrgSetup } from '../../apps/api/src/modules/org/codes.js';
import { runOfferSyncSweep } from '../../apps/api/src/modules/offer/sync-scheduler.js';
import { orgSession } from './AC-ORG-support.js';
import { employmentSession } from './AC-EMP-support.js';
import { createWorld } from './AC-IN-BE-R2d4c-support.js';
import { syncWorld } from './AC-OF-BE14b2-support.js';
import { execWorld } from './AC-OA-exec-support.js';
import { newOrg } from './AC-OA-items-support.js';
import { exclusive, underGate } from './AC-IMP-FW-gate-support.js';

const database = useTestDb();
it('AC-IMP-FW S-28 仅建根时断言：无锁、异租户锁、同租户排他、已存在无锁', async () => {
  const { db } = database();
  const { tenant, user } = await orgSession(db, 'gate-root');
  const ctx = {
    tenantId: tenant.id,
    userId: user.id,
    rootName: tenant.name,
    now: new Date(),
    commandId: randomUUID(),
    expectedRevision: 0,
  };
  for (const other of [false, true]) {
    await expect(
      withTenant(db, tenant.id, async (tx) => {
        if (other) await tx.execute(exclusive(randomUUID()));
        await ensureOrgSetup(tx, ctx);
      }),
    ).rejects.toThrow('tenant_init_gate');
  }
  await withTenant(db, tenant.id, async (tx) => {
    expect(await tx.select().from(orgObjects)).toHaveLength(0);
    await tx.execute(exclusive(tenant.id.toUpperCase()));
    await ensureOrgSetup(tx, ctx);
  });
  await underGate(db, tenant.id, 'link', () =>
    withTenant(db, tenant.id, async (tx) => {
      await ensureOrgSetup(tx, ctx);
      expect(await tx.select().from(orgObjects).where(eq(orgObjects.id, tenant.id))).toHaveLength(1);
    }),
  );
});

it.each(['create', 'settings', 'import', 'reserve', 'release', 'releaseExisting', 'consume'] as const)(
  'AC-IMP-FW S-28 组织 %s 外层事务首句取共享锁',
  async (action) => {
    const { db } = database();
    const w = await orgSession(db, 'gate-' + action);
    const id = w.tenant.id;
    const reservation = action === 'consume' || action === 'releaseExisting' ? await w.reserve() : undefined;
    await underGate(db, id, 'create', async () => {
      switch (action) {
        case 'create':
          await w.create('新建');
          break;
        case 'reserve':
          await w.reserve();
          break;
        case 'consume':
          expect((await w.create('消费', { reservationId: reservation!.id })).code).toBe(reservation!.code);
          break;
        case 'releaseExisting': {
          const response = await w.request('DELETE', '/code-reservations/' + reservation!.id, {
            ifMatch: reservation!.revision,
          });
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({ status: 'released' });
          break;
        }
        case 'release':
          expect((await w.request('DELETE', '/code-reservations/' + randomUUID(), { ifMatch: 1 })).status).toBe(404);
          break;
        case 'settings':
          expect(
            (
              await w.request('PUT', '/settings', {
                ifMatch: 0,
                body: { enabledDimensions: [], fullNameStartLevel: 1 },
              })
            ).status,
          ).toBe(200);
          break;
        case 'import':
          expect(
            (
              await w.request('POST', '/import', {
                ifMatch: 0,
                body: { rows: [{ sourceCode: 'zz', code: 'zz', name: '导入', parentId: id }] },
              })
            ).status,
          ).toBe(200);
          break;
      }
    });
  },
);

it('AC-IMP-FW S-28 POST /employees', async () => {
  const { db } = database();
  const w = await employmentSession(db, 'gate-person');
  await underGate(db, w.tenant.id, 'create', () => w.employee());
});
it('AC-IMP-FW S-28 实习生新增', async () => {
  const { db } = database();
  const w = await createWorld(db, 'gate-intern');
  await underGate(db, w.w.session.tenant.id, 'create', () =>
    w.createOk(
      w.hireBody({ contract: { typeId: w.typeId, companyId: w.companyId, termType: 'fixed', endDate: '2027-09-30' } }),
    ),
  );
});
it('AC-IMP-FW S-28 组织调整建组织，先于执行权行锁', async () => {
  const { db } = database();
  const w = await execWorld(db, 'gate-oa');
  const order = await w.approved([w.a], [newOrg(w.a)]);
  await underGate(db, w.tenant.id, 'create', () => w.run());
  expect([...(await w.outcomes(order.id)).values()][0]?.created_org_id).toEqual(expect.any(String));
});
it.each(['send', 'accept', 'manual', 'sweep'])('AC-IMP-FW S-28 Offer %s 先于 lockOffer', async (mode) => {
  const { db } = database();
  const w = await syncWorld(db, 'gate-' + mode);
  if (mode === 'send') await w.timing({ mode: 'on_send' });
  if (mode === 'manual') await w.timing({ enabled: false });
  if (mode === 'sweep') await w.timing({ mode: 'on_accept_within_days', days: 30 });
  const offer = await w.social({ plannedEntryDate: '2026-12-05' });
  const accepted = mode === 'manual' || mode === 'sweep' ? await w.accepted(offer) : undefined;
  await underGate(db, w.tenant.id, 'create', async () => {
    if (mode === 'send') expect((await w.send(offer)).status).toBe(200);
    if (mode === 'accept') await w.accepted(offer);
    if (mode === 'manual') await w.synced(accepted!);
    if (mode === 'sweep')
      expect((await runOfferSyncSweep(db, { clock: () => new Date('2026-11-05T04:00:00Z') })).synced).toContain(
        offer.id,
      );
  });
  expect(await w.read(offer.id)).toMatchObject({ syncStatus: 'success', hasPendingEntry: true });
});
