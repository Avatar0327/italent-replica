import { isUuid } from '@italent/db';
import { AppError } from '../../errors.js';
import type { CommandResultRegistration } from '../command-result/registry.js';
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
const authorize: CommandResultRegistration['authorize'] = async (tx, deps, ctx, body) => {
  try {
    await requirePreparationView(tx, deps, ctx);
    const { id } = parse(body);
    if (id) await requirePreparationReceiptVisible(tx, ctx, id);
  } catch (error) {
    if (error instanceof AppError && error.status === 403) throw new AppError('NOT_FOUND', '待办不存在');
    throw error;
  }
};

const registration = (commandType: string): CommandResultRegistration => ({
  commandType,
  authorize,
  project(body) {
    const { id, revision, status } = parse(body);
    return {
      status: status === 'failed' ? 'failed' : 'succeeded',
      commandType,
      businessId: id,
      revision,
      httpStatus: id ? 200 : 202,
    };
  },
});

export const PREPARATION_COMMAND_RESULTS: readonly CommandResultRegistration[] = [COMPLETE_ONE, COMPLETE_BATCH].map(
  registration,
);
