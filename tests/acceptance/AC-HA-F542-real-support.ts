import {
  createUser,
  grantMembership,
  permissionGrants,
  permissionProfileApps,
  permissionProfileFields,
  permissionProfileObjects,
  permissionProfiles,
  withTenant,
  type Db,
} from '@italent/db';
import { MODULE_OBJECTS, PERSONNEL_OBJECT } from '@italent/domain';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

/** F-542 真实授权器用例的共用夹具：造一个“看板查看权 + 人员 / 组织名称字段权”可按需授予的用户。 */
export const BOARD = 'TenantBase.HrStructure';
export const ORG = MODULE_OBJECTS.organization.code;
export { PERSONNEL_OBJECT };

export interface Rights {
  readonly person: boolean;
  readonly org: boolean;
}

/** 一个用户：看板查看权 +（按 rights）人员 / 组织对象查看权与 name 字段权；返回授权记录，供撤权用。 */
export async function user(db: Db, tenantId: string, rights: Rights) {
  const created = await createUser(db, { email: `f542-${uniqueSuffix()}@example.com`, displayName: 'F542' }, cmd());
  await grantMembership(db, { tenantId, userId: created.id, expectedRevision: 0 }, cmd());
  const grants = await withTenant(db, tenantId, async (tx) => {
    const objects = [BOARD, ...(rights.person ? [PERSONNEL_OBJECT] : []), ...(rights.org ? [ORG] : [])];
    const rows: string[] = [];
    for (const objectCode of objects) {
      const code = `${objectCode}-${uniqueSuffix()}`;
      const [profile] = await tx.insert(permissionProfiles).values({ tenantId, code, name: code }).returning();
      const profileId = profile!.id;
      await tx.insert(permissionProfileApps).values({ tenantId, profileId, appCode: 'TenantBase' });
      await tx
        .insert(permissionProfileObjects)
        .values({ tenantId, profileId, objectCode, canCreate: false, canUpdate: false, canDelete: false });
      if (objectCode !== BOARD) {
        await tx
          .insert(permissionProfileFields)
          .values({ tenantId, profileId, objectCode, fieldCode: 'name', canView: true, canEdit: false });
      }
      await tx.insert(permissionGrants).values({ tenantId, profileId, userId: created.id });
      rows.push(profileId);
    }
    return rows;
  });
  return { userId: created.id, grants };
}
