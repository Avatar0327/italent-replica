import { and, attachmentFiles, eq, onboardingEntryCases, onboardingMaterialItems, sql, type Tx } from '@italent/db';
import { buttonResource, EMPLOYEE_STATUS, tenantLocalDate } from '@italent/domain';
import { requirePermission } from '../../authorization.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { attachmentNotFound } from '../attachments/access.js';
import { MATERIAL_BUSINESS_TYPE, MATERIAL_PURPOSE, materialTargetTag } from '../attachments/material-read.js';
import { EMPLOYMENT_OBJECT } from '../employment/context.js';
import { loadEmploymentBusiness, rowsOf } from '../employment/read-model.js';
import { lockEmploymentEmployee } from '../employment/record-store.js';
import {
  authorizeInTransaction,
  getModuleViewableFieldsInTransaction,
  resolveModuleScopeInTransaction,
} from '../permission/module-access.js';
import { requireObjectWrite } from '../permission/object-write.js';
import { MATERIAL } from './material-list.js';

export const MATERIAL_BUTTONS = {
  submit: 'BE16.MaterialSubmit',
  receive: 'BE16.MaterialReceive',
  remind: 'BE16.MaterialRemind',
};
export type MaterialAction = keyof typeof MATERIAL_BUTTONS | 'register' | 'upload';
type Deps = Pick<TenantRouteDeps, 'authorize' | 'clock'>;
export type MaterialContext = TenantContext & {
  readonly now: Date;
  readonly expectedRevision: number;
  readonly commandId: string;
};
export type MaterialRef = { businessId: string; itemId?: string | undefined; fileId?: string | undefined };
export const materialNotFound = () => new AppError('NOT_FOUND', '入职材料不存在');
export const canSeeMaterialAttachments = (fields?: ReadonlySet<string>) =>
  !fields || (fields.has('id') && fields.has('attachmentId'));

export async function requireMaterialView(tx: Tx, deps: Deps, ctx: TenantContext) {
  const authorize = authorizeInTransaction(deps.authorize, tx);
  await requirePermission(authorize, { ...ctx, action: 'object.view', resource: EMPLOYMENT_OBJECT });
  await requirePermission(authorize, { ...ctx, action: 'object.view', resource: MATERIAL });
  return getModuleViewableFieldsInTransaction(deps, ctx, MATERIAL, tx);
}

export async function requireMaterialWorkAccess(tx: Tx, deps: Deps, ctx: TenantContext, action: MaterialAction) {
  const fields = await requireMaterialView(tx, deps, ctx);
  const authorize = authorizeInTransaction(deps.authorize, tx);
  for (const resource of [EMPLOYMENT_OBJECT, MATERIAL]) {
    const editsAttachment = ['submit', 'register', 'upload'].includes(action) && resource === MATERIAL;
    await requireObjectWrite(authorize, ctx, {
      objectCode: resource,
      operation: 'update',
      payload: editsAttachment ? { attachmentId: true } : {},
    });
  }
  const button = action === 'register' || action === 'upload' ? 'submit' : action;
  await requirePermission(authorize, {
    ...ctx,
    action: 'object.button',
    resource: buttonResource(EMPLOYMENT_OBJECT, MATERIAL_BUTTONS[button], 'detail'),
  });
  const needed = action === 'remind' ? ['status'] : ['id', 'revision', 'status'];
  if (fields && !needed.every((field) => fields.has(field))) throw new AppError('FORBIDDEN', '没有查看材料回执的权限');
  if (action !== 'remind' && !canSeeMaterialAttachments(fields)) throw attachmentNotFound();
}

export async function materialEmployment(tx: Tx, tenantId: string, employeeId: string, hiredId: string, today: string) {
  const [current] = rowsOf<{ id: string; active: boolean }>(
    await tx.execute(sql`
    SELECT cur.record_id AS id, cur.staff_id = hired.staff_id AND s.employee_status
      IN (${EMPLOYEE_STATUS.probation}, ${EMPLOYEE_STATUS.regular}) AS active
    FROM employment_records hired, LATERAL (
      SELECT record_id, staff_id FROM employment_timeline
      WHERE tenant_id=${tenantId} AND employee_id=${employeeId}::uuid AND start_date<=${today}::date
      ORDER BY start_date DESC, sort_order DESC LIMIT 1
    ) cur, LATERAL employment_record_status(${tenantId}::uuid,cur.record_id) s
    WHERE hired.tenant_id=${tenantId} AND hired.id=${hiredId}::uuid AND hired.employee_id=${employeeId}::uuid
  `),
  );
  return current;
}

export async function requireMaterialTarget(tx: Tx, deps: Deps, ctx: MaterialContext, ref: MaterialRef, lock = false) {
  const cases = onboardingEntryCases;
  const lookup = () =>
    tx
      .select()
      .from(cases)
      .where(
        sql`${cases.tenantId}=${ctx.tenantId} AND (
    (${cases.state} IN ('pending','cancelled') AND ${cases.currentBusinessId}=${ref.businessId}::uuid)
    OR (${cases.state}='hired' AND ${cases.hiredRecordId}=${ref.businessId}::uuid)
  )`,
      )
      .limit(1);
  let [stage] = await lookup();
  if (!stage) throw materialNotFound();
  if (lock) {
    await lockEmploymentEmployee(tx, ctx, stage.employeeId);
    [stage] = await lookup().for('update');
    if (!stage) throw materialNotFound();
  }
  const today = tenantLocalDate(ctx.now, ctx.timezone);
  const current = stage.hiredRecordId
    ? await materialEmployment(tx, ctx.tenantId, stage.employeeId, stage.hiredRecordId, today)
    : undefined;
  let businessRevision = 0;
  for (const resource of [EMPLOYMENT_OBJECT, MATERIAL]) {
    const scope = await resolveModuleScopeInTransaction(deps, ctx, tx, resource, `${resource}.detail`);
    const record = await loadEmploymentBusiness(tx, ctx.tenantId, ref.businessId, today, scope, 'write');
    if (!record || record.status !== 'effective' || record.employeeId !== stage.employeeId) throw materialNotFound();
    if (
      current &&
      current.id !== ref.businessId &&
      !(await loadEmploymentBusiness(tx, ctx.tenantId, current.id, today, scope, 'write'))
    )
      throw materialNotFound();
    businessRevision = record.revision;
  }
  const [item] = ref.itemId
    ? await tx
        .select()
        .from(onboardingMaterialItems)
        .where(
          and(
            eq(onboardingMaterialItems.tenantId, ctx.tenantId),
            eq(onboardingMaterialItems.caseId, stage.id),
            eq(onboardingMaterialItems.id, ref.itemId),
          ),
        )
    : [];
  if (ref.itemId && !item) throw materialNotFound();
  return { stage, item, businessRevision, open: stage.state === 'pending' || current?.active === true };
}

export async function materialWorkView(
  tx: Tx,
  deps: Deps,
  ctx: MaterialContext,
  ref: MaterialRef,
  fields?: ReadonlySet<string>,
) {
  const deny = (error: unknown) => {
    if (!(error instanceof AppError) || (error.status !== 403 && error.status !== 404)) throw error;
  };
  const target = await requireMaterialTarget(tx, deps, ctx, ref).catch(deny);
  const actions: (keyof typeof MATERIAL_BUTTONS)[] = [];
  if (target?.open) {
    for (const action of ['submit', 'receive', 'remind'] as const) {
      try {
        await requireMaterialWorkAccess(tx, deps, ctx, action);
        actions.push(action);
      } catch (error) {
        deny(error);
      }
    }
  }
  return {
    showHistory: !!target && canSeeMaterialAttachments(fields),
    actions,
    businessRevision: target?.businessRevision,
  };
}

export async function requireMaterialUploadOwner(
  tx: Tx,
  ctx: TenantContext,
  employeeId: string,
  itemId: string,
  fileId: string,
  lock = true,
) {
  const files = attachmentFiles;
  const query = tx.select({ id: files.id }).from(files).where(sql`${files.tenantId}=${ctx.tenantId}
    AND ${files.id}=${fileId}::uuid AND ${files.purpose}=${MATERIAL_PURPOSE}
    AND ${files.ownerEmployeeId}=${employeeId}::uuid AND ${files.ownerUserId}=${ctx.userId}::uuid AND (
      (${files.businessType}=${materialTargetTag(itemId)} AND ${files.businessId} IS NULL
        AND ${files.status} IN ('registered','uploaded'))
      OR (${files.businessType}=${MATERIAL_BUSINESS_TYPE} AND ${files.status}='bound' AND EXISTS (
        SELECT 1 FROM onboarding_material_submissions s WHERE s.tenant_id=${files.tenantId}
          AND s.id=${files.businessId} AND s.item_id=${itemId}::uuid
      ))
    )`);
  const [file] = await (lock ? query.for('update') : query);
  if (!file) throw attachmentNotFound();
}
