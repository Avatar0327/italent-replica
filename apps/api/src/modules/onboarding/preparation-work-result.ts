import { isUuid, type Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import type { TenantContext } from '../../tenant-context.js';
import {
  voidedLowerRef,
  voidedSchema,
  type CommandResultDeps,
  type CommandResultRegistration,
} from '../command-result/registry.js';
import { requirePreparationReceiptVisible, requirePreparationView } from './preparation-work-access.js';

const COMPLETE_ONE = 'POST /api/tenant/onboarding/my/preparations/:id/complete';
const COMPLETE_BATCH = 'POST /api/tenant/onboarding/my/preparations/complete-batch';

const parse = (body: unknown) => {
  const { id, revision, status } = (body ?? {}) as Record<string, unknown>;
  return {
    id: typeof id === 'string' && isUuid(id) ? id : null,
    revision: Number.isInteger(revision) ? (revision as number) : null,
    status,
  };
};

/**
 * 单条办理与批量派生子命令的独立回查（F-553）：与同键重放一样复核当前查看权与受托关系，任一失效（含他人先办完、
 * 入职取消、查看权被撤）都按 404，不披露任务 ID 与版本。批量父回执没有任务 ID，只复核查看权。
 */
async function requireVisible(tx: Tx, deps: CommandResultDeps, ctx: TenantContext, id: string | null | undefined) {
  try {
    await requirePreparationView(tx, deps, ctx);
    if (id) await requirePreparationReceiptVisible(tx, ctx, id);
  } catch (error) {
    if (error instanceof AppError && error.status === 403) throw new AppError('NOT_FOUND', '待办不存在');
    throw error;
  }
}

const registration = (commandType: string): CommandResultRegistration => ({
  commandType,
  authorize: (tx, deps, ctx, body) => requireVisible(tx, deps, ctx, parse(body).id),
  // 单条办理的作废回执必须带任务 ID（路由登记），缺失时按不存在处理；批量父回执没有任务 ID，只复核查看权
  voidedPayload: voidedSchema(commandType === COMPLETE_ONE ? { ref: voidedLowerRef } : {}),
  authorizeVoided: (tx, deps, ctx, ref) => {
    if (commandType === COMPLETE_ONE && !(ref && isUuid(ref))) throw new AppError('NOT_FOUND', '待办不存在');
    return requireVisible(tx, deps, ctx, commandType === COMPLETE_ONE ? ref : undefined);
  },
  // 保留 F-120 摘要契约（commandId、completedAt），业务字段按各自回执给出；批量父回执业务字段为空
  project(body, { commandId, completedAt }) {
    const { id, revision, status } = parse(body);
    return {
      commandId,
      status: status === 'failed' ? 'failed' : 'succeeded',
      commandType,
      businessType: null,
      businessId: id,
      revision,
      httpStatus: id ? 200 : 202,
      completedAt,
    };
  },
});

export const PREPARATION_COMMAND_RESULTS: readonly CommandResultRegistration[] = [COMPLETE_ONE, COMPLETE_BATCH].map(
  registration,
);
