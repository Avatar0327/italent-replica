import { isUuid, type Tx } from '@italent/db';
import { z } from 'zod';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';

export type CommandResultDeps = Pick<TenantRouteDeps, 'authorize' | 'clock' | 'imports'>;

/** 作废行里发起方登记的、复核当前权限用的字段（F-599）。 */
export interface VoidedChecks {
  readonly ref?: string | undefined;
  readonly orgIds?: readonly string[] | undefined;
}

/** 写入端只在确认 5xx 回滚时作废（commands.ts），前端同样只认 500–599（command-result.ts）。 */
const voidedRollbackStatus = z.number().int().min(500).max(599);

/**
 * 作废行整体的严格 schema（F-599 第 4 轮）：状态码两项固定，其余字段由登记类型按写入口登记的内容给出；
 * 缺字段、多字段、类型或格式不符一律解析失败 = 台账异常，调用方按“键不存在”处理，不逐字段放行。
 */
export const voidedSchema = <Shape extends z.ZodRawShape>(shape: Shape) =>
  z.strictObject({ code: z.literal('COMMAND_VOIDED'), rollbackHttpStatus: voidedRollbackStatus, ...shape });

/** 写入口登记的来源 / 对象标识，与各入口 `isUuid` 校验同口径。 */
export const voidedRef = z.string().refine(isUuid);
/** 经 `uuidParam` 小写化后登记的 ref（ESIGN 来源、#829 单条）：写入端只落小写，大写是异常台账。方案 PATCH / DELETE 登记原始路径，用 `voidedRef`。 */
export const voidedLowerRef = voidedRef.refine((ref) => ref === ref.toLowerCase());

/** 授权与投影在发起人匹配后的同一租户事务内执行。 */
export interface CommandResultRegistration {
  readonly commandType: string;
  /** `commandId` 是台账里的命令 ID：需要按该次发起定位绑定的类型（F-617 流程动作）据此复核。 */
  authorize(tx: Tx, deps: CommandResultDeps, ctx: TenantContext, body: unknown, commandId: string): Promise<void>;
  /** 台账行的命令 ID 与完成时间随第二参数给出；需要保持 F-120 摘要契约的类型自行带上，其余类型忽略。 */
  project(
    body: unknown,
    meta: { readonly commandId: string; readonly completedAt: string },
    /** 投影要按当前权限重新过滤回执时（F-734 批量发起逐条结果）用；与 `authorize` 同一租户事务。 */
    scope?: { readonly tx: Tx; readonly deps: CommandResultDeps; readonly ctx: TenantContext },
  ): Readonly<Record<string, unknown>> | Promise<Readonly<Record<string, unknown>>>;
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
  /** 登记了 `authorizeVoided` 的类型必须给出作废行整体 schema；缺省按“只有两个状态字段”解析，多出任何登记字段都失败。 */
  readonly voidedPayload?: z.ZodType<object>;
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
