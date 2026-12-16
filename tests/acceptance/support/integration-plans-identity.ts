import { randomUUID } from 'node:crypto';
import { grantMembership, withTenant } from '@italent/db';
import { assignUserAppScope } from '../../../apps/api/src/modules/permission/data-scope-admin.js';
import { replaceObjectRows } from '../../../apps/api/src/modules/permission/profiles.js';
import {
  grantStandardProfile,
  installStandardProfiles,
  type InstalledProfile,
} from '../../../apps/api/src/modules/permission/standard-profiles.js';
import { loadObjectPermissions } from '../../../apps/api/src/modules/permission/subject.js';
import { now, PLAN, type World } from './integration-plans-world.js';
import { newUser } from './platform-api.js';
import { cmd, tenantApi } from './tenant-api.js';
import { uniqueSuffix } from './unique.js';

/** 租户内装标准身份，返回“人事专员”；用生产授权器，不走默认放行。 */
export async function installSpecialist(w: World): Promise<InstalledProfile> {
  const profiles = await withTenant(w.db, w.tenantId, (tx) =>
    installStandardProfiles(tx, { tenantId: w.tenantId, actorUserId: null, now, commandId: randomUUID() }),
  );
  return profiles.find(({ code }) => code === 'standard_hr_specialist')!;
}

/** 把该身份在融入对象上的字段权改成只授指定字段（真实授权数据，不替换授权器）。 */
export async function limitPlanFields(w: World, profile: InstalledProfile, fieldCodes: string[]) {
  await withTenant(w.db, w.tenantId, async (tx) => {
    const [current] = await loadObjectPermissions(tx, [profile.id], PLAN);
    await replaceObjectRows(tx, w.tenantId, profile.id, {
      ...current!,
      fields: fieldCodes.map((fieldCode) => ({ fieldCode, view: true, edit: false })),
    });
  });
}

/** 给新成员授该身份并按部门甲的行政范围授数据范围；返回只读 GET 客户端。 */
export async function specialistClient(w: World, profile: InstalledProfile) {
  const user = await newUser(w.db, `ZZ_BE16_R3_HR_${uniqueSuffix()}`);
  await grantMembership(w.db, { tenantId: w.tenantId, userId: user.id, expectedRevision: 0 }, cmd());
  await withTenant(w.db, w.tenantId, async (tx) => {
    const write = { tenantId: w.tenantId, userId: w.s.user.id, now, commandId: randomUUID() };
    await grantStandardProfile(
      tx,
      { tenantId: w.tenantId, actorUserId: null, now, commandId: randomUUID() },
      { userId: user.id, profile },
    );
    await assignUserAppScope(tx, write, user.id, 'TenantBase', 0, {
      kind: 'org_range',
      orgRanges: [{ orgId: w.orgA, dimension: 'admin', includeDescendants: true }],
    });
  });
  const api = tenantApi(w.db, { authorize: undefined, clock: () => now });
  const get = (path: string) =>
    api.request('GET', `/api/tenant/onboarding/integration${path}`, { user: user.id, tenant: w.tenantId });
  return Object.assign(get, { userId: user.id });
}
