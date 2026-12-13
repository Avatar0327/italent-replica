/**
 * L2 企业管理员记录（06 §2、§2.1）：一个用户 × 一个管理员身份，附「可授权管理员身份」与「可授权业务身份」两个集合。
 * 授出上限（REQ-PRM-001 R1、R2）：只能建 / 改自己可授权的管理员身份；交出的可授权集合不得超出自己的集合。
 */
import {
  and,
  asc,
  eq,
  pgErrorCode,
  type PermissionAdmin,
  permissionAdminGrantableProfiles,
  permissionAdminGrantableRoles,
  permissionAdmins,
  permissionProfiles,
  sql,
  type Tx,
} from '@italent/db';
import { type AdminRole, hasAdminCapability, isAdminRole } from '@italent/domain';
import { inArray } from 'drizzle-orm';
import { advisoryLock, asUuid } from '../../advisory-lock.js';
import type { CommandGuard } from '../../commands.js';
import { AppError } from '../../errors.js';
import { audit, type WriteContext } from './audit.js';
import { assertNotAutoHeld } from './auto-held.js';
import { accountMatch, hasMou, mousOfUsers, type UserMou } from './enterprise-lists.js';
import { revisionConflict } from './http.js';
import { assertActiveMember } from './members.js';
import { scopeRows } from './scope-hierarchy.js';
import { listDepartmentFilter, listPersonField, listPersons, type ListPersonAccess } from './person-list-projection.js';
import { userLabels } from './tenant-users.js';

export interface PermissionAdminView {
  readonly id: string;
  readonly userId: string;
  readonly role: AdminRole;
  readonly status: 'active' | 'revoked';
  readonly revision: number;
  readonly contractConfiguration: boolean;
  readonly grantableAdminRoles: AdminRole[];
  readonly grantableProfileIds: string[];
}

export interface GrantableSets {
  readonly contractConfiguration?: boolean;
  readonly grantableAdminRoles: readonly AdminRole[];
  readonly grantableProfileIds: readonly string[];
}

/** 某用户全部有效管理员记录的可授权集合并集（多管理员身份取并集）。 */
export async function grantableSetsOf(
  tx: Tx,
  userId: string,
): Promise<{ roles: Set<AdminRole>; profiles: Set<string>; heldRoles: Set<AdminRole> }> {
  // DEC-1266：每条管理员记录与两类授权共用一个语句快照，分别聚合以免角色和业务身份相乘。
  const records = scopeRows<{ role: string; roles: string[]; profiles: string[] }>(
    await tx.execute(sql`SELECT a.role,
      ARRAY(SELECT r.role FROM permission_admin_grantable_roles r WHERE r.admin_id = a.id) AS roles,
      ARRAY(SELECT p.profile_id::text FROM permission_admin_grantable_profiles p WHERE p.admin_id = a.id) AS profiles
      FROM permission_admins a WHERE a.user_id = ${userId} AND a.status = 'active'`),
  );
  return {
    roles: new Set(records.flatMap((r) => r.roles).filter(isAdminRole)),
    profiles: new Set(records.flatMap((r) => r.profiles)),
    heldRoles: new Set(records.map((r) => r.role).filter(isAdminRole)),
  };
}

/** 管理员列表行：管理员记录 + 用户 / 创建信息 / 管理单元投影（F-474-5 #23）。 */
export interface AdminListRow extends PermissionAdminView {
  readonly canRevoke: boolean;
  readonly department?: { readonly id: string; readonly name: string | null } | null;
  readonly displayName: string;
  readonly email: string;
  readonly mous: UserMou[];
  readonly createdAt: string;
  readonly createdBy: { readonly userId: string; readonly displayName: string } | null;
}

export const ADMIN_LIST_UNRECORDED = [] as const;

export interface AdminListQuery {
  readonly departmentId?: string;
  readonly role?: AdminRole;
  readonly mouId?: string | readonly string[];
  readonly q?: string;
  readonly limit: number;
  readonly offset: number;
}

/** 总数与当页同一个 where（只含有效管理员记录）。 */
export async function listAdmins(
  tx: Tx,
  query: AdminListQuery,
  access: ListPersonAccess,
): Promise<{ items: AdminListRow[]; total: number }> {
  const where = and(
    eq(permissionAdmins.status, 'active'),
    query.departmentId
      ? await listDepartmentFilter(tx, access, permissionAdmins.userId, query.departmentId)
      : undefined,
    query.role ? eq(permissionAdmins.role, query.role) : undefined,
    query.mouId ? hasMou(permissionAdmins.userId, query.mouId) : undefined,
    query.q ? accountMatch(permissionAdmins.userId, query.q) : undefined,
  );
  const rows = await tx
    .select()
    .from(permissionAdmins)
    .where(where)
    .orderBy(asc(permissionAdmins.createdAt), asc(permissionAdmins.id))
    .limit(query.limit)
    .offset(query.offset);
  const [count] = await tx
    .select({ total: sql<number>`count(*)::int` })
    .from(permissionAdmins)
    .where(where);
  const labels = await userLabels(
    tx,
    rows.flatMap((r) => (r.createdBy ? [r.userId, r.createdBy] : [r.userId])),
  );
  const mous = await mousOfUsers(
    tx,
    rows.map((r) => r.userId),
  );
  const people = await listPersons(
    tx,
    access,
    rows.map((row) => row.userId),
  );
  // 同一事务连接上逐条查询，不并发；条数 = 本页行数，有界
  const items: AdminListRow[] = [];
  const actor = await grantableSetsOf(tx, access.context.userId);
  for (const row of rows) {
    items.push({
      canRevoke: canRevoke(actor, row),
      ...(await viewOf(tx, row)),
      ...(listPersonField(access, 'orgFullName') ? { department: people.get(row.userId)?.department ?? null } : {}),
      displayName: labels.get(row.userId)?.displayName ?? '',
      email: labels.get(row.userId)?.email ?? '',
      mous: mous.get(row.userId) ?? [],
      createdAt: row.createdAt.toISOString(),
      createdBy: row.createdBy
        ? { userId: row.createdBy, displayName: labels.get(row.createdBy)?.displayName ?? '' }
        : null,
    });
  }
  return { items, total: count?.total ?? 0 };
}

export async function getAdmin(tx: Tx, id: string): Promise<PermissionAdminView> {
  return viewOf(tx, await loadAdmin(tx, id));
}

export interface NewAdmin extends GrantableSets {
  readonly userId: string;
  readonly role: AdminRole;
}

type AdminContext = Pick<WriteContext, 'tenantId' | 'userId'>;
type AdminActor = Awaited<ReturnType<typeof grantableSetsOf>>;

export const lockAdminRecords = (tx: Tx, tenantId: string) =>
  advisoryLock(tx, 'permission.admin.revoke:', asUuid(tenantId));

/**
 * 任命、撤销、PUT：先锁租户行 SHARE，PUT 与任命再按 ID 取齐引用的业务身份 KEY SHARE（外键），
 * 然后取租户管理员事务锁 → users → tenant_memberships → 管理员记录；停用、移出也须在账号锁前取同一把锁。
 * F-657 / DEC-1267：接管业务锁全部先于租户管理员事务锁（下表“管理锁”）。跨租户每阶段按租户 ID 升序取齐。
 * | 路径 | 取锁顺序 | 核对 |
 * | --- | --- | --- |
 * | 任命 | 租户 SHARE → 管理锁 → 操作者账号、成员 SHARE → 插入管理员 | 符合 |
 * | 撤销 | 租户 SHARE → 管理锁 → 操作者账号、成员 SHARE → 目标管理员 UPDATE | 符合 |
 * | PUT /admins/:id | 租户 SHARE → 业务身份按 ID KEY SHARE → 管理锁 → 账号、成员 SHARE → 锁内复核管理能力与可授范围（含重放）→ 目标 UPDATE | 符合 |
 * | 租户停用 | 租户 SHARE → 自动接管 → 管理锁 → 账号 SHARE → 成员 NO KEY UPDATE → 管理员行 SHARE | 符合 |
 * | 移出租户 | 与租户停用同走 revokeMembership | 符合 |
 * | 全局停用 | 租户 SHARE → 接管业务预锁 → 管理锁 → 账号 NO KEY UPDATE → 成员、管理员行 SHARE → 接管锁实例 | 符合 |
 * | 离职即时、调度及重试 | 来源租户并入全局停用；账号锁内复核配置，接管后写回任务 | 接管同上 |
 * | 自动接管 | 关派单闸 → Offer 批量单头、Offer → 员工闭包（全局并入关联员工，锁内复核）→ 其余业务行及组织资源 → 实例；全局预锁到资源为止，漏项回滚 | 自身不取管理锁 |
 * | 单份、批量 Offer | 批量单头按 ID → 子项与单份 Offer 合并按 ID → 实例 | 无主体也预锁 |
 * | Offer 失效、删除 | 批量单头按 ID → 单内全部子项与本 Offer 合并按 ID → 仅失效且存在关联待入职时锁员工及业务头
 *   → 作废审批（子项重入）→ 实例 | 与全局停用同序 |
 * | 手动异常交接 | 员工闭包 → 批量业务及所需组织资源 → 登记替代人、重发流程 → 逐单业务及实例 | 无管理锁 |
 * | 隔离恢复对账 | 可选登记替代人 → 自动接管（不结算） | 无管理锁 |
 * | 审批流转、盲审、加签及会签恢复 | 业务及实例 → 只读候选管理员、试取共享派单闸 | 无管理锁 |
 * | 开通、补装标准身份 | 开通插入管理员；补装锁 → 安装身份 → 管理员行 UPDATE | 均不进接管 |
 */
async function lockAdminActor(tx: Tx, ctx: AdminContext, profileIds: readonly string[] = []) {
  await tx.execute(sql`SELECT tenant_lock_account(NULL)`);
  if (profileIds.length) {
    await tx
      .select({ id: permissionProfiles.id })
      .from(permissionProfiles)
      .where(inArray(permissionProfiles.id, [...profileIds]))
      .orderBy(asc(permissionProfiles.id))
      .for('key share');
  }
  await lockAdminRecords(tx, ctx.tenantId);
  await tx.execute(sql`SELECT tenant_lock_account(${ctx.userId}::uuid)`);
  // 等锁后用新语句复核。管理员记录在移出/停用后仍可能保留，不能单凭该记录放行台账重放。
  const member = await tx.execute(sql`SELECT 1 FROM tenant_memberships m
    WHERE m.user_id=${ctx.userId} AND m.status='active'
    AND EXISTS (SELECT 1 FROM tenant_member_accounts(ARRAY[m.user_id]) u WHERE u.status='active')
    FOR SHARE OF m`);
  if (!scopeRows(member).length) throw new AppError('FORBIDDEN', '操作者不是有效租户成员');
}

export function createAdminGuard(ctx: AdminContext, input: NewAdmin): CommandGuard {
  return {
    async before(tx) {
      await lockAdminActor(tx, ctx, input.grantableProfileIds);
      const actor = await grantableSetsOf(tx, ctx.userId);
      if (!hasAdminCapability(actor.heldRoles, 'admin_manage')) throw new AppError('FORBIDDEN', '无权任命管理员');
      await assertCanDelegate(tx, actor, input.role, input);
      await assertContractConfigurationGrant(tx, ctx.userId, input.contractConfiguration ?? false);
    },
  };
}

export async function createAdmin(tx: Tx, write: WriteContext, input: NewAdmin): Promise<PermissionAdminView> {
  await assertActiveMember(tx, input.userId);
  let row: PermissionAdmin | undefined;
  try {
    [row] = await tx
      .insert(permissionAdmins)
      .values({
        tenantId: write.tenantId,
        userId: input.userId,
        role: input.role,
        createdBy: write.userId,
        contractConfiguration: input.contractConfiguration ?? false,
      })
      .returning();
  } catch (error) {
    if (pgErrorCode(error) === '23505') throw new AppError('CONFLICT', '该用户已持有此管理员身份');
    throw error;
  }
  await writeGrantableSets(tx, write.tenantId, row!.id, input);
  const created = await viewOf(tx, row!);
  await audit(tx, write, {
    action: 'permission_admin.create',
    objectType: 'permission_admin',
    objectId: created.id,
    before: null,
    after: created,
  });
  return created;
}

export interface AdminUpdate extends GrantableSets {
  readonly adminId: string;
  readonly expectedRevision: number;
}

function canRevoke(actor: AdminActor, row: PermissionAdmin) {
  return (
    hasAdminCapability(actor.heldRoles, 'admin_manage') &&
    actor.roles.has(row.role as AdminRole) &&
    (!row.contractConfiguration || actor.heldRoles.has('tenant_admin'))
  );
}

export function revokeGuard(ctx: AdminContext, id: string): CommandGuard {
  return {
    async before(tx) {
      await lockAdminActor(tx, ctx);
      const row = await loadAdmin(tx, id, true);
      if (!canRevoke(await grantableSetsOf(tx, ctx.userId), row))
        throw new AppError('FORBIDDEN', '无权撤销该管理员身份');
    },
  };
}

export async function revokeAdmin(
  tx: Tx,
  write: WriteContext,
  change: Pick<AdminUpdate, 'adminId' | 'expectedRevision'>,
) {
  const row = await loadAdmin(tx, change.adminId);
  if (row.status !== 'active') throw new AppError('NOT_FOUND', '管理员记录不存在');
  if (row.revision !== change.expectedRevision) throw revisionConflict(change.expectedRevision, row.revision);
  if (row.role === 'tenant_admin') {
    const others = await tx.execute(sql`SELECT 1 FROM permission_admins a
      JOIN tenant_memberships m ON m.tenant_id=a.tenant_id AND m.user_id=a.user_id
      WHERE a.role='tenant_admin' AND a.status='active' AND a.id<>${row.id} AND m.status='active'
      AND EXISTS (SELECT 1 FROM tenant_member_accounts(ARRAY[a.user_id]) u WHERE u.status='active') LIMIT 1`);
    if (!scopeRows(others).length)
      throw new AppError('CONFLICT', '必须保留至少一名租户管理员', { reason: 'LAST_TENANT_ADMIN' });
  }
  const before = await viewOf(tx, row);
  const after = { ...before, status: 'revoked' as const, revision: row.revision + 1 };
  await tx
    .update(permissionAdmins)
    .set({ status: after.status, revision: after.revision, updatedAt: write.now })
    .where(eq(permissionAdmins.id, row.id));
  await audit(tx, write, {
    action: 'permission_admin.revoke',
    objectType: 'permission_admin',
    objectId: row.id,
    before,
    after,
  });
  return { id: row.id, status: after.status, revision: after.revision };
}

/**
 * PUT 的事务守卫（执行与台账重放同走）：等管理员锁之后才复核操作者的现行管理能力和可授范围。
 * 不查版本与状态：重放时记录已被本命令推进，版本冲突仍由执行路径判定。
 */
export function updateGuard(ctx: AdminContext, change: AdminUpdate): CommandGuard {
  return {
    async before(tx) {
      await lockAdminActor(tx, ctx, change.grantableProfileIds);
      const actor = await grantableSetsOf(tx, ctx.userId);
      if (!hasAdminCapability(actor.heldRoles, 'admin_manage')) throw new AppError('FORBIDDEN', '无权编辑管理员');
      const row = await loadAdmin(tx, change.adminId, true);
      await assertCanDelegate(tx, actor, row.role as AdminRole, change);
    },
  };
}

/** 整体替换可授权集合，revision + 1。调用方须已通过 updateGuard。 */
export async function updateAdmin(tx: Tx, write: WriteContext, change: AdminUpdate): Promise<PermissionAdminView> {
  const current = await loadAdmin(tx, change.adminId, true);
  if (current.status !== 'active') throw new AppError('NOT_FOUND', '管理员记录不存在');
  if (current.revision !== change.expectedRevision) throw revisionConflict(change.expectedRevision, current.revision);
  if (change.contractConfiguration !== undefined && change.contractConfiguration !== current.contractConfiguration)
    await assertContractConfigurationGrant(tx, write.userId, true);
  const before = await viewOf(tx, current);
  await tx.delete(permissionAdminGrantableRoles).where(eq(permissionAdminGrantableRoles.adminId, current.id));
  await tx.delete(permissionAdminGrantableProfiles).where(eq(permissionAdminGrantableProfiles.adminId, current.id));
  await writeGrantableSets(tx, write.tenantId, current.id, change);
  const [saved] = await tx
    .update(permissionAdmins)
    .set({
      revision: current.revision + 1,
      updatedAt: write.now,
      ...(change.contractConfiguration !== undefined ? { contractConfiguration: change.contractConfiguration } : {}),
    })
    .where(and(eq(permissionAdmins.id, current.id), eq(permissionAdmins.revision, current.revision)))
    .returning();
  if (!saved) throw revisionConflict(change.expectedRevision, undefined);
  const after = await viewOf(tx, saved);
  await audit(tx, write, {
    action: 'permission_admin.update',
    objectType: 'permission_admin',
    objectId: current.id,
    before,
    after,
  });
  return after;
}

/**
 * 授出上限：被管理的管理员身份须在操作者的可授权管理员身份内（R2）；交出的可授权集合不得超出操作者自己的集合（R1）。
 * 租户管理员例外：可把任意本租户身份放进可授权业务身份集合——否则新建身份永远无人可授（原站 FAQ
 * “新建和复制的身份，为什么授权时选择不到”说明新身份须另行加入）。
 * TODO(需取证 #5)：新建身份进入管理员可授权集合的原站路径（谁能加、能否加给自己）。
 */
async function assertCanDelegate(tx: Tx, actor: AdminActor, role: AdminRole, sets: GrantableSets): Promise<void> {
  const outside = <T>(values: readonly T[], allowed: Set<T>) => values.filter((v) => !allowed.has(v));
  if (!actor.roles.has(role) || outside(sets.grantableAdminRoles, actor.roles).length > 0) {
    throw new AppError('FORBIDDEN', '只能授予可授权范围内的管理员身份', { reason: 'ADMIN_ROLE_NOT_GRANTABLE' });
  }
  await assertProfilesExist(tx, sets.grantableProfileIds);
  // DEC-402③：自动持有的身份不进任何管理员的可授权集合，租户管理员也一样
  await assertNotAutoHeld(tx, sets.grantableProfileIds);
  if (actor.heldRoles.has('tenant_admin')) return;
  const extra = outside(sets.grantableProfileIds, actor.profiles);
  if (extra.length > 0) {
    throw new AppError('FORBIDDEN', '只能交出自己可授权的业务身份', {
      reason: 'PROFILE_NOT_GRANTABLE',
      profileIds: extra,
    });
  }
}

async function assertProfilesExist(tx: Tx, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const rows = await tx
    .select({ id: permissionProfiles.id })
    .from(permissionProfiles)
    .where(inArray(permissionProfiles.id, [...ids]));
  if (rows.length !== new Set(ids).size) throw new AppError('VALIDATION_FAILED', '可授权业务身份中有不存在的身份');
}

export async function writeGrantableSets(
  tx: Tx,
  tenantId: string,
  adminId: string,
  sets: GrantableSets,
): Promise<void> {
  const roles = [...new Set(sets.grantableAdminRoles)];
  const profiles = [...new Set(sets.grantableProfileIds)];
  if (roles.length > 0) {
    await tx.insert(permissionAdminGrantableRoles).values(roles.map((role) => ({ tenantId, adminId, role })));
  }
  if (profiles.length > 0) {
    await tx
      .insert(permissionAdminGrantableProfiles)
      .values(profiles.map((profileId) => ({ tenantId, adminId, profileId })));
  }
}

async function loadAdmin(tx: Tx, id: string, forUpdate = false): Promise<PermissionAdmin> {
  const query = tx.select().from(permissionAdmins).where(eq(permissionAdmins.id, id));
  const [row] = forUpdate ? await query.for('update') : await query;
  if (!row) throw new AppError('NOT_FOUND', '管理员记录不存在');
  return row;
}

export async function viewOf(tx: Tx, row: PermissionAdmin): Promise<PermissionAdminView> {
  const roles = await tx
    .select()
    .from(permissionAdminGrantableRoles)
    .where(eq(permissionAdminGrantableRoles.adminId, row.id));
  const profiles = await tx
    .select()
    .from(permissionAdminGrantableProfiles)
    .where(eq(permissionAdminGrantableProfiles.adminId, row.id));
  return {
    id: row.id,
    userId: row.userId,
    role: row.role as AdminRole,
    contractConfiguration: row.contractConfiguration,
    status: row.status,
    revision: row.revision,
    grantableAdminRoles: roles
      .map((r) => r.role)
      .filter(isAdminRole)
      .sort(),
    grantableProfileIds: profiles.map((p) => p.profileId).sort(),
  };
}

/** DEC-180①：只有租户管理员可以增减“合同配置”，其他管理员不能转授。 */
async function assertContractConfigurationGrant(tx: Tx, actorUserId: string, changing: boolean) {
  if (!changing) return;
  if (!(await grantableSetsOf(tx, actorUserId)).heldRoles.has('tenant_admin'))
    throw new AppError('FORBIDDEN', '只有租户管理员可以授予或撤销合同配置');
}
