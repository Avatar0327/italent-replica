import { employeePositionApplicability, POSITION_FIELD } from './employee-position.js';
import { settleFieldValues } from '../employment/field-origin-store.js';
import { applySettledFields, formFieldOrigins } from '../employment/field-origin-write.js';
import { validateProvinceCode } from '../insurance/province-code.js';
import type { Tx } from '@italent/db';
import { partTimePermissionCode, tenantLocalDate } from '@italent/domain';
import { readEmploymentSettings, getCustomFieldsForInheritance } from '../employment/configuration.js';
import { prepareInheritance, inheritancePreview, resolveEffectiveInheritance } from '../employment/inheritance.js';
import { findPredecessor, findReadablePredecessor } from '../employment/read-model.js';
import { readEmploymentEmployee } from '../employment/record-store.js';
import { requirePlaceRegionPreviewWrite, requireScopedEmploymentObject } from '../employment/context.js';
import type { EmploymentContext } from '../employment/types.js';
import { authorizeInTransaction } from '../permission/module-access.js';
import { resolveTransferForm } from './configuration.js';
import { transferDirectActions, requireTransferSource } from './access.js';
import { transferPartTimePort, type OngoingPartTimes } from './linkage/part-time.js';
import { requireTransferEditedWrite, transferTargetContext, type TransferInput } from './service.js';
import { requireEmployeeTransferFields } from './employee-policy.js';
import { requireEmployeeTransferReferences, type EmployeeReferenceDeps } from './employee-references.js';

const accessOf = (tx: Tx, ctx: EmploymentContext, input: TransferInput) => {
  const managed = { ...ctx, managerTransfer: input.initiator === 'manager' };
  return { ...managed, authorize: ctx.authorize ? authorizeInTransaction(ctx.authorize, tx) : undefined };
};

/** 人工调动预览：在 `previewTransferChecked` 之上补 UI 披露用的 allowedActions（直接调动开关只影响披露，不拒绝请求）。 */
export async function previewTransfer(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  input: TransferInput,
  referenceDeps?: EmployeeReferenceDeps,
) {
  const preview = await previewTransferChecked(tx, ctx, employeeId, input);
  if (input.initiator === 'employee' && (referenceDeps || ctx.authorize)) {
    const deps = referenceDeps ?? { authorize: ctx.authorize!, clock: () => ctx.now };
    await requireEmployeeTransferReferences(tx, deps, ctx, input.employment.effectiveDate, input.employment.fields);
  }
  const direct = preview.value.allowDirectTransfer;
  return {
    ...preview,
    value: {
      ...preview.value,
      allowedActions: { application: true, ...(await transferDirectActions(accessOf(tx, ctx, input), direct)) },
    },
  };
}

/**
 * 预览的校验与上下文部分（来源范围、字段写权、继承、表单、目标范围）。组织调整的调动明细保存链只要这部分
 * （受信执行端口不消费“直接调动”开关，R2-T08 §8.3），所以不经 allowedActions 的计算（BE-11c-b 第 2 轮 P2-4）。
 */
export async function previewTransferChecked(tx: Tx, ctx: EmploymentContext, employeeId: string, input: TransferInput) {
  ctx = { ...ctx, managerTransfer: input.initiator === 'manager' };
  const accessContext = accessOf(tx, ctx, input);
  await requireTransferSource(tx, ctx, employeeId, input.initiator);
  if (input.initiator === 'employee') {
    ctx = { ...ctx, selfServiceEmployeeId: employeeId };
    await requireEmployeeTransferFields(tx, ctx, input.employment.effectiveDate, input.employment.fields, employeeId);
    // 字段写权先于表单校验（DEC-205：职位编辑权可配置）：没有编辑权的字段在预览里也是 403，而不是被表单当成 400。
    // 只判请求里实际编辑的业务字段，路由参数不是员工编辑的字段（第 3 轮 P2-3）。
    await requireTransferEditedWrite(accessContext, input);
  }
  const employee = await readEmploymentEmployee(tx, ctx, employeeId);
  const inherited = await prepareInheritance(tx, ctx, { ...input.employment, employeeId });
  const positionApplies =
    input.initiator === 'employee' ? employeePositionApplicability(tx, ctx, inherited.effectiveDate) : undefined;
  const settled = positionApplies
    ? await settleFieldValues(tx, ctx, undefined, inherited, {
        pending: formFieldOrigins(inherited, input.employment, { actor: 'employee-input' }),
        positionApplies,
      })
    : undefined;
  const prepared = settled ? applySettledFields(inherited, settled) : inherited;
  const context = await transferTargetContext(tx, ctx, employeeId, input, prepared.fields.departmentId);
  // 未选部门的场景表单允许预览；有目标时与保存使用同一范围判定。
  if (prepared.fields.departmentId)
    await requireScopedEmploymentObject(tx, context, employeeId, prepared.fields.departmentId);
  await requirePlaceRegionPreviewWrite(tx, context, 'create', input.employment.fields);
  await validateProvinceCode(tx, input.employment.fields.placeRegionCode, 'placeRegionCode');
  const before = await findPredecessor(tx, ctx.tenantId, employeeId, input.employment.effectiveDate);
  const effective = await resolveEffectiveInheritance(tx, ctx, prepared, {
    staffId: before?.staffId ?? '',
    predecessor: before,
  });
  const positionCleared =
    (!effective.fields.positionId &&
      settled?.origins.some(
        ({ fieldCode, originKind }) => fieldCode === POSITION_FIELD && originKind === 'fallback',
      )) ||
    (await positionApplies?.(effective.fields.positionId, { fields: effective.fields, deferredFieldCodes: [] })) ===
      false;
  const form = await resolveTransferForm(tx, ctx.tenantId, input.employment.formId);
  const fieldModes = { ...prepared.formSnapshot.fieldModes };
  // DEC-1100：本人表单保留已按字段写权裁剪为可编辑的职位。
  const hideEmployeePosition = positionApplies !== undefined && fieldModes[POSITION_FIELD] !== 'editable';
  if (hideEmployeePosition) delete fieldModes[POSITION_FIELD];
  const displayed = { ...prepared, formSnapshot: { ...prepared.formSnapshot, fieldModes } };
  const settings = await readEmploymentSettings(tx, ctx.tenantId);
  const visible = (prefix: string, fields: object) =>
    Object.fromEntries(
      Object.entries(fields).filter(
        ([field]) =>
          (!hideEmployeePosition || `${prefix}:${field}` !== POSITION_FIELD) &&
          !['hidden', 'absent'].includes(form.fieldModes[`${prefix}:${field}`] ?? 'editable'),
      ),
    );
  // “兼职调整”区（R2-T05 §4.7）：兼职模块装配后才有；本人调动不开此区（DEC-200 / F-020）
  const partTimes =
    input.initiator === 'employee'
      ? undefined
      : await transferPartTimePort().listOngoing?.(tx, ctx, employeeId, tenantLocalDate(ctx.now, ctx.timezone));
  return {
    context,
    requiredDepartmentMissing: !effective.fields.departmentId,
    sourceDepartmentId: await sourceDepartmentId(tx, ctx, employeeId, input.employment.effectiveDate, before, {
      hidden: ['hidden', 'absent'].includes(form.fieldModes['preset:departmentId'] ?? 'editable'),
    }),
    ...(partTimes ? { partTimes } : {}),
    value: {
      employeeId,
      form: {
        ...form,
        fieldModes,
        customFields: await getCustomFieldsForInheritance(tx, ctx.tenantId),
      },
      ...inheritancePreview(displayed),
      ...(positionApplies ? { positionCleared } : {}),
      before: before
        ? { fields: visible('preset', before.fields), customFields: visible('custom', before.customFields) }
        : null,
      employeeRevision: employee.revision,
      allowDirectTransfer: input.initiator === 'hr' && settings.allowDirectTransfer,
    },
  };
}

/**
 * 联动“转交部门负责人”要的原部门（预览的 `before` 对受限读者恒为 null，不再拿它取，F-640 第 6 轮 P2-2）。
 * 看全部的读者取真实前驱的部门；受限读者只取历史记录范围内读得到的最近前驱的部门（与历史记录列表同一判定），
 * 所以他看不到的 D 不外露，有 D / 没有 D 的两条链给出同一结果。部门字段在表单里隐藏时不给。
 * 保存时仍由联动命令事务按调出部门的写范围与负责人身份重新校验（linkage/access.ts），这里只是预填。
 */
async function sourceDepartmentId(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  effectiveDate: string,
  before: Awaited<ReturnType<typeof findPredecessor>>,
  form: { hidden: boolean },
) {
  if (form.hidden) return null;
  const record =
    ctx.scope && !ctx.scope.all
      ? await findReadablePredecessor(tx, ctx.tenantId, employeeId, effectiveDate, ctx.scope)
      : before;
  return record?.fields.departmentId ?? null;
}

const PART_TIME_FIELD_CODES = {
  serviceType: 'partTimeType',
  departmentId: 'departmentId',
  positionId: 'positionId',
  startDate: partTimePermissionCode('startDate'),
  endDate: partTimePermissionCode('endDate'),
} as const;

/** 兼职调整区按操作人的任职记录字段查看权裁剪列（行的取舍已在端口按 DEC-177 做完）；viewable 缺省 = 不限。 */
export function visiblePartTimes(partTimes: OngoingPartTimes, viewable: ReadonlySet<string> | undefined) {
  const shown = (field: keyof typeof PART_TIME_FIELD_CODES) =>
    viewable === undefined || viewable.has(PART_TIME_FIELD_CODES[field]);
  return {
    hiddenCount: partTimes.hiddenCount,
    items: partTimes.items.map((item) => ({
      id: item.id,
      ...Object.fromEntries(
        (Object.keys(PART_TIME_FIELD_CODES) as (keyof typeof PART_TIME_FIELD_CODES)[])
          .filter(shown)
          .map((field) => [field, item[field]]),
      ),
    })),
  };
}
