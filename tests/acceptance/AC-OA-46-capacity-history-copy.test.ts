import { randomUUID } from 'node:crypto';
import type { Authorizer } from '@italent/api';
import { type Db, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { endCapacity } from '../../apps/api/src/modules/establishment/capacity-service.js';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import {
  EST_NOW,
  establishmentSession,
  type Capacity,
  type CopyJob,
  type EstablishmentSession,
} from './AC-EST-support.js';
import { tenantApi, type RequestOptions } from './support/tenant-api.js';

const testDb = useTestDb();
const END = '2026-09-30';
const NEXT_PERIOD = '2027-01-01';

async function end(db: Db, session: EstablishmentSession, capacity: Capacity, date = END) {
  const { tenant, user } = session;
  await withTenant(db, tenant.id, (tx) =>
    endCapacity(
      tx,
      {
        tenantId: tenant.id,
        userId: user.id,
        timezone: tenant.timezone,
        now: EST_NOW,
        expectedRevision: capacity.revision,
        commandId: randomUUID(),
      },
      capacity.id,
      date,
    ),
  );
}

function restricted(db: Db, session: EstablishmentSession, orgIds: string[]) {
  let canView = true;
  const authorize: Authorizer = ({ action }) => action !== 'object.view' || canView;
  registerScopeProvider(authorize, {
    scope: async () => ({
      ...EMPTY_SCOPE,
      orgIds,
      hasDataPermission: true,
      terms: [{ dimension: 'organization', orgIds, personIds: [] }],
    }),
    authorize: async (request) => authorize(request),
    fields: async () =>
      new Set(['id', 'versionId', 'versionNo', 'revision', 'startDate', 'status', 'message', 'reason', 'attempts']),
  });
  const api = tenantApi(db, { authorize, clock: () => EST_NOW });
  return {
    revokeView: () => {
      canView = false;
    },
    request: (method: string, path: string, options: RequestOptions = {}) =>
      api.request(method, `/api/tenant/establishment${path}`, {
        ...options,
        tenant: session.tenant.id,
        user: session.user.id,
      }),
  };
}

async function raw(response: Response) {
  return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) };
}

it('AC-OA-46 结束后仍能读完整版本链；历史与详情使用同一对象范围、读权及字段权限', async () => {
  const { db } = testDb();
  const session = await establishmentSession(db, 'oa46-history');
  const org = await session.create('有权部门');
  const other = await session.create('范围外部门');
  const scheme = await session.scheme();
  const source = await session.capacity(org.id, scheme.id, { localCapacity: 27 });
  const outside = await session.capacity(other.id, scheme.id);
  await end(db, session, source);
  const path = `/capacities/${source.id}`;
  const outsidePath = `/capacities/${outside.id}`;
  const reader = restricted(db, session, [org.id]);

  expect((await reader.request('GET', path)).status).toBe(404);
  expect((await reader.request('GET', `${path}?asOf=2026-09-29`)).status).toBe(200);
  const history = await reader.request('GET', `${path}/versions`);
  expect(history.status, await history.clone().text()).toBe(200);
  const items = ((await history.json()) as { items: Record<string, unknown>[] }).items;
  expect(items).toMatchObject([
    { id: source.id, versionNo: 2, startDate: END, ended: true },
    { id: source.id, versionNo: 1, startDate: '2026-01-01', ended: false },
  ]);
  for (const item of items) {
    expect(item).not.toHaveProperty('localCapacity');
    expect(item).not.toHaveProperty('orgId');
  }
  const full = await session.request('GET', `${path}/versions`);
  expect(full.status).toBe(200);
  expect(await full.json()).toMatchObject({ items: [{ localCapacity: 27 }, { localCapacity: 27 }] });
  const scheduled = await session.request('PATCH', outsidePath, {
    ifMatch: outside.revision,
    body: { effectiveDate: '2026-11-01', localCapacity: 12 },
  });
  expect(scheduled.status).toBe(200);
  const allowedOutside = await session.request('GET', `${outsidePath}/versions`);
  expect(allowedOutside.status).toBe(200);
  expect(await allowedOutside.json()).toMatchObject({
    items: [{ startDate: '2026-11-01', localCapacity: 12 }, { startDate: '2026-01-01' }],
  });

  const denied = await raw(await reader.request('GET', outsidePath));
  expect(denied.status).toBe(404);
  expect(await raw(await reader.request('GET', `${outsidePath}/versions`))).toEqual(denied);
  expect(await raw(await reader.request('GET', `/capacities/${randomUUID()}/versions`))).toEqual(denied);

  reader.revokeView();
  const forbidden = await raw(await reader.request('GET', `${path}?asOf=2026-09-29`));
  expect(forbidden.status).toBe(403);
  expect(await raw(await reader.request('GET', `${path}/versions`))).toEqual(forbidden);
});

it('AC-EST-06 执行跳过排队后结束的来源；来源范围收窄仍拒绝，回执只给跳过数量', async () => {
  const { db } = testDb();
  const session = await establishmentSession(db, 'oa46-copy');
  const endedOrg = await session.create('已结束来源部门');
  const keptOrg = await session.create('仍有效来源部门');
  const scheme = await session.scheme({ name: '合成复制方案' });
  const ended = await session.capacity(endedOrg.id, scheme.id, { localCapacity: 27 });
  const kept = await session.capacity(keptOrg.id, scheme.id, { localCapacity: 13 });
  const queued = await session.request('POST', '/copy-jobs', {
    ifMatch: 0,
    body: { capacityIds: [ended.id, kept.id] },
  });
  expect(queued.status, await queued.clone().text()).toBe(202);
  const job = (await queued.json()) as CopyJob;
  const orgIds = [keptOrg.id];
  const reader = restricted(db, session, orgIds);
  const path = `/copy-jobs/${job.id}`;
  const idempotencyKey = randomUUID();
  const execute = (jobPath = path) =>
    reader.request('POST', `${jobPath}/execute`, { ifMatch: job.revision, body: {}, idempotencyKey });
  const unknown = await raw(await execute(`/copy-jobs/${randomUUID()}`));
  expect(unknown.status).toBe(404);
  expect(await raw(await execute())).toEqual(unknown);

  await end(db, session, ended);
  expect.soft(await raw(await execute())).toEqual(unknown);
  expect(await session.capacities({ periodStart: NEXT_PERIOD })).toEqual([]);

  orgIds.push(endedOrg.id);
  const result = await execute();
  expect(result.status, await result.clone().text()).toBe(200);
  const body = await result.text();
  expect(JSON.parse(body)).toMatchObject({
    status: 'succeeded',
    attempts: 1,
    message: expect.stringContaining('跳过 1'),
  });
  for (const hidden of [ended.id, kept.id, endedOrg.id, keptOrg.id, scheme.id, scheme.name]) {
    expect(body).not.toContain(hidden);
  }
  expect(await session.capacities({ periodStart: NEXT_PERIOD })).toEqual([
    expect.objectContaining({ orgId: keptOrg.id, localCapacity: 13 }),
  ]);
  const notices = await reader.request('GET', '/notifications');
  expect(notices.status).toBe(200);
  expect(await notices.text()).toContain('跳过 1');
  const replay = await execute();
  expect(replay.status, await replay.clone().text()).toBe(200);
  expect(await replay.json()).toEqual(JSON.parse(body));
  orgIds.pop();
  expect(await raw(await execute())).toEqual(unknown);
  expect(await raw(await reader.request('GET', path))).toEqual(unknown);
  expect(await raw(await reader.request('GET', `${path}/report`))).toEqual(unknown);
  const restrictedNotices = await reader.request('GET', '/notifications');
  expect(restrictedNotices.status).toBe(200);
  expect(await restrictedNotices.json()).toMatchObject({ items: [] });
});
