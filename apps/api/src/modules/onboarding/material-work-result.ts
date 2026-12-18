import { hideDeniedVoided, type CommandResultRegistration } from '../command-result/registry.js';
import { AppError } from '../../errors.js';
import { z } from 'zod';
import {
  requireMaterialTarget,
  requireMaterialUploadOwner,
  requireMaterialWorkAccess,
  type MaterialAction,
} from './material-work-access.js';

const refSchema = z.object({
  ref: z.strictObject({ businessId: z.uuid(), itemId: z.uuid().optional(), fileId: z.uuid().optional() }),
});
const notFound = () => new AppError('NOT_FOUND', '命令结果不存在');
const prefix = 'POST /api/tenant/onboarding/entries/:id/materials';
const sources: [MaterialAction, string][] = [
  ['remind', '/remind'],
  ['submit', '/:id/submit'],
  ['receive', '/:id/receive'],
  ['register', '/:id/attachments'],
  ['upload', '/:id/attachments/:id/upload'],
];
export const MATERIAL_WORK_COMMAND_RESULTS: CommandResultRegistration[] = sources.map(([action, suffix]) => {
  const commandType = prefix + suffix;
  return {
    commandType,
    async authorize(tx, deps, ctx, body) {
      const parsed = refSchema.safeParse(body);
      if (!parsed.success) throw notFound();
      const { ref } = parsed.data;
      if (Boolean(ref.itemId) !== (action !== 'remind') || Boolean(ref.fileId) !== (action === 'upload'))
        throw notFound();
      await hideDeniedVoided(async () => {
        await requireMaterialWorkAccess(tx, deps, ctx, action);
        const target = await requireMaterialTarget(
          tx,
          deps,
          { ...ctx, now: deps.clock(), commandId: '', expectedRevision: 0 },
          ref,
        );
        if (ref.fileId)
          await requireMaterialUploadOwner(tx, ctx, target.stage.employeeId, target.item!.id, ref.fileId, false);
      });
    },
    authorizeVoided: async () => {
      throw notFound();
    },
    project(_body, { commandId, completedAt }) {
      return {
        commandId,
        completedAt,
        status: 'succeeded',
        commandType,
        businessType: null,
        businessId: null,
        revision: null,
        httpStatus: action === 'register' ? 201 : 200,
      };
    },
  };
});
