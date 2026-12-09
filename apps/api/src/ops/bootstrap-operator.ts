/**
 * 首个全局账号与平台运营身份的登记（甲-3，DEC-1174①-A；docs/06_部署/01_部署运行手册.md §5.1）。
 * 空库部署后没有任何账号，平台接口又只认平台运营身份，所以必须有一条仓库内的、可重复执行的命令来起步。
 * 业务全部委托给已测试的平台命令（createUser / grantPlatformOperator，各自带审计与幂等台账），这里只做编排：
 * - 账号不存在：`createAccount` 为真时才建；否则报“账号不存在”（grant-operator 不顺手建号）；
 * - 已是有效运营：返回 already-registered，不当作错误（F-658 在这一处的可读提示）；
 * - 运营身份曾被撤销：按当前 revision 重新登记；账号已停用：拒绝，不静默登记一个进不来的身份。
 */
import {
  eq,
  grantPlatformOperator,
  RevisionConflictError,
  createUser,
  platformOperators,
  users,
  withPlatform,
} from '@italent/db';
import type { Db, PlatformCommandMeta, User } from '@italent/db';

export interface BootstrapOperatorInput {
  readonly email: string;
  /** 仅在需要新建账号时使用。 */
  readonly displayName?: string;
  /** 为真时账号不存在就新建（bootstrap-operator）；为假时账号必须已存在（grant-operator）。 */
  readonly createAccount: boolean;
}

export interface BootstrapOperatorResult {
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

export async function bootstrapOperator(
  db: Db,
  input: BootstrapOperatorInput,
  newMeta: () => PlatformCommandMeta,
): Promise<BootstrapOperatorResult> {
  const email = input.email.trim().toLowerCase();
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
    // 两个窗口同时登记：后到的一方撞上 revision，重新读到已生效就按已登记返回
    if (error instanceof RevisionConflictError && (await operatorOf(db, user.id))?.status === 'active') return already;
    throw error;
  }
  return result('registered', `已登记平台运营身份：${email}`);
}
