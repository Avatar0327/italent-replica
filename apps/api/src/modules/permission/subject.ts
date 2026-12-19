import { objectPermissionSets, permissionSet } from './sets.js';
import {
  managerIdentity,
  managerProfileId,
  defaultManagerPermissions,
  MANAGER_PROFILE_CODE,
  type ManagerQuery,
} from './manager-identity.js';
import { scopeRows } from './scope-hierarchy.js';
/**
 * 读取一个用户在当前租户的权限主体：有效的管理员身份（L2）+ 有效授权所对应身份的对象权限（L3）。
 * 每次请求都从库里重新读取（AGENTS.md §10「权限」：每次请求重验，撤权即生效，无缓存）。
 * 必须在 withTenant 事务内调用：RLS 保证只读到当前租户的数据。
 */
import {
  and,
  eq,
  permissionAdmins,
  permissionGrants,
  permissionProfileApps,
  permissionProfileButtons,
  permissionProfileFields,
  permissionProfileObjects,
  sql,
  type Tx,
} from '@italent/db';
import { inArray } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  type AdminRole,
  type ButtonLevel,
  type GrantedObjectPermission,
  isAdminRole,
  type ObjectPermission,
  type PermissionSubject,
  EVALUATION_APP,
  systemAdminDictionaryPermissions,
} from '@italent/domain';

export async function loadAdminRoles(tx: Tx, userId: string): Promise<AdminRole[]> {
  const rows = await tx
    .select({ role: permissionAdmins.role })
    .from(permissionAdmins)
    .where(and(eq(permissionAdmins.userId, userId), eq(permissionAdmins.status, 'active')));
  return permissionSet(rows.map((r) => r.role).filter(isAdminRole));
}

export async function loadActiveProfileIds(tx: Tx, userId: string): Promise<string[]> {
  const rows = await tx
    .select({ profileId: permissionGrants.profileId })
    .from(permissionGrants)
    .where(and(eq(permissionGrants.userId, userId), eq(permissionGrants.status, 'active')));
  return permissionSet(rows.map((r) => r.profileId));
}

/** 身份对象权限（按 身份 × 对象 一条，未合并）；objectCode 给定时只取该对象。 */
export async function loadObjectPermissions(
  tx: Tx,
  profileIds: readonly string[],
  objectCode?: string,
): Promise<ObjectPermission[]> {
  const rows = await loadObjectPermissionRows(tx, profileIds, objectCode);
  return rows.map(({ profileId: _profileId, ...permission }) => permission);
}

async function loadObjectPermissionRows(
  tx: Tx,
  profileIds: readonly string[],
  objectCode?: string,
  tenantId?: string,
): Promise<(ObjectPermission & { profileId: string })[]> {
  if (profileIds.length === 0) return [];
  const byObject = (table: { tenantId: AnyPgColumn; profileId: AnyPgColumn; objectCode: AnyPgColumn }) =>
    and(
      tenantId === undefined ? undefined : eq(table.tenantId, tenantId),
      inArray(table.profileId, [...profileIds]),
      objectCode === undefined ? undefined : eq(table.objectCode, objectCode),
    );
  const objects = await tx
    .select()
    .from(permissionProfileObjects)
    .where(byObject(permissionProfileObjects))
    .orderBy(permissionProfileObjects.profileId, permissionProfileObjects.objectCode);
  if (objects.length === 0) return [];
  const fields = await tx.select().from(permissionProfileFields).where(byObject(permissionProfileFields));
  const buttons = await tx.select().from(permissionProfileButtons).where(byObject(permissionProfileButtons));
  const same = (o: (typeof objects)[number]) => (r: { profileId: string; objectCode: string }) =>
    r.profileId === o.profileId && r.objectCode === o.objectCode;
  return objects.map((o) =>
    objectPermissionSets({
      profileId: o.profileId,
      objectCode: o.objectCode,
      dataOperations: { create: o.canCreate, update: o.canUpdate, delete: o.canDelete },
      fields: fields.filter(same(o)).map((f) => ({ fieldCode: f.fieldCode, view: f.canView, edit: f.canEdit })),
      buttons: buttons.filter(same(o)).map((b) => ({ buttonCode: b.buttonCode, level: b.level as ButtonLevel })),
    }),
  );
}

/** 用户有效授权带来的对象权限，各自带上所属身份登记的应用（判定应用边界用）。 */
export async function loadGrantedObjectPermissions(
  tx: Tx,
  userId: string,
  objectCode?: string,
  managerQuery?: ManagerQuery,
  managerActive?: boolean,
): Promise<GrantedObjectPermission[]> {
  // DEC-1383：沿 (tenant_id, code) 从目标编码起取首行，再核对完全相等，避免误用相邻身份。
  // 租户参数只求值一次。RLS 已固定 tenant_id，复合下界在租户内等价于 code >= 目标编码。
  const confirmationProfiles =
    managerQuery && managerActive !== undefined
      ? scopeRows<{ profileId: string; manager: boolean }>(
          await tx.execute(sql`
            SELECT profile_id AS "profileId", false AS manager FROM permission_grants
              WHERE tenant_id = ${managerQuery.tenantId} AND user_id = ${userId} AND status = 'active'
            UNION ALL SELECT id, true FROM (
              SELECT id, code FROM permission_profiles
              WHERE tenant_id = (SELECT ${managerQuery.tenantId}::uuid)
                AND (code, tenant_id) >= (${MANAGER_PROFILE_CODE}, current_tenant_id())
              ORDER BY code LIMIT 1
            ) AS candidate WHERE ${managerActive} AND code = ${MANAGER_PROFILE_CODE}
          `),
        )
      : undefined;
  const profileIds = confirmationProfiles
    ? permissionSet(confirmationProfiles.map((profile) => profile.profileId))
    : await loadActiveProfileIds(tx, userId);
  let defaults: GrantedObjectPermission[] = [];
  if (managerQuery) {
    const active = managerActive ?? (await managerIdentity(tx, managerQuery)).active;
    if (active) {
      const profileId = confirmationProfiles
        ? confirmationProfiles.find((profile) => profile.manager)?.profileId
        : await managerProfileId(tx, managerQuery.tenantId);
      if (profileId && !confirmationProfiles) profileIds.push(profileId);
      if (!profileId) defaults = defaultManagerPermissions().filter((p) => !objectCode || p.objectCode === objectCode);
    }
  }
  if (profileIds.length === 0) return defaults.map((permission) => objectPermissionSets(permission));
  const permissions = await loadObjectPermissionRows(tx, profileIds, objectCode, managerQuery?.tenantId);
  if (permissions.length === 0) return defaults.map((permission) => objectPermissionSets(permission));
  const apps = await tx
    .select({ profileId: permissionProfileApps.profileId, appCode: permissionProfileApps.appCode })
    .from(permissionProfileApps)
    .where(inArray(permissionProfileApps.profileId, profileIds));
  return [
    ...defaults.map((permission) => objectPermissionSets(permission)),
    ...permissions.map(({ profileId, ...permission }) => ({
      ...permission,
      profileApps: permissionSet(apps.filter((a) => a.profileId === profileId).map((a) => a.appCode)),
    })),
  ];
}

export async function loadSubject(
  tx: Tx,
  userId: string,
  objectCode?: string,
  managerQuery?: ManagerQuery,
  managerActive?: boolean,
): Promise<PermissionSubject> {
  const adminRoles = await loadAdminRoles(tx, userId);
  const objectPermissions = await loadGrantedObjectPermissions(tx, userId, objectCode, managerQuery, managerActive);
  // DEC-503：企业设置层的系统管理员在评定三个字典上有完整功能权限（“看全部”由 scope-resolver 同一份清单给出）；
  // 只限这三个对象，不是对业务对象的隐式管理员旁路。
  if (adminRoles.includes('system_admin'))
    objectPermissions.push(
      ...systemAdminDictionaryPermissions()
        .filter((permission) => !objectCode || permission.objectCode === objectCode)
        .map((permission) => objectPermissionSets({ ...permission, profileApps: [EVALUATION_APP] })),
    );
  return { adminRoles, objectPermissions };
}
