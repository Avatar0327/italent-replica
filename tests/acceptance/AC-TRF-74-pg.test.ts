import { withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { lockOrganizationSettings } from '../../apps/api/src/modules/org/locks.js';
import { edit, landingState, rename } from './AC-ORG-38-support.js';
import { activationWorld } from './AC-TRF-activation-support.js';
import { waitForBlocked, withHeldLock } from './support/pg-interleave.js';

const database = useTestDb();

it.runIf(Boolean(process.env.TEST_DATABASE_URL))(
  'AC-TRF-74 重建与同员工组织联动按员工、业务头、组织顺序串行',
  async () => {
    const { db } = database();
    const w = await activationWorld(db, 'f036-pg-rebuild-org');
    const tenant = w.session.tenant.id;
    const { employee, hire } = await w.hired();
    const late = await w.approve(await w.apply(employee.id, '2026-10-05', {}), '2026-10-01T02:00:00Z');
    const org = await rename(w, w.from, '2026-10-07');
    w.session.setNow('2026-10-09T01:00:00Z');
    await edit(w, hire.id, { place: '更正地点' });

    await withHeldLock(
      {
        run: (fn) => withTenant(db, tenant, fn),
        take: (tx) => lockOrganizationSettings(tx, tenant),
      },
      async ({ track, release }) => {
        const sweep = track(w.runScheduler('2026-10-10T01:00:00Z'));
        await waitForBlocked(db, 1);
        const linkage = track(rename(w, org, '2026-10-11'));
        await waitForBlocked(db, 2);
        await release();
        expect(await sweep).toMatchObject({ activated: [late.id], failed: [], errors: [] });
        await linkage;
      },
    );

    const records = await w.session.records(employee.id, '2026-10-11');
    expect(records.map(({ kind, fields }) => [kind, fields.place])).toEqual([
      ['hire', '更正地点'],
      ['org_adjustment', '更正地点'],
      ['transfer', '更正地点'],
      ['org_adjustment', '更正地点'],
    ]);
    const after = await landingState(db, tenant, employee.id);
    expect(after.commands.filter(({ trigger }) => trigger === 'late-execution')).toEqual([
      { source: late.id, trigger: 'late-execution', targets: 0 },
    ]);
  },
  30_000,
);
