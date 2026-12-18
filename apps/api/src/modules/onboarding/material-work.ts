import {
  and,
  asc,
  desc,
  employmentOutbox,
  eq,
  inArray,
  onboardingMaterialItems as items,
  onboardingMaterialSubmissionFiles as files,
  onboardingMaterialSubmissions as submissions,
  type Tx,
} from '@italent/db';
import { recordAudit } from '../../audit/record.js';
import { AppError } from '../../errors.js';
import { bindAttachmentRefs } from '../attachments/binding.js';
import { attachmentSummaries } from '../attachments/carrier-read.js';
import { MATERIAL_BUSINESS_TYPE, MATERIAL_CARRIER, materialTargetTag } from '../attachments/material-read.js';
import type { MaterialContext } from './material-work-access.js';

type Target = { item: typeof items.$inferSelect; employeeId: string; businessId: string };
type Change = { attachmentIds: string[] } | { version: number };

export async function submissionFiles(tx: Tx, tenantId: string, submissionIds: string[]) {
  if (!submissionIds.length) return new Map<string, string[]>();
  const rows = await tx
    .select()
    .from(files)
    .where(and(eq(files.tenantId, tenantId), inArray(files.submissionId, submissionIds)))
    .orderBy(asc(files.position));
  const grouped = new Map<string, string[]>();
  for (const { submissionId, fileId } of rows) {
    const values = grouped.get(submissionId) ?? [];
    values.push(fileId);
    grouped.set(submissionId, values);
  }
  return grouped;
}

export async function materialHistory(tx: Tx, tenantId: string, itemIds: string[], visible?: ReadonlySet<string>) {
  const grouped = new Map<string, object[]>();
  if (!itemIds.length || (visible && (!visible.has('attachmentId') || !visible.has('id')))) return grouped;
  const rows = await tx
    .select()
    .from(submissions)
    .where(and(eq(submissions.tenantId, tenantId), inArray(submissions.itemId, itemIds)))
    .orderBy(asc(submissions.version));
  const refs = await submissionFiles(
    tx,
    tenantId,
    rows.map((row) => row.id),
  );
  for (const row of rows) {
    const values = grouped.get(row.itemId) ?? [];
    const attachments = await attachmentSummaries(tx, tenantId, row.id, refs.get(row.id), MATERIAL_BUSINESS_TYPE);
    values.push({
      id: row.id,
      version: row.version,
      attachments,
      ...(!visible || visible.has('submittedAt') ? { submittedAt: row.submittedAt } : {}),
      ...(!visible || visible.has('receivedAt') ? { receivedAt: row.receivedAt } : {}),
    });
    grouped.set(row.itemId, values);
  }
  return grouped;
}

export function assertMaterialRevision(expected: number, actual: number) {
  if (expected !== actual) throw new AppError('REVISION_CONFLICT', '入职材料已变化，请刷新后重提');
}

export function assertMaterialCanSubmit(item: Target['item']) {
  if (item.status !== 'pending' && !item.allowSupplement) throw new AppError('CONFLICT', '该材料不允许补交');
}

async function confirmMaterial(
  tx: Tx,
  ctx: MaterialContext,
  item: Target['item'],
  current: typeof submissions.$inferSelect | undefined,
  version: number,
) {
  if (!current || item.status !== 'submitted') throw new AppError('CONFLICT', '仅待接收的材料可确认接收');
  assertMaterialRevision(version, current.version);
  const refs = (await submissionFiles(tx, ctx.tenantId, [current.id])).get(current.id) ?? [];
  const summaries = await attachmentSummaries(tx, ctx.tenantId, current.id, refs, MATERIAL_BUSINESS_TYPE);
  if (summaries.length !== refs.length || summaries.some((file) => file.missing))
    throw new AppError('CONFLICT', '当前材料附件不可用');
  await tx
    .update(submissions)
    .set({ receivedAt: ctx.now, receivedBy: ctx.userId })
    .where(and(eq(submissions.tenantId, ctx.tenantId), eq(submissions.id, current.id)));
  return current.version;
}

async function submitMaterial(tx: Tx, ctx: MaterialContext, target: Target, version: number, attachmentIds: string[]) {
  const { item, employeeId } = target;
  assertMaterialCanSubmit(item);
  const [submission] = await tx
    .insert(submissions)
    .values({
      tenantId: ctx.tenantId,
      itemId: item.id,
      version,
      submittedBy: ctx.userId,
      submittedAt: ctx.now,
    })
    .returning({ id: submissions.id });
  const refs = await bindAttachmentRefs(tx, ctx, {
    carrier: MATERIAL_CARRIER,
    businessType: MATERIAL_BUSINESS_TYPE,
    businessId: submission!.id,
    actor: ctx.userId,
    employeeId,
    targetTag: materialTargetTag(item.id),
    next: attachmentIds,
    previous: [],
  });
  if (refs.length)
    await tx.insert(files).values(
      refs.map((fileId, position) => ({
        tenantId: ctx.tenantId,
        submissionId: submission!.id,
        fileId,
        position,
      })),
    );
  return version;
}

export async function changeMaterial(tx: Tx, ctx: MaterialContext, target: Target, change: Change) {
  const { item, employeeId, businessId } = target;
  assertMaterialRevision(ctx.expectedRevision, item.revision);
  const [current] = await tx
    .select()
    .from(submissions)
    .where(and(eq(submissions.tenantId, ctx.tenantId), eq(submissions.itemId, item.id)))
    .orderBy(desc(submissions.version))
    .limit(1);
  const isReceive = 'version' in change;
  const version = isReceive
    ? await confirmMaterial(tx, ctx, item, current, change.version)
    : await submitMaterial(tx, ctx, target, (current?.version ?? 0) + 1, change.attachmentIds);
  const status = isReceive ? ('received' as const) : ('submitted' as const);
  const revision = item.revision + 1;
  const dates = { submittedAt: isReceive ? item.submittedAt : ctx.now, receivedAt: isReceive ? ctx.now : null };
  await tx
    .update(items)
    .set({ ...dates, status, revision, updatedAt: ctx.now, updatedBy: ctx.userId })
    .where(and(eq(items.tenantId, ctx.tenantId), eq(items.id, item.id)));
  const action = isReceive ? 'receive' : 'submit';
  await recordAudit(tx, {
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: `onboarding.material_item.${action}`,
    objectType: 'onboarding-material-item',
    objectId: item.id,
    scope: { employeeId },
    before: {
      status: item.status,
      revision: item.revision,
      version: current?.version ?? null,
      submittedAt: item.submittedAt,
      receivedAt: item.receivedAt,
    },
    after: { ...dates, status, revision, version },
    occurredAt: ctx.now,
    commandId: ctx.commandId,
  });
  await tx.insert(employmentOutbox).values({
    tenantId: ctx.tenantId,
    employeeId,
    businessId,
    objectId: item.id,
    objectType: 'onboarding-material-item',
    eventType: `onboarding.material_item.${action}`,
    payload: { version, status },
    commandId: ctx.commandId,
    createdAt: ctx.now,
  });
  return { id: item.id, revision, status };
}
