import { z } from 'zod';
import { AppError } from '../../errors.js';
import { voidedRef, voidedSchema, type CommandResultRegistration } from '../command-result/registry.js';
import { requireImportBatch } from './import-access.js';

// DEC-1518：成功和作废回查都复用原命令的批次准入，授权后仍只返回 F-120 摘要。
function registration(op: 'decisions' | 'execute'): CommandResultRegistration {
  const submit = op === 'execute';
  const commandType = `${submit ? 'POST' : 'PUT'} /api/tenant/imports/batches/:id/${op}`;
  const receipt = z.strictObject({
    batchId: voidedRef,
    status: z.literal(submit ? 'queued' : 'prechecked'),
    revision: z.int().positive(),
  });
  const recheck: NonNullable<CommandResultRegistration['authorizeVoided']> = async (tx, deps, ctx, ref) => {
    if (!deps.imports || !ref) throw new AppError('NOT_FOUND', '导入批次不存在');
    const viewer = { ...ctx, ...deps.imports, authorize: deps.authorize, clock: deps.clock };
    await requireImportBatch(tx, viewer, ref, op);
  };
  return {
    commandType,
    authorize(tx, deps, ctx, body) {
      return recheck(tx, deps, ctx, receipt.safeParse(body).data?.batchId);
    },
    authorizeVoided: recheck,
    voidedPayload: voidedSchema({ ref: voidedRef }),
    project(body, meta) {
      return {
        ...meta,
        commandType,
        status: 'succeeded',
        businessType: null,
        businessId: null,
        revision: receipt.parse(body).revision,
        httpStatus: submit ? 202 : 200,
      };
    },
  };
}

export const IMPORT_COMMAND_RESULTS = [registration('decisions'), registration('execute')];
