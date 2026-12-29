import { holdTenant } from '../auth/session-resolver.js';
/**
 * 权限模块提供给人员建档 / 入职写入路径的端口（DEC-128，AC-PRM-31/32；06 §9）：
 * 租户内用户与人员一一对应、由建档产生——建立人员档案或办理入职时，在调用方的同一事务里自动创建并绑定租户用户，
 * 按登录邮箱复用已有全局账号。permission_user_person_links 只由这里写入（导入北森数据时的一次性对应另走初始化，
 * DEC-128）；不提供手工绑定或改绑入口，数据库层也收回了应用角色的 UPDATE 权限（迁移 0032）。
 * 账号启用状态（users.status）与在职状态（任职记录）相互独立：这里不看在职状态，也不改账号状态。
 */
import { eq, permissionUserPersonLinks, pgErrorCode, sql, tenantMemberships, type Tx } from '@italent/db';
import { advisoryLock, asUuid } from '../../advisory-lock.js';
import { AppError } from '../../errors.js';
import { auditActor } from '../../system-actor.js';
import { audit, type WriteContext } from './audit.js';
import { scopeRows } from './scope-hierarchy.js';
import {
  accountLogin,
  getTenantUser,
  insertMembership,
  memberSnapshot,
  provisionAccount,
  updateMembership,
} from './tenant-users.js';

/** 同一账号的并发建档串行化（租户 × 账号）。 */
export async function lockPersonLink(tx: Tx, tenantId: string, userId: string): Promise<void> {
  await advisoryLock(tx, asUuid(tenantId), ':person-link:', asUuid(userId));
}

/**
 * 重聘改账号前先取锁：租户行 → users（NO KEY UPDATE），与移出租户 / 停租同序（设计 §5.5.3）。
 * 调用方须已取完员工、组织锁等业务锁：账号锁不得早于组织锁，否则与首次入职（先组织锁后账号锁）成环。
 */
export async function lockBoundAccount(tx: Tx, userId: string, ctx?: WriteContext): Promise<void> {
  if (ctx && (await holdTenant(tx, ctx, userId)) !== undefined) return;
  await tx.execute(sql`SELECT tenant_lock_account(${userId}::uuid, true)`);
}

export interface EmployeeUserRequest {
  readonly employeeId: string;
  /** 登录邮箱；建立人员档案时可暂无，办理入职前必须补齐（DEC-140）。 */
  readonly loginEmail?: string | undefined;
  /** 新建全局账号时的显示名（人员姓名）；复用已有账号时不改。 */
  readonly displayName: string;
  /**
   * 办理入职（含重聘、入职申请）时为 true：人员尚未绑定用户又没给登录邮箱即拒绝并提示补填，
   * 保证入职完成的员工一定已有租户用户并绑定档案（DEC-140，落实 DEC-128）。
   */
  readonly accountRequired?: boolean;
}

export interface EmployeeUser {
  readonly userId: string;
  readonly created: boolean;
}

const conflict = (reason: string, message: string) => new AppError('CONFLICT', message, { reason });

/**
 * 确保该人员有绑定的租户用户：已绑定 → 不改绑（给了不同的登录邮箱即 409），成员关系已被移出的在（重新）入职时恢复；
 * 未绑定且给了登录邮箱 → 找到或新建全局账号、建 / 恢复成员关系（用户类型 = 内部员工；原为外部用户的自动转换，
 * DEC-158）并绑定；
 * 未绑定也没给登录邮箱 → 建档时暂不建用户，入职时拒绝（DEC-140）。
 * @returns 绑定的用户；建档时未绑定且没有登录邮箱为 null
 */
export async function provisionEmployeeUser(
  tx: Tx,
  write: WriteContext,
  request: EmployeeUserRequest,
): Promise<EmployeeUser | null> {
  const [bound] = await tx
    .select()
    .from(permissionUserPersonLinks)
    .where(eq(permissionUserPersonLinks.employeeId, request.employeeId));
  if (bound) return keepBinding(tx, write, bound.userId, request);
  if (!request.loginEmail) {
    if (!request.accountRequired) return null;
    throw new AppError('VALIDATION_FAILED', '办理入职必须填写登录邮箱', { reason: 'LOGIN_EMAIL_REQUIRED' });
  }

  const normalized = await tx.execute(sql`SELECT lower(btrim(${request.loginEmail})) AS email`);
  const email = scopeRows<{ email: string }>(normalized)[0]!.email;
  await advisoryLock(tx, asUuid(write.tenantId), ':person-link-email:', email);
  const account = await provisionAccount(tx, write, request.loginEmail, request.displayName);
  // 同一账号的并发建档串行化：后到者看到已有绑定，按“账号已绑定另一人员”拒绝，而不是撞唯一键
  await lockPersonLink(tx, write.tenantId, account.userId);
  const [other] = await tx
    .select()
    .from(permissionUserPersonLinks)
    .where(eq(permissionUserPersonLinks.userId, account.userId));
  if (other) throw conflict('ACCOUNT_BOUND_TO_OTHER_PERSON', '该登录邮箱的账号已绑定本租户的另一份人员档案');

  const query = tx.select().from(tenantMemberships).where(eq(tenantMemberships.userId, account.userId));
  // DEC-1569：只改成员非键列，与材料规则 updated_by 外键持有的 KEY SHARE 相容。
  const [membership] = await (account.prelocked ? query : query.for('no key update'));
  // DEC-158：外部用户以同一登录邮箱建档 / 入职时自动转为内部员工并绑定档案；成员关系、授权、管理员身份原样保留。
  // 这是外部用户转内部员工的唯一途径（不提供手工改类型入口）。转换只改用户类型与档案绑定，成员状态保持原样——
  // 已停用的仍停用，重新启用只能经有用户管理权限的入口（PR #60 P2-N1）。
  const internal = { userType: 'internal' as const, businessIdentity: null, updatedAt: write.now };
  const before = membership ? memberSnapshot(membership) : null;
  if (!membership) await insertMembership(tx, write, account.userId, internal);
  else if (membership.userType === 'external') await updateMembership(tx, membership, internal);
  else await updateMembership(tx, membership, { ...internal, status: 'active' });
  try {
    await tx.insert(permissionUserPersonLinks).values({
      tenantId: write.tenantId,
      userId: account.userId,
      employeeId: request.employeeId,
    });
  } catch (error) {
    if (pgErrorCode(error) === '23505') throw conflict('ACCOUNT_BOUND_TO_OTHER_PERSON', '该人员或账号已有绑定');
    throw error;
  }
  const after = await getTenantUser(tx, account.userId);
  await audit(tx, write, {
    action: 'tenant_user.provision',
    objectType: 'tenant_user',
    objectId: account.userId,
    before,
    after: { ...after, revision: after.membershipRevision, accountCreated: account.created },
  });
  return { userId: account.userId, created: account.created };
}

async function keepBinding(
  tx: Tx,
  write: WriteContext,
  userId: string,
  request: EmployeeUserRequest,
): Promise<EmployeeUser> {
  const current = await getTenantUser(tx, userId);
  // 内部登录名（可空）：与展示用的空串区分，空登录名绝不回传给账号函数（F-493 S1，设计 §4.1）
  const login = await accountLogin(tx, userId);
  const asked = request.loginEmail?.trim().toLowerCase();
  // 同一事务里重聘刚把登录名改成联系邮箱（F-328）：请求里的原登录邮箱仍指同一账号，不算改绑
  if (asked && asked !== login && renamedInTx.get(tx)?.get(userId) !== asked) {
    throw conflict('USER_REBIND_FORBIDDEN', '人员已绑定用户，不能改绑到另一登录账号');
  }
  if (current.membershipStatus === 'active') return { userId, created: false };
  // 账号没有登录名（历史离职人员导入）又已被移出租户：无从恢复成员关系，整单回滚，先维护员工电子邮件
  if (login === null) {
    throw conflict('ACCOUNT_LOGIN_MISSING', '该账号还没有登录名，请先维护员工电子邮件后再办理');
  }
  // 被移出租户后（重新）入职：以已绑定账号预取更新锁，再锁成员行。恢复成员关系时仍须核对登录名。
  const account = await provisionAccount(tx, write, login, current.displayName, userId);
  if (account.userId !== userId) throw conflict('USER_REBIND_FORBIDDEN', '人员已绑定用户，不能改绑到另一登录账号');
  const query = tx.select().from(tenantMemberships).where(eq(tenantMemberships.userId, userId));
  const [membership] = await (account.prelocked ? query : query.for('no key update'));
  const restored = { status: 'active' as const, userType: 'internal' as const, updatedAt: write.now };
  const saved = await updateMembership(tx, membership!, restored);
  await audit(tx, write, {
    action: 'tenant_user.provision',
    objectType: 'tenant_user',
    objectId: userId,
    before: memberSnapshot(membership!),
    after: memberSnapshot(saved),
  });
  return { userId, created: false };
}

/** 本事务里重聘改过登录名的账号：账号 → 改名前的登录邮箱（供同一事务内的绑定校验认出原登录邮箱）。 */
const renamedInTx = new WeakMap<Tx, Map<string, string | null>>();

export interface RehireLoginChange {
  readonly beforeRevision: number;
  readonly afterRevision: number;
}

/**
 * F-328 / DEC-707：重聘（合并人员）后把绑定账号的登录用户名改为员工联系邮箱（迁移 0172）。
 * 与他人登录名冲突按现有唯一约束语义 409 EMAIL_TAKEN，整单回滚；账号同属其他租户时不改（全局登录名各租户共用）。
 * @returns 实际改名时的账号 revision 前后值；未改（相同 / 同属其他租户）为 null
 */
export async function changeRehireLoginEmail(
  tx: Tx,
  write: WriteContext,
  userId: string,
  contactEmail: string,
): Promise<RehireLoginChange | null> {
  let row: { outcome: string; before_email: string | null; after_email: string; revision: number } | undefined;
  try {
    [row] = scopeRows<NonNullable<typeof row>>(
      await tx.execute(sql`SELECT outcome, before_email, after_email, revision FROM tenant_rehire_login_email(
        ${userId}::uuid, ${contactEmail}, ${auditActor(write.userId)}::uuid, ${write.commandId})`),
    );
  } catch (error) {
    if (pgErrorCode(error) === '23505') throw conflict('EMAIL_TAKEN', '登录邮箱已存在');
    throw error;
  }
  if (row?.outcome !== 'changed') return null;
  const renamed = renamedInTx.get(tx) ?? new Map<string, string | null>();
  renamedInTx.set(tx, renamed.set(userId, row.before_email));
  await audit(tx, write, {
    action: 'tenant_user.login_email',
    objectType: 'tenant_user',
    objectId: userId,
    before: { email: row.before_email, revision: row.revision - 1 },
    after: { email: row.after_email, revision: row.revision },
  });
  return { beforeRevision: row.revision - 1, afterRevision: row.revision };
}

/**
 * F-328 返工 P1-1：当天重聘在重聘事务内启用离职停用的账号（迁移 0172 tenant_rehire_enable_account），
 * 启用写入失败随整单回滚。账号已不是 expectedRevision 的停用状态（人工改过）或同属其他租户时不动账号；
 * 同属其他租户的按 DEC-717 豁免整单回滚，由提交后的离职账号任务按全局锁序启用。
 * @returns 启用后的账号 revision；未启用为 null
 */
export async function enableRehireAccount(
  tx: Tx,
  write: WriteContext,
  userId: string,
  expectedRevision: number,
): Promise<number | null> {
  const [row] = scopeRows<{ outcome: string; revision: number }>(
    await tx.execute(sql`SELECT outcome, revision FROM tenant_rehire_enable_account(
      ${userId}::uuid, ${expectedRevision}, ${auditActor(write.userId)}::uuid, ${write.commandId})`),
  );
  return row?.outcome === 'enabled' ? row.revision : null;
}
