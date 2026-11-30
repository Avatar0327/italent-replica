import type { Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';

export type CommandResultDeps = Pick<TenantRouteDeps, 'authorize' | 'clock'>;

/** 授权与投影在发起人匹配后的同一租户事务内执行。 */
export interface CommandResultRegistration {
  readonly commandType: string;
  authorize(tx: Tx, deps: CommandResultDeps, ctx: TenantContext, body: unknown): Promise<void>;
  /** 台账行的命令 ID 与完成时间随第二参数给出；需要保持 F-120 摘要契约的类型自行带上，其余类型忽略。 */
  project(
    body: unknown,
    meta: { readonly commandId: string; readonly completedAt: string },
  ): Readonly<Record<string, unknown>>;
  /**
   * DEC-956 作废回执的授权（可选）。作废行没有成功回执，只可能带发起方在 `voidRef` 里登记的来源标识；
   * 登记它的类型在交出“未执行”摘要前必须先过这里（NOT_FOUND 即路由 404）。未登记的类型保持原行为，不变宽也不变窄。
   * `orgIds` 是发起方登记的请求目标组织（创建类没有对象引用时据此复核当前范围）；没登记时为 undefined。
   */
  authorizeVoided?(
    tx: Tx,
    deps: CommandResultDeps,
    ctx: TenantContext,
    ref: string | undefined,
    orgIds?: readonly string[],
  ): Promise<void>;
}

/** 路由装配时建立索引；重复类型没有覆盖顺序。 */
export function createCommandResultRegistry(
  registrations: readonly CommandResultRegistration[],
): ReadonlyMap<string, CommandResultRegistration> {
  const registry = new Map<string, CommandResultRegistration>();
  for (const registration of registrations) {
    if (registry.has(registration.commandType)) throw new Error(`命令回查类型重复登记：${registration.commandType}`);
    registry.set(registration.commandType, registration);
  }
  return registry;
}

/**
 * 作废回执授权的共用口径（DEC-956、F-599）：撤权（403）与不存在一样按 404，不披露命令类型、回滚状态与时间；
 * 其他错误（含 5xx）照常抛出。登记类型的 `authorizeVoided` 用它包住自己的当前权限复核。
 */
export async function hideDeniedVoided(check: () => Promise<unknown>): Promise<void> {
  try {
    await check();
  } catch (error) {
    if (error instanceof AppError && error.status === 403) throw new AppError('NOT_FOUND', '命令结果不存在');
    throw error;
  }
}
