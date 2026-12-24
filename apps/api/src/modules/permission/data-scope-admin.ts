import { lockMemberUsers } from '../auth/session-resolver.js';
/** 管理单元与用户×应用范围：同事务写业务、不可变版本和审计；撤身份不回滚共享范围（DEC-043）。 */
import { permissionSet, permissionSnapshot } from './sets.js';
import { randomUUID } from 'node:crypto';
import {
  and,
  asc,
  eq,
  inArray,
  orgObjects,
  permissionMouOrgRefs,
  permissionMous,
  permissionProfileApps,
  permissionScopeApps,
  permissionScopeVersions,
  permissionUserAppScopes,
  pgErrorCode,
  sql,
  tenantMemberships,
  type Tx,
} from '@italent/db';
import { advisoryLock, asUuid } from '../../advisory-lock.js';
import { AppError } from '../../errors.js';
import { audit, type WriteContext } from './audit.js';
import type { GrantScopeInput, MouInput, OrgRangeInput, ScopeAssignment } from './data-scope-schemas.js';
import { revisionConflict } from './http.js';
import { assertActiveMember } from './members.js';
import { loadProfile } from './profiles.js';

type MouRow = typeof permissionMous.$inferSelect;
export interface ScopeView {
  readonly userId: string;
  readonly appCode: string;
  readonly kind: 'default' | 'mou' | 'org_range';
  readonly mouId: string | null;
  readonly revision: number;
  readonly orgRanges: readonly OrgRangeInput[];
}
const notFound = () => new AppError('NOT_FOUND', '数据范围对象不存在');

export async function recordScopeChange(
  tx: Tx,
  write: WriteContext,
  change: { objectType: string; objectId: string; revision: number; before: unknown; after: unknown },
): Promise<void> {
  const normalized = {
    ...change,
    before: permissionSnapshot(change.objectType, change.before),
    after: permissionSnapshot(change.objectType, change.after),
  };
  await tx.insert(permissionScopeVersions).values({
    ...normalized,
    tenantId: write.tenantId,
    commandId: write.commandId,
    createdAt: write.now,
  });
  await audit(tx, write, { ...normalized, action: `${change.objectType}.change` });
}

async function orgRefs(tx: Tx, mouId: string): Promise<OrgRangeInput[]> {
  const refs = await tx
    .select({
      orgId: permissionMouOrgRefs.orgId,
      dimension: permissionMouOrgRefs.dimension,
      includeDescendants: permissionMouOrgRefs.includeDescendants,
    })
    .from(permissionMouOrgRefs)
    .where(eq(permissionMouOrgRefs.mouId, mouId))
    .orderBy(asc(permissionMouOrgRefs.orgId));
  return permissionSet(refs as OrgRangeInput[], ['orgId', 'dimension']);
}

/**
 * lock = 'share'：引用方（用户范围改为该管理单元）以 FOR SHARE 读，与删除时的 FOR UPDATE 互斥——
 * 删除先提交则这里读到 deleted 而拒绝；引用先提交则删除的引用检查能看到它（R1-T15 引用检查）。
 */
export async function getMou(tx: Tx, id: string, lock?: 'share') {
  const query = tx.select().from(permissionMous).where(eq(permissionMous.id, id));
  const [row] = lock ? await query.for('share') : await query;
  if (!row || row.kind !== 'named' || row.status === 'deleted') throw notFound();
  return { ...row, orgRanges: await orgRefs(tx, id) };
}

/** 被授权引用（用户 × 应用范围选了它）或仍有下级的管理单元不能删除（R1-T15；06 §7.4）。 */
async function assertMouDeletable(tx: Tx, id: string) {
  const [inUse] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(permissionUserAppScopes)
    .where(and(eq(permissionUserAppScopes.mouId, id), eq(permissionUserAppScopes.kind, 'mou')));
  if (inUse && inUse.count > 0) {
    throw new AppError('CONFLICT', '管理单元已被用户授权引用，不能删除', { reason: 'MOU_IN_USE', scopes: inUse.count });
  }
  const [child] = await tx
    .select({ id: permissionMous.id })
    .from(permissionMous)
    .where(and(eq(permissionMous.parentId, id), sql`${permissionMous.status}<>'deleted'`))
    .limit(1);
  if (child) throw new AppError('CONFLICT', '管理单元还有下级，不能删除', { reason: 'MOU_HAS_CHILDREN' });
}

export async function listMous(tx: Tx, page: { limit: number; offset: number }) {
  return tx
    .select()
    .from(permissionMous)
    .where(and(eq(permissionMous.kind, 'named'), sql`${permissionMous.status}<>'deleted'`))
    .orderBy(asc(permissionMous.code), asc(permissionMous.id))
    .limit(page.limit)
    .offset(page.offset);
}

export const MOU_TREE_LIMIT = 5000;
export type MouTreeStatus = 'active' | 'disabled' | 'all';
export interface MouTreeNode {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly description: string;
  readonly status: 'active' | 'disabled';
  readonly revision: number;
  readonly parentId: string | null;
  readonly createdAt: Date;
  /** 命中筛选条件；false 表示只是为保持层级而带出的祖先。 */
  readonly matched: boolean;
  readonly children: MouTreeNode[];
}

/**
 * 管理单元树（F-474-5 #24，R1bd §2.11）：由服务端组装完整层级，前端不再靠分页平面列表拼树。
 * 可见集合与平面列表一致（配置对象，持 mou_manage）；已删除与虚拟管理单元永不出现；
 * 筛选命中节点连同祖先一并返回以保持层级。不返回被筛掉节点的数量，没有计数旁路。
 * 管理单元无显示顺序列（模型未记录），同级按编码排序。
 */
export async function listMouTree(tx: Tx, filter: { status: MouTreeStatus; q?: string }) {
  const rows = await tx
    .select()
    .from(permissionMous)
    .where(and(eq(permissionMous.kind, 'named'), sql`${permissionMous.status}<>'deleted'`))
    .orderBy(asc(permissionMous.code), asc(permissionMous.id))
    .limit(MOU_TREE_LIMIT + 1);
  if (rows.length > MOU_TREE_LIMIT) throw new AppError('VALIDATION_FAILED', '管理单元过多，无法组装整棵树');
  const needle = filter.q?.toLowerCase();
  const nodes = new Map<string, MouTreeNode>(
    rows.map((row) => [
      row.id,
      {
        id: row.id,
        code: row.code,
        name: row.name,
        description: row.description,
        status: row.status as 'active' | 'disabled',
        revision: row.revision,
        parentId: row.parentId,
        createdAt: row.createdAt,
        matched:
          (filter.status === 'all' || row.status === filter.status) &&
          (!needle || row.name.toLowerCase().includes(needle) || row.code.toLowerCase().includes(needle)),
        children: [],
      },
    ]),
  );
  const keep = new Set<string>();
  for (const node of nodes.values()) {
    for (let at: MouTreeNode | undefined = node.matched ? node : undefined; at && !keep.has(at.id);) {
      keep.add(at.id);
      at = at.parentId ? nodes.get(at.parentId) : undefined;
    }
  }
  const roots: MouTreeNode[] = [];
  for (const node of nodes.values()) {
    if (!keep.has(node.id)) continue;
    const parent = node.parentId ? nodes.get(node.parentId) : undefined;
    (parent ? parent.children : roots).push(node);
  }
  return { items: roots, total: keep.size };
}

async function validateRefs(tx: Tx, refs: readonly OrgRangeInput[]) {
  if (refs.length > 200) throw new AppError('VALIDATION_FAILED', '一次最多选择200个组织');
  const keys = new Set(refs.map((r) => `${r.orgId}:${r.dimension}`));
  if (keys.size !== refs.length) throw new AppError('VALIDATION_FAILED', '组织范围不能重复');
  const ids = [...new Set(refs.map((r) => r.orgId))];
  if (!ids.length) return;
  const rows = await tx.select({ id: orgObjects.id }).from(orgObjects).where(inArray(orgObjects.id, ids));
  if (rows.length !== ids.length) throw notFound();
}

async function replaceRefs(tx: Tx, tenantId: string, mouId: string, refs: readonly OrgRangeInput[]) {
  await tx.delete(permissionMouOrgRefs).where(eq(permissionMouOrgRefs.mouId, mouId));
  if (refs.length) await tx.insert(permissionMouOrgRefs).values(refs.map((ref) => ({ ...ref, tenantId, mouId })));
}

async function validateParent(tx: Tx, parentId: string | null, id?: string) {
  if (!parentId) return;
  const parent = await getMou(tx, parentId);
  if (parent.status !== 'active') throw notFound();
  if (parentId === id) throw new AppError('VALIDATION_FAILED', '管理单元不能形成循环');
  if (!id) return;
  const result = await tx.execute(sql`
    WITH RECURSIVE parents AS (
      SELECT id,parent_id,ARRAY[id] AS path FROM permission_mous WHERE id=${parentId}::uuid
      UNION ALL SELECT m.id,m.parent_id,p.path||m.id FROM permission_mous m JOIN parents p ON m.id=p.parent_id
      WHERE NOT m.id=ANY(p.path)
    ) SELECT id FROM parents WHERE id=${id}::uuid LIMIT 1
  `);
  const rows = Array.isArray(result) ? result : (result as { rows: unknown[] }).rows;
  if (rows.length) throw new AppError('VALIDATION_FAILED', '管理单元不能形成循环');
}

/** 管理单元层级的写入（新建、改上级、删除）串行化：A→B / B→A 并发改上级、删除父级与新建下级都不能各自通过检查。 */
export async function lockMouHierarchyOf(tx: Tx, tenantId: string) {
  await advisoryLock(tx, asUuid(tenantId), ':mou-hierarchy');
}
const lockMouHierarchy = (tx: Tx, write: WriteContext) => lockMouHierarchyOf(tx, write.tenantId);

export async function createMou(tx: Tx, write: WriteContext, input: MouInput, expectedRevision: number) {
  if (expectedRevision !== 0) throw revisionConflict(expectedRevision, 0);
  await validateRefs(tx, input.orgRanges);
  // 删除父级先持锁未提交时，新建下级在此等待，之后读到父级已删除而拒绝（R1-T15，astra 首审 P3）
  if (input.parentId) await lockMouHierarchy(tx, write);
  await validateParent(tx, input.parentId);
  const { orgRanges, ...fields } = input;
  let saved: MouRow;
  try {
    const [row] = await tx
      .insert(permissionMous)
      .values({ ...fields, tenantId: write.tenantId, createdAt: write.now })
      .returning();
    saved = row!;
  } catch (error) {
    if (pgErrorCode(error) === '23505') throw new AppError('CONFLICT', '管理单元编码已存在');
    throw error;
  }
  await replaceRefs(tx, write.tenantId, saved.id, orgRanges);
  const after = { ...saved, orgRanges: permissionSet(orgRanges, ['orgId', 'dimension']) };
  await recordScopeChange(tx, write, {
    objectType: 'permission_mou',
    objectId: saved.id,
    revision: 1,
    before: null,
    after,
  });
  return after;
}

export async function updateMou(
  tx: Tx,
  write: WriteContext,
  id: string,
  expectedRevision: number,
  input: MouInput | null,
) {
  await lockMouHierarchy(tx, write);
  const [row] = await tx.select().from(permissionMous).where(eq(permissionMous.id, id)).for('update');
  if (!row || row.kind !== 'named' || row.status === 'deleted') throw notFound();
  if (row.revision !== expectedRevision) throw revisionConflict(expectedRevision, row.revision);
  const before = { ...row, orgRanges: await orgRefs(tx, id) };
  if (input) {
    await validateRefs(tx, input.orgRanges);
    await validateParent(tx, input.parentId, id);
  } else {
    await assertMouDeletable(tx, id);
  }
  const revision = row.revision + 1;
  const fields = input
    ? {
        code: input.code,
        name: input.name,
        parentId: input.parentId,
        description: input.description,
        status: input.status,
      }
    : { status: 'deleted' as const };
  let saved: MouRow;
  try {
    const [result] = await tx
      .update(permissionMous)
      .set({ ...fields, revision })
      .where(eq(permissionMous.id, id))
      .returning();
    saved = result!;
  } catch (error) {
    if (pgErrorCode(error) === '23505') throw new AppError('CONFLICT', '管理单元编码已存在');
    throw error;
  }
  if (input) await replaceRefs(tx, write.tenantId, id, input.orgRanges);
  const after = { ...saved, orgRanges: permissionSet(input?.orgRanges ?? before.orgRanges, ['orgId', 'dimension']) };
  await recordScopeChange(tx, write, { objectType: 'permission_mou', objectId: id, revision, before, after });
  return after;
}

export async function getUserAppScope(tx: Tx, userId: string, appCode: string): Promise<ScopeView> {
  await assertActiveMember(tx, userId);
  const [row] = await tx
    .select()
    .from(permissionUserAppScopes)
    .where(and(eq(permissionUserAppScopes.userId, userId), eq(permissionUserAppScopes.appCode, appCode)));
  if (!row) return { userId, appCode, kind: 'default', mouId: null, revision: 0, orgRanges: [] };
  return {
    userId,
    appCode,
    kind: row.kind,
    mouId: row.mouId,
    revision: row.revision,
    orgRanges: row.mouId ? await orgRefs(tx, row.mouId) : [],
  };
}

async function virtualMou(
  tx: Tx,
  write: WriteContext,
  userId: string,
  appCode: string,
  refs: readonly OrgRangeInput[],
) {
  const [current] = await tx
    .select()
    .from(permissionMous)
    .where(
      and(
        eq(permissionMous.kind, 'virtual'),
        eq(permissionMous.ownerUserId, userId),
        eq(permissionMous.appCode, appCode),
      ),
    );
  const before = current ? { ...current, orgRanges: await orgRefs(tx, current.id) } : null;
  let saved: MouRow;
  if (current) {
    const [row] = await tx
      .update(permissionMous)
      .set({ revision: current.revision + 1, status: 'active' })
      .where(eq(permissionMous.id, current.id))
      .returning();
    saved = row!;
  } else {
    const [row] = await tx
      .insert(permissionMous)
      .values({
        tenantId: write.tenantId,
        kind: 'virtual',
        ownerUserId: userId,
        appCode,
        code: `virtual-${randomUUID()}`,
        name: '组织范围',
        createdAt: write.now,
      })
      .returning();
    saved = row!;
  }
  await replaceRefs(tx, write.tenantId, saved.id, refs);
  await recordScopeChange(tx, write, {
    objectType: 'permission_mou',
    objectId: saved.id,
    revision: saved.revision,
    before,
    after: { ...saved, orgRanges: refs },
  });
  return saved.id;
}

export async function assignUserAppScope(
  tx: Tx,
  write: WriteContext,
  userId: string,
  appCode: string,
  expectedRevision: number,
  input: ScopeAssignment,
): Promise<ScopeView> {
  await assertActiveMember(tx, userId);
  await lockMemberUsers(tx, write, [userId]);
  // 首次写无范围行可锁，锁成员行使首次并发同样得到明确 409。
  await tx
    .select({ id: tenantMemberships.id })
    .from(tenantMemberships)
    .where(eq(tenantMemberships.userId, userId))
    .for('update');
  const before = await getUserAppScope(tx, userId, appCode);
  if (before.revision !== expectedRevision) throw revisionConflict(expectedRevision, before.revision);
  const [app] = await tx.select().from(permissionScopeApps).where(eq(permissionScopeApps.appCode, appCode));
  const allowed =
    app?.allowedKinds ?? (appCode === 'TenantBase' ? ['default', 'mou', 'org_range'] : ['default', 'mou']);
  if (!allowed.includes(input.kind)) throw new AppError('VALIDATION_FAILED', '该应用不支持此范围类型');
  let mouId: string | null = null;
  if (input.kind === 'mou') {
    const mou = await getMou(tx, input.mouId, 'share');
    if (mou.status !== 'active') throw notFound();
    mouId = mou.id;
  } else if (input.kind === 'org_range') {
    await validateRefs(tx, input.orgRanges);
    mouId = await virtualMou(tx, write, userId, appCode, input.orgRanges);
  }
  const value = { tenantId: write.tenantId, userId, appCode, kind: input.kind, mouId, revision: before.revision + 1 };
  await tx
    .insert(permissionUserAppScopes)
    .values(value)
    .onConflictDoUpdate({
      target: [permissionUserAppScopes.tenantId, permissionUserAppScopes.userId, permissionUserAppScopes.appCode],
      set: { kind: value.kind, mouId, revision: value.revision },
    });
  const after = await getUserAppScope(tx, userId, appCode);
  await recordScopeChange(tx, write, {
    objectType: 'permission_user_app_scope',
    objectId: `${userId}:${appCode}`,
    revision: value.revision,
    before,
    after,
  });
  return after;
}

export async function applyGrantScopes(
  tx: Tx,
  write: WriteContext,
  userId: string,
  profileId: string,
  scopes: readonly GrantScopeInput[],
) {
  if (new Set(scopes.map((s) => s.appCode)).size !== scopes.length)
    throw new AppError('VALIDATION_FAILED', '同一应用只能设置一次范围');
  const apps = await tx
    .select({ appCode: permissionProfileApps.appCode })
    .from(permissionProfileApps)
    .where(eq(permissionProfileApps.profileId, profileId));
  for (const scope of scopes) {
    if (!apps.some((app) => app.appCode === scope.appCode)) throw new AppError('VALIDATION_FAILED', '身份不覆盖该应用');
    await assignUserAppScope(tx, write, userId, scope.appCode, scope.expectedRevision, scope);
  }
}

export async function grantScopePrefill(tx: Tx, userId: string, profileId: string) {
  await assertActiveMember(tx, userId);
  await loadProfile(tx, profileId);
  const apps = await tx
    .select({ appCode: permissionProfileApps.appCode })
    .from(permissionProfileApps)
    .where(eq(permissionProfileApps.profileId, profileId))
    .orderBy(asc(permissionProfileApps.appCode));
  const appCodes = apps.map((app) => app.appCode);
  const current = appCodes.length
    ? await tx
        .select()
        .from(permissionUserAppScopes)
        .where(and(eq(permissionUserAppScopes.userId, userId), inArray(permissionUserAppScopes.appCode, appCodes)))
    : [];
  const mouIds = [...new Set(current.flatMap((scope) => (scope.mouId ? [scope.mouId] : [])))];
  const refs = mouIds.length
    ? await tx
        .select()
        .from(permissionMouOrgRefs)
        .where(inArray(permissionMouOrgRefs.mouId, mouIds))
        .orderBy(asc(permissionMouOrgRefs.orgId))
    : [];
  const scopes = apps.map(({ appCode }) => {
    const row = current.find((scope) => scope.appCode === appCode);
    return {
      userId,
      appCode,
      kind: row?.kind ?? 'default',
      mouId: row?.mouId ?? null,
      revision: row?.revision ?? 0,
      orgRanges: permissionSet(
        refs
          .filter((ref) => ref.mouId === row?.mouId)
          .map(({ orgId, dimension, includeDescendants }) => ({ orgId, dimension, includeDescendants })),
        ['orgId', 'dimension'],
      ),
    };
  });
  return { sharedScopeNotice: '此范围由该用户在应用下的所有身份共享', scopes };
}
