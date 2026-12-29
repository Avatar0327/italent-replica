import { randomUUID } from 'node:crypto';
import { jobPositionVersions, jobPostObjects } from '@italent/db';
import { addDays } from '@italent/domain';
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
