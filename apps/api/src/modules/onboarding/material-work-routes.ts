import { and, eq, onboardingMaterialSubmissions, withTenant, type Tx } from '@italent/db';
import { ATTACHMENT_PURPOSES } from '@italent/domain';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { runCommand } from '../../commands.js';
import { AppError } from '../../errors.js';
import { policedSub } from '../../route-policy/index.js';
import type { TenantRouteDeps, TenantRouteModule } from '../../routes.js';
import { tenantOf, type TenantEnv } from '../../tenant-context.js';
import { attachmentNotFound, sameOrigin } from '../attachments/access.js';
import { readCarrierAttachment, respondAttachment } from '../attachments/carrier-read.js';
import { MATERIAL_BUSINESS_TYPE, MATERIAL_PURPOSE, materialTargetTag } from '../attachments/material-read.js';
import { registerFile, uploadFile } from '../attachments/service.js';
import { parseBody, revision, uuidParam } from '../job/context.js';
import {
  canSeeMaterialAttachments,
  requireMaterialTarget,
  requireMaterialUploadOwner,
  requireMaterialView,
  requireMaterialWorkAccess,
  type MaterialAction,
  type MaterialContext,
} from './material-work-access.js';
import { MATERIAL_WORK_POLICIES } from './material-work-policy.js';
import { remindMaterials } from './material-work-reminders.js';
import { assertMaterialCanSubmit, assertMaterialRevision, changeMaterial, submissionFiles } from './material-work.js';

type Ctx = Context<TenantEnv>;
type Target = Awaited<ReturnType<typeof requireMaterialTarget>>;
const businessRevision = z.number().int().positive();
const register = z.strictObject({
  businessRevision,
  filename: z.string().min(1).max(1024),
  contentType: z.string().max(100),
  byteSize: z.number().int(),
  sha256: z.string().max(100),
});
const upload = z.strictObject({ businessRevision, base64: z.string() });
const submit = z.strictObject({
  businessRevision,
  attachmentIds: z.array(z.uuid()).max(ATTACHMENT_PURPOSES[MATERIAL_PURPOSE].maxFiles),
});
const receive = z.strictObject({ businessRevision, version: z.number().int().positive() });
const remind = z.strictObject({});
const context = (c: Ctx, deps: TenantRouteDeps, expectedRevision = 0): MaterialContext => ({
  ...tenantOf(c),
  now: deps.clock(),
  expectedRevision,
  commandId: '',
});

async function writeMaterial(c: Ctx, deps: TenantRouteDeps, action: MaterialAction) {
  sameOrigin(c);
  const ctx = context(c, deps, revision(c));
  const ref = {
    businessId: uuidParam(c, 'businessId'),
    ...(action === 'remind' ? {} : { itemId: uuidParam(c) }),
    ...(action === 'upload' ? { fileId: uuidParam(c, 'fileId') } : {}),
  };
  const perform = await prepareChange(c, action);
  let target: Target;
  const result = await runCommand(deps.db, ctx, {
    id: c.req.header('idempotency-key'),
    fingerprint: { action, ref, revision: ctx.expectedRevision, input: perform.input },
    guard: {
      before: async (tx) => {
        await requireMaterialWorkAccess(tx, deps, ctx, action);
        target = await requireMaterialTarget(tx, deps, ctx, ref, true);
        if (ref.fileId) await requireMaterialUploadOwner(tx, ctx, target.stage.employeeId, target.item!.id, ref.fileId);
      },
    },
    execute: async (tx, commandId) => {
      if (!target.open) throw new AppError('CONFLICT', '该入职阶段不再办理材料');
      assertMaterialRevision(perform.input.businessRevision ?? ctx.expectedRevision, target.businessRevision);
      return {
        status: action === 'register' ? 201 : 200,
        body: { ref, receipt: await perform.run(tx, { ...ctx, commandId }, target, ref.fileId) },
      };
    },
  });
  const { receipt } = result.body as { receipt: { revision?: number } };
  if (receipt.revision !== undefined) c.header('ETag', `"${receipt.revision}"`);
  c.header('Cache-Control', 'private, no-store');
  return c.json(receipt, result.status as 200 | 201);
}

type Apply = (tx: Tx, ctx: MaterialContext, target: Target, fileId?: string) => Promise<object>;
async function prepareChange(
  c: Ctx,
  action: MaterialAction,
): Promise<{ input: { businessRevision?: number }; run: Apply }> {
  if (action === 'register' || action === 'upload') {
    const input = action === 'register' ? await parseBody(c, register) : await parseBody(c, upload);
    return {
      input,
      run: (tx, ctx, { stage, item }, fileId) => {
        assertMaterialCanSubmit(item!);
        const owner = { ctx, employee: { id: stage.employeeId } };
        if ('base64' in input)
          return uploadFile(tx, owner, ctx, fileId!, ctx.expectedRevision, input.base64, MATERIAL_PURPOSE);
        assertMaterialRevision(ctx.expectedRevision, item!.revision);
        return registerFile(
          tx,
          owner,
          ctx,
          { ...input, purpose: MATERIAL_PURPOSE },
          MATERIAL_PURPOSE,
          materialTargetTag(item!.id),
        );
      },
    };
  }
  if (action === 'remind')
    return {
      input: await parseBody(c, remind),
      run: async (tx, ctx, target) => ({ status: await remindMaterials(tx, ctx, target.stage, null) }),
    };
  const input = action === 'submit' ? await parseBody(c, submit) : await parseBody(c, receive);
  return {
    input,
    run: (tx, ctx, { stage, item }) =>
      changeMaterial(
        tx,
        ctx,
        {
          item: item!,
          employeeId: stage.employeeId,
          businessId: stage.hiredRecordId ?? stage.currentBusinessId,
        },
        input,
      ),
  };
}

async function downloadMaterial(c: Ctx, deps: TenantRouteDeps) {
  const ctx = context(c, deps);
  const ref = { businessId: uuidParam(c, 'businessId'), itemId: uuidParam(c) };
  const submissionId = uuidParam(c, 'submissionId');
  const fileId = uuidParam(c, 'fileId');
  try {
    const { row, bytes } = await withTenant(deps.db, ctx.tenantId, async (tx) => {
      if (!canSeeMaterialAttachments(await requireMaterialView(tx, deps, ctx))) throw attachmentNotFound();
      const target = await requireMaterialTarget(tx, deps, ctx, ref);
      const [submission] = await tx
        .select({ id: onboardingMaterialSubmissions.id })
        .from(onboardingMaterialSubmissions)
        .where(
          and(
            eq(onboardingMaterialSubmissions.tenantId, ctx.tenantId),
            eq(onboardingMaterialSubmissions.itemId, ref.itemId),
            eq(onboardingMaterialSubmissions.id, submissionId),
          ),
        );
      if (!submission) throw attachmentNotFound();
      const refs = (await submissionFiles(tx, ctx.tenantId, [submissionId])).get(submissionId);
      return readCarrierAttachment(
        tx,
        ctx.tenantId,
        submissionId,
        refs,
        fileId,
        { mode: 'live' },
        MATERIAL_BUSINESS_TYPE,
        async (file) => {
          if (file.ownerEmployeeId !== target.stage.employeeId || file.purpose !== MATERIAL_PURPOSE) return false;
          const current = await requireMaterialTarget(tx, deps, ctx, ref);
          return (
            current.stage.id === target.stage.id && canSeeMaterialAttachments(await requireMaterialView(tx, deps, ctx))
          );
        },
      );
    });
    return respondAttachment(c, row, bytes);
  } catch (error) {
    if (error instanceof AppError && (error.status === 403 || error.status === 404)) throw attachmentNotFound();
    throw error;
  }
}

export const registerMaterialWork: TenantRouteModule = (router, deps) => {
  const module = policedSub(router, MATERIAL_WORK_POLICIES, () => new Hono<TenantEnv>());
  const base = '/entries/:businessId/materials';
  module.post(`${base}/remind`, (c) => writeMaterial(c, deps, 'remind'));
  module.post(`${base}/:id/submit`, (c) => writeMaterial(c, deps, 'submit'));
  module.post(`${base}/:id/receive`, (c) => writeMaterial(c, deps, 'receive'));
  module.post(`${base}/:id/attachments`, (c) => writeMaterial(c, deps, 'register'));
  module.post(`${base}/:id/attachments/:fileId/upload`, (c) => writeMaterial(c, deps, 'upload'));
  module.get(`${base}/:id/submissions/:submissionId/attachments/:fileId/content`, (c) => downloadMaterial(c, deps));
  router.route('/api/tenant/onboarding', module);
};
