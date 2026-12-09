/**
 * 首个全局账号与平台运营身份的登记（甲-3，DEC-1174①-A；docs/06_部署/01_部署运行手册.md §2.4）。
 * 空库部署后没有任何账号，平台接口又只认平台运营身份，所以必须有一条仓库内的命令来起步。
 * 业务全部委托给已测试的平台命令（createUser / grantPlatformOperator，各自带审计与命令台账），这里只做编排：
 * - 两条路径共用同一个事务与同一把全局咨询锁（第 3 轮越权 P2）：授予运营的任何入口都先取锁再写，
 *   所以 bootstrap 的“全库无有效运营”检查与 grant-operator 的授予不会交错（否则 grant 先提交后，bootstrap 仍按旧结果放行）。
 * - bootstrap-operator（createAccount 为真）：只在全库还没有任何有效平台运营时成功（DEC-1143②，第 2 轮 P2-1）。
 *   “有效运营”与平台接口准入同一口径（运营身份与账号都有效，listActivePlatformOperators）：唯一运营的账号被停用后，
 *   换邮箱可以恢复，停用账号自身仍被拒（已停用）。被拒的一方零写入；已有运营时一律拒绝，同邮箱重复保留“已登记”提示；
 * - grant-operator（createAccount 为假）：新增运营，账号必须已存在，对已登记账号幂等返回 already-registered；
 * - 运营身份曾被撤销：按当前 revision 重新登记；账号已停用：拒绝，不静默登记一个进不来的身份。
 */
import {
  eq,
  grantPlatformOperator,
  listActivePlatformOperators,
  RevisionConflictError,
  createUser,
  platformOperators,
  users,
  withPlatform,
} from '@italent/db';
import type { Db, PlatformCommandMeta, User } from '@italent/db';
import { advisoryLock } from '../advisory-lock.js';

export interface BootstrapOperatorInput {
  readonly email: string;
  /** 仅在需要新建账号时使用。 */
  readonly displayName?: string;
  /** 为真 = bootstrap-operator：全库须尚无有效运营，账号不存在就新建；为假 = grant-operator：账号必须已存在。 */
  readonly createAccount: boolean;
}

export interface BootstrapOperatorResult {
  /** already-registered 只出现在 grant-operator 口径；bootstrap 遇到已有运营直接抛错。 */
  readonly status: 'registered' | 'already-registered';
  readonly email: string;
  readonly userId: string;
  readonly userCreated: boolean;
  readonly message: string;
}

const DEFAULT_DISPLAY_NAME = '平台运营';

async function findUser(db: Db, email: string): Promise<User | undefined> {
  const [row] = await withPlatform(db, (tx) => tx.select().from(users).where(eq(users.email, email)));
  return row;
}

async function operatorOf(db: Db, userId: string) {
  const [row] = await withPlatform(db, (tx) =>
    tx.select().from(platformOperators).where(eq(platformOperators.userId, userId)),
  );
  return row;
}

/** 串行化所有授予运营的入口（bootstrap 与 grant-operator）的锁键：常量，键里没有 UUID；经公共函数取锁（F-491）。 */
const GRANT_LOCK_KEY = 'italent.platform_operator.grant';

const GRANT_HINT = 'bootstrap-operator 只用于首位运营；新增运营请对已存在的账号使用 grant-operator';

/** 已有有效运营就拒绝；在写入之前检查，所以拒绝路径零写入。同邮箱重复保留“已登记”提示。 */
async function assertNoActiveOperator(db: Db, email: string): Promise<void> {
  const active = await listActivePlatformOperators(db);
  if (active.length === 0) return;
  if (active.some((row) => row.email === email)) {
    throw new Error(`已登记：${email} 已是有效的平台运营身份，无需重复执行（${GRANT_HINT}）`);
  }
  throw new Error(`平台已有有效的平台运营，拒绝登记 ${email}：${GRANT_HINT}`);
}

async function registerOperator(
  db: Db,
  input: BootstrapOperatorInput,
  email: string,
  newMeta: () => PlatformCommandMeta,
): Promise<BootstrapOperatorResult> {
  let user = await findUser(db, email);
  let userCreated = false;
  if (!user) {
    if (!input.createAccount) throw new Error('账号不存在，请先建全局账号（或改用 bootstrap-operator 一并创建）');
    user = await createUser(db, { email, displayName: input.displayName?.trim() || DEFAULT_DISPLAY_NAME }, newMeta());
    userCreated = true;
  }
  if (user.status !== 'active') throw new Error(`账号 ${email} 已停用（status=${user.status}），不能登记为平台运营`);
  const result = (status: BootstrapOperatorResult['status'], message: string): BootstrapOperatorResult => ({
    status,
    email,
    userId: user!.id,
    userCreated,
    message,
  });
  const already = result('already-registered', `已登记：${email} 已是有效的平台运营身份，无需重复执行`);

  const current = await operatorOf(db, user.id);
  if (current?.status === 'active') return already;
  try {
    await grantPlatformOperator(db, { userId: user.id, expectedRevision: current?.revision ?? 0 }, newMeta());
  } catch (error) {
    // 两个窗口同时 grant：后到的一方撞上 revision，重新读到已生效就按已登记返回
    if (error instanceof RevisionConflictError && (await operatorOf(db, user.id))?.status === 'active') return already;
    throw error;
  }
  return result('registered', `已登记平台运营身份：${email}`);
}

export async function bootstrapOperator(
  db: Db,
  input: BootstrapOperatorInput,
  newMeta: () => PlatformCommandMeta,
): Promise<BootstrapOperatorResult> {
  const email = input.email.trim().toLowerCase();
  return withPlatform(db, async (tx) => {
    await advisoryLock(tx, GRANT_LOCK_KEY); // 事务级咨询锁，事务结束自动释放（PG 与 PGlite 都支持）
    // tx 当作 Db 传下去：命令内部的 withPlatform 变成保存点，建号、授予、审计与下面的检查同事务提交 / 回滚
    const inTx = tx as unknown as Db;
    if (input.createAccount) await assertNoActiveOperator(inTx, email);
    return registerOperator(inTx, input, email, newMeta);
  });
}
