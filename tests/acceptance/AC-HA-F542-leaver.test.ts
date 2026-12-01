import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { MOVEMENT_BASE, movementWorld } from './AC-HA-13b-support.js';
import {
  disclosureAuthorizer,
  fullGrant,
  ORGANIZATION_OBJECT,
  PERSONNEL_OBJECT,
  type DisclosureGrants,
} from './AC-HA-F542-support.js';
import { tenantApi } from './support/tenant-api.js';

/**
 * AC-HA-F542-20 B50 离职明细 × 组织版本有效期：离职人员的部门在离职后被设置了失效日。明细仍带离职前的部门 ID，
 * 组织名称按“asOf 当日最新版本，再判是否过期”披露：最后有效日给名称，次日为 null，不回退到更早的版本。
 */
const database = useTestDb();
const LAST_DAY = '2026-10-08';
const NEXT_DAY = '2026-10-09';
const grants: DisclosureGrants = { [PERSONNEL_OBJECT]: fullGrant(), [ORGANIZATION_OBJECT]: fullGrant() };

let w: Awaited<ReturnType<typeof movementWorld>>;

beforeAll(async () => {
  w = await movementWorld(database().db);
  const read = await w.call('GET', `/api/tenant/org/organizations/${w.H.id}`);
  expect(read.status, await read.clone().text()).toBe(200);
  const { revision } = (await read.json()) as { revision: number };
  const expire = await w.call('PATCH', `/api/tenant/org/organizations/${w.H.id}`, {
    ifMatch: revision,
    body: { stopDate: LAST_DAY, effectiveDate: '2026-10-06' },
  });
  expect(expire.status, await expire.clone().text()).toBe(200);
}, 300_000);

async function leavers(asOf: string) {
  const api = tenantApi(database().db, {
    authorize: disclosureAuthorizer(grants),
    clock: () => new Date('2026-10-06T01:00:00Z'),
  });
  const response = await api.request(
    'GET',
    `${MOVEMENT_BASE}/components/6.26?asOf=${asOf}&group=exit:2026-09&pageSize=50`,
    {
      user: w.who.user,
      tenant: w.tenantId,
    },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { items: Record<string, unknown>[] }).items;
}

describe('B50 离职明细：部门版本有效期边界', () => {
  it('AC-HA-F542-20 最后有效日给部门名称；次日部门 ID 不变、名称为 null（不回退旧版本）', async () => {
    const last = await leavers(LAST_DAY);
    expect(last).toHaveLength(1);
    expect(last[0]).toMatchObject({ employeeId: w.p.hidden.id, organizationId: w.H.id, organizationName: '范围外部' });
    const next = await leavers(NEXT_DAY);
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ employeeId: w.p.hidden.id, organizationId: w.H.id, organizationName: null });
    expect(next[0]).toMatchObject({ employeeName: '范围外离职' });
  });
});
