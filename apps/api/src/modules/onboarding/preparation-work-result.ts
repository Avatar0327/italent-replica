import { isUuid } from '@italent/db';
import { AppError } from '../../errors.js';
import type { CommandResultRegistration } from '../command-result/registry.js';
import { requirePreparationReceiptVisible } from './preparation-work-access.js';

const COMPLETE_ONE = 'POST /api/tenant/onboarding/my/preparations/:id/complete';

function receipt(body: unknown) {
  const { id, revision } = (body ?? {}) as Partial<Record<'id' | 'revision', unknown>>;
  if (typeof id !== 'string' || !isUuid(id) || typeof revision !== 'number' || !Number.isInteger(revision))
    throw new AppError('NOT_FOUND', '准备事项办理回执不存在');
  return { id, revision };
}

/** 单条办理的独立回查（F-553）：与同键重放一样按当前受托关系裁剪，关系失效（含他人先办完、入职取消）即 404。 */
export const PREPARATION_COMMAND_RESULTS: readonly CommandResultRegistration[] = [
  {
    commandType: COMPLETE_ONE,
    authorize: (tx, _deps, ctx, body) => requirePreparationReceiptVisible(tx, ctx, receipt(body).id),
    project(body) {
      const { id, revision } = receipt(body);
      return { status: 'succeeded', commandType: COMPLETE_ONE, businessId: id, revision, httpStatus: 200 };
    },
  },
];
