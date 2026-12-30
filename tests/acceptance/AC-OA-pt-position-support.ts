import { randomUUID } from 'node:crypto';
import { jobPositionVersions, jobPostObjects } from '@italent/db';
import { addDays } from '@italent/domain';
import { createJobObject, updateJobObject } from '../../apps/api/src/modules/job/write-service.js';
import { BASE } from './AC-OA-head-support.js';
import type { PtCrudWorld } from './AC-OA-pt-crud-support.js';

type SeedVersion = Pick<
  typeof jobPositionVersions.$inferSelect,
  'id' | 'tenantId' | 'objectId' | 'postId' | 'orgId' | 'versionNo' | 'name' | 'code' | 'startDate'
>;

/** 给已有的合成职位对象补一版，日期取同一单据夹具。 */
export async function seedPositionVersion(w: PtCrudWorld, objectId: string, orgId: string): Promise<SeedVersion> {
  const tenantId = w.tenant.id;
  const postId = randomUUID();
  const first = {
    id: randomUUID(),
    tenantId,
    objectId,
    postId,
    orgId,
    versionNo: 1,
    name: '合成职位',
    code: objectId,
    startDate: addDays(w.head().effectiveDate, -3),
  };
  await w.inTenant(async (tx) => {
    await tx.insert(jobPostObjects).values({ id: postId, tenantId });
    await tx.insert(jobPositionVersions).values(first);
  });
  return first;
}

const jobContext = (w: PtCrudWorld, expectedRevision: number) => ({
  tenantId: w.tenant.id,
  userId: w.hr.id,
  timezone: w.tenant.timezone,
  now: w.clock(),
  commandId: randomUUID(),
  expectedRevision,
});

async function post(w: PtCrudWorld) {
  const input = { name: randomUUID(), startDate: addDays(w.head().effectiveDate, -3) };
  return w.inTenant((tx) => createJobObject(tx, jobContext(w, 0), 'posts', input));
}

/** 先合法建行，再通过职务体系变更职位。版本日期均相对单据生效日。 */
export async function position(w: PtCrudWorld, orgId: string) {
  const { id: postId, startDate } = await post(w);
  const input = { name: randomUUID(), postId, orgId, startDate };
  const { id } = await w.inTenant((tx) => createJobObject(tx, jobContext(w, 0), 'positions', input));
  let revision = 1;
  async function next(patch: { enabled?: boolean; orgId?: string; stopDate?: string; effectiveDate?: string }) {
    const effectiveDate = patch.stopDate ?? w.head().effectiveDate;
    const saved = await w.inTenant((tx) =>
      updateJobObject(tx, jobContext(w, revision), 'positions', id, { effectiveDate, ...patch }),
    );
    revision = saved.revision;
  }
  return { id, next };
}

export async function positionItem(w: PtCrudWorld, id: string, owner: { orgId: string } | { orgItemId: string }) {
  const path = `${BASE}/${id}/position-items`;
  const ifMatch = (await w.stored(id))!.revision;
  const body = { adjustType: 1, name: '合成职位', postId: (await post(w)).id, ...owner };
  const response = await w.call('POST', path, { ifMatch, body });
  const { items } = await w.json<{ items: [{ id: string }] }>(response, 201);
  const itemId = items[0].id;
  const move = async (orgId: string) => {
    const revision = (await w.stored(id))!.revision;
    await w.json(await w.call('PATCH', `${path}/${itemId}`, { ifMatch: revision, body: { orgId } }));
  };
  return { id: itemId, move };
}
