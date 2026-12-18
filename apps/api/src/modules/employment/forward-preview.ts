import { validateProvinceCode } from '../insurance/province-code.js';
import type { Tx } from '@italent/db';
import { requireEmploymentScope, requirePlaceRegionPreviewWrite } from './context.js';
import { emptyPresetFields, type EmploymentBusinessInput, type EmploymentContext } from './types.js';
import { normalizeEmploymentInput } from './fields.js';
import { prepareInheritance, resolveEffectiveInheritance } from './inheritance.js';
import { readEmploymentEmployee } from './record-store.js';
import { newRecordReporting, validateEmploymentReferences } from './references.js';
import { editedRecordReporting, editedValues, positionSupplementForwardValues } from './record-edit.js';
import { loadEmploymentRecord } from './read-model.js';
import { isForwardEditSupported } from './forward-rules.js';
import { AppError } from '../../errors.js';
import type { EmploymentBusinessPatch } from './types.js';
import { tenantLocalDate } from '@italent/domain';
import { assertBusinessSequence, selectEmploymentCycle, NEW_CYCLE_KINDS } from './write-service.js';
import { assertNotBeforeCurrentCycle } from './cycles.js';
import { forwardUpdateEmployment } from './forward-update.js';

/** 只读预览依赖事务快照；不加行锁，不创建命令、payload、审计或 outbox。 */
export async function previewEmploymentForwardUpdate(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  input: EmploymentBusinessInput,
) {
  const normalized = normalizeEmploymentInput(ctx, input);
  const employee = await readEmploymentEmployee(tx, ctx, employeeId);
  requireEmploymentScope(ctx, employeeId);
  if (normalized.fields.departmentId !== undefined)
    requireEmploymentScope(ctx, employeeId, normalized.fields.departmentId);
  await assertNotBeforeCurrentCycle(tx, ctx, employeeId, normalized);
  if (normalized.kind === 'retire_rehire') await assertBusinessSequence(tx, ctx, employeeId, normalized);
  await requirePlaceRegionPreviewWrite(tx, ctx, 'create', normalized.fields);
  if (NEW_CYCLE_KINDS.includes(normalized.kind)) {
    await validateProvinceCode(tx, normalized.fields.placeRegionCode, 'placeRegionCode');
    return { employeeRevision: employee.revision, changes: [], skipped: [], wholeRecordSkips: [] };
  }
  const selected = await selectEmploymentCycle(tx, ctx, employeeId, normalized);
  const prepared = await prepareInheritance(tx, ctx, { ...normalized, employeeId, staffId: selected.cycle.id });
  const resolved = await resolveEffectiveInheritance(tx, ctx, prepared, {
    staffId: selected.cycle.id,
    predecessor: selected.predecessor,
  });
  const after = { ...resolved, fields: { ...resolved.fields, jobNumber: employee.code } };
  requireEmploymentScope(ctx, employeeId, after.fields.departmentId);
  await validateProvinceCode(tx, normalized.fields.placeRegionCode, 'placeRegionCode');
  const reporting = await newRecordReporting(
    tx,
    ctx,
    employeeId,
    prepared.explicitFieldCodes,
    normalized.effectiveDate,
  );
  await validateEmploymentReferences(tx, ctx, after.fields, normalized.effectiveDate, reporting);
  const plan = await forwardUpdateEmployment(
    tx,
    ctx,
    {
      employeeId,
      staffId: selected.cycle.id,
      effectiveDate: normalized.effectiveDate,
      evaluationDate: normalized.mode === 'application' ? normalized.effectiveDate : undefined,
      before:
        selected.predecessor?.staffId === selected.cycle.id
          ? selected.predecessor
          : { fields: emptyPresetFields(), customFields: {} },
      after,
    },
    true,
  );
  return {
    employeeRevision: employee.revision,
    ...plan,
    ...(normalized.mode === 'application' ? { notice: '结果以生效时为准' } : {}),
  };
}

export async function previewEmploymentEditForwardUpdate(
  tx: Tx,
  ctx: EmploymentContext,
  id: string,
  input: EmploymentBusinessPatch,
) {
  const today = tenantLocalDate(ctx.now, ctx.timezone);
  const record = await loadEmploymentRecord(tx, ctx.tenantId, id, today, ctx.scope);
  if (!record) throw new AppError('CONFLICT', '只能预览有效任职记录的编辑');
  const { values: after, supplement, derivedManager } = await editedValues(tx, ctx, record, input, true);
  const reporting = await editedRecordReporting(tx, ctx, record, input, derivedManager !== undefined);
  await validateEmploymentReferences(tx, ctx, after.fields, record.effectiveDate, reporting);
  const standardPropagation = isForwardEditSupported({ ...record, entry: 'import', today });
  if (!standardPropagation && !(supplement && record.serviceType === 'primary'))
    return { changes: [], skipped: [], wholeRecordSkips: [] };
  return forwardUpdateEmployment(
    tx,
    ctx,
    {
      employeeId: record.employeeId,
      businessId: record.id,
      staffId: record.staffId,
      effectiveDate: record.effectiveDate,
      before: record,
      after: standardPropagation ? after : positionSupplementForwardValues(record, after, derivedManager),
    },
    true,
  );
}
