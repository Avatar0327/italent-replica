import { employeePositionApplicability, isEmployeeTransfer } from '../transfer/employee-position.js';
import { sql, type Tx } from '@italent/db';
import { FORM_DEPENDENCY_RESET, changedInputFields, requestInputFields } from '@italent/domain';
import { AppError } from '../../errors.js';
import { SYSTEM_USER_ID } from '../../system-actor.js';
import { derivationFields } from './field-derivations.js';
import {
  appendFieldOrigins,
  loadFieldOrigins,
  sameValue,
  settleFieldValues,
  type FieldOriginDraft,
  type SettledFields,
} from './field-origin-store.js';
import type { PreparedFormInheritance } from './inheritance.js';
import { camelRow, rowsOf, snapshotFields, type EmploymentPayloadRow } from './record-store.js';
import type {
  EmploymentBusinessPatch,
  EmploymentContext,
  EmploymentRecord,
  NormalizedEmploymentInput,
  PresetFields,
} from './types.js';

interface OriginActorOptions {
  readonly approvalEdit?: boolean;
  readonly systemInput?: boolean;
}

export function originActorKind(
  ctx: Pick<EmploymentContext, 'userId' | 'systemProxy'>,
  business: { readonly employeeId: string; readonly selfServiceEmployeeId?: string },
  options: OriginActorOptions,
) {
  if (options.approvalEdit) return 'approval-edit';
  if (ctx.userId === SYSTEM_USER_ID || ctx.systemProxy || options.systemInput) return 'system-input';
  return business.employeeId === business.selfServiceEmployeeId ? 'employee-input' : 'hr-input';
}

export async function fieldOriginEditor(
  tx: Tx,
  ctx: EmploymentContext,
  before: EmploymentPayloadRow,
  options: OriginActorOptions,
) {
  // 审批编辑优先；保存后的自助单据同时核对发起类型和此刻的本人绑定。
  const [self] =
    options.approvalEdit || before.kind !== 'transfer'
      ? []
      : rowsOf<{ employeeId: string }>(
          await tx.execute(sql`
      SELECT r.employee_id AS "employeeId" FROM transfer_requests r
      JOIN permission_user_person_links l ON l.tenant_id = r.tenant_id AND l.employee_id = r.employee_id
      WHERE r.tenant_id = ${ctx.tenantId} AND r.business_id = ${before.businessId}
        AND r.initiator = 'employee' AND l.user_id = ${ctx.userId}
    `),
        );
  return originActorKind(ctx, { employeeId: before.employeeId, selfServiceEmployeeId: self?.employeeId }, options);
}

interface FormOriginInput {
  readonly request?: EmploymentBusinessPatch;
  readonly businessId?: string;
  readonly actor: ReturnType<typeof originActorKind>;
  readonly before?: EmploymentPayloadRow;
}

export function formFieldOrigins(
  prepared: PreparedFormInheritance,
  normalized: NormalizedEmploymentInput,
  options: FormOriginInput,
): FieldOriginDraft[] {
  const { request = normalized, before, actor, businessId } = options;
  const changed = before ? changedInputFields(before, prepared) : new Set<string>();
  // F-036 §4.4.1、DEC-977：整版重提带上的同值字段沿用已有来源。
  const entered = new Set(before ? changedInputFields(before, request) : requestInputFields(request));
  const clearsInheritedProvince =
    request.fields?.placeRegionCode === null && !before?.explicitFieldCodes.includes('preset:placeRegionCode');
  if (clearsInheritedProvince) entered.add('preset:placeRegionCode');
  const byField = new Map<string, FieldOriginDraft>();
  for (const origin of prepared.formSnapshot.fieldDerivations ?? []) {
    const field = derivationFields(origin).field;
    const fieldCode = `preset:${field}`;
    const previousRule = before?.formSnapshot.fieldDerivations?.find(
      (previous) => previous.rule === origin.rule && previous.referenceId === origin.referenceId,
    );
    if (previousRule && !changed.has(fieldCode)) continue;
    byField.set(fieldCode, {
      fieldCode,
      originKind: 'derive',
      value: prepared.fields[field],
      derivationRule: origin.rule,
      referenceId: origin.referenceId,
    });
  }
  const sourceBusinessId = normalized.kind === 'org_adjustment' && actor === 'system-input' ? businessId : undefined;
  for (const fieldCode of entered) {
    const clearsProvince = clearsInheritedProvince && fieldCode === 'preset:placeRegionCode';
    if (byField.has(fieldCode) || (before && !changed.has(fieldCode) && !clearsProvince)) continue;
    const value = fieldCode.startsWith('custom:')
      ? prepared.customFields[fieldCode.slice('custom:'.length)]
      : prepared.fields[fieldCode.slice('preset:'.length) as keyof typeof prepared.fields];
    if (value !== undefined) byField.set(fieldCode, { fieldCode, originKind: actor, value, sourceBusinessId });
  }
  if (request.lastWorkDate !== undefined && normalized.lastWorkDate !== (before?.lastWorkDate ?? null))
    byField.set('preset:lastWorkDate', {
      fieldCode: 'preset:lastWorkDate',
      originKind: actor,
      value: normalized.lastWorkDate,
    });

  const reprocess = !before || before.effectiveDate !== prepared.effectiveDate || changed.has('preset:departmentId');
  const policies = prepared.originPolicies.filter(
    ({ fieldCode }) => reprocess || (changed.has(fieldCode) && !byField.has(fieldCode)),
  );
  return [...policies, ...byField.values()];
}

export function discardedFormFields(fields: Partial<PresetFields> | undefined) {
  const discarded: ('directManagerId' | 'sequenceId')[] = [];
  if (!fields) return discarded;
  if (Object.hasOwn(fields, 'departmentId') && !Object.hasOwn(fields, 'directManagerId'))
    discarded.push('directManagerId');
  // DEC-107：交由新职务重新带出序列。
  if (Object.hasOwn(fields, 'postId') && !Object.hasOwn(fields, 'sequenceId')) discarded.push('sequenceId');
  return discarded;
}

export async function endDiscardedFormOverrides(
  tx: Tx,
  ctx: EmploymentContext,
  before: EmploymentPayloadRow,
  prepared: PreparedFormInheritance,
  discarded: ReturnType<typeof discardedFormFields>,
  origins: FieldOriginDraft[],
) {
  const fields = new Map(discarded.map((field) => [`preset:${field}`, field]));
  for (const { fieldCode, originKind } of origins) if (originKind === 'derive') fields.delete(fieldCode);
  for (const fieldCode of prepared.explicitFieldCodes) fields.delete(fieldCode);
  if (!fields.size) return;
  const states = await loadFieldOrigins(tx, ctx, before.businessId, [...fields.keys()]);
  const changed = changedInputFields(before, prepared);
  for (const [fieldCode, field] of fields) {
    const override = states.get(fieldCode)?.override;
    if (!override && !before.explicitFieldCodes.includes(fieldCode)) continue;
    const dependency = field === 'sequenceId' ? 'postId' : 'departmentId';
    // 同一引用带出的值沿用原派生来源；整版重提时可能再次带上引用。
    if (override?.originKind === 'derive' && !changed.has(`preset:${dependency}`)) continue;
    const policy = prepared.originPolicies.find((row) => row.fieldCode === fieldCode);
    const index = origins.findIndex((row) => row.fieldCode === fieldCode);
    if (index >= 0) origins.splice(index, 1);
    // DEC-976：放弃旧依赖时，旧填写结束；此处的空值不同于仍会到期解析的延迟字段。
    origins.push(
      prepared.fields[field] == null && policy?.originKind !== 'deferred'
        ? { fieldCode, originKind: 'none', value: null }
        : (policy ?? { fieldCode, originKind: 'none', value: null }),
    );
    if (override)
      origins.push({ fieldCode, originKind: 'fallback', refSeq: override.seq, reason: FORM_DEPENDENCY_RESET });
  }
}

export function exitPlanOrigins(
  before: Pick<EmploymentPayloadRow, 'effectiveDate' | 'lastWorkDate'>,
  after: Pick<EmploymentPayloadRow, 'effectiveDate' | 'lastWorkDate'>,
): FieldOriginDraft[] {
  return (['effectiveDate', 'lastWorkDate'] as const).flatMap((field) =>
    before[field] === after[field]
      ? []
      : [{ fieldCode: `preset:${field}`, originKind: 'hr-input', value: after[field] }],
  );
}

export function copyFieldOrigins(previous: EmploymentRecord): FieldOriginDraft[] {
  return [
    ...Object.entries(previous.fields).map(([field, value]) => [`preset:${field}`, value] as const),
    ...Object.entries(previous.customFields).map(([id, value]) => [`custom:${id}`, value] as const),
  ].map(([fieldCode, value]) => ({
    fieldCode,
    value,
    originKind: 'copy',
    sourceRecordId: previous.id,
    sourceBusinessId: previous.id,
  }));
}

export function appendPayloadFieldOrigins(
  tx: Tx,
  ctx: EmploymentContext,
  payload: Pick<EmploymentPayloadRow, 'id' | 'employeeId' | 'businessId'>,
  recordId: string | undefined,
  origins: readonly FieldOriginDraft[],
) {
  const { id: payloadVersionId, employeeId, businessId } = payload;
  return appendFieldOrigins(
    tx,
    ctx,
    origins.map((row) => ({ ...row, payloadVersionId, employeeId, businessId, recordId })),
  );
}

/** 把 settleFieldValues 的判定结果并入候选态：字段值回到判定后的有效值，退回延迟的字段重新待定。 */
export function applySettledFields<Prepared extends PreparedFormInheritance>(
  prepared: Prepared,
  settled: Pick<SettledFields, 'values' | 'deferred' | 'explicit'>,
): Prepared {
  if (!settled.values.size) return prepared;
  const fields = { ...prepared.fields } as Record<string, unknown>;
  const customFields = { ...prepared.customFields };
  for (const [code, value] of settled.values) {
    if (code.startsWith('preset:')) fields[code.slice('preset:'.length)] = value;
    else customFields[code.slice('custom:'.length)] = value as never;
  }
  // 台账接管的字段，显式 / 待定标记都以折叠结果为准，不再沿用候选态里的旧标记。
  const taken = new Set(settled.values.keys());
  return {
    ...prepared,
    fields: fields as unknown as PresetFields,
    customFields,
    explicitFieldCodes: [...prepared.explicitFieldCodes.filter((code) => !taken.has(code)), ...settled.explicit],
    deferredFieldCodes: [
      ...new Set([...prepared.deferredFieldCodes.filter((code) => !taken.has(code)), ...settled.deferred]),
    ],
  };
}

/**
 * F-036 §4.6 J5：提交前（含同键命令重放，返回台账缓存之前）只读地复判已保存字段值的适用性。
 * 判定出现回落 / 恢复只说明某一层候选值的适用性变了；保存值是否过期要看 §5.3 折叠后的有效值与待定状态
 * 是否还和保存的一致：下层继承值失效而同部门覆盖值仍适用时，保存值依旧有效，放行；
 * 有效保存值确实失效（或失效的层原本在生效）才 409，让客户端刷新后重新保存。只读，不追加来源行。
 * 调用顺序见 sameOrderWriteGuard 的 afterScope：授权与业务写范围复核都通过之后。
 */
export async function requireSavedValuesApplicable(
  tx: Tx,
  ctx: Pick<EmploymentContext, 'tenantId'>,
  businessId: string,
) {
  const [row] = rowsOf<Record<string, unknown>>(
    await tx.execute(sql`
      SELECT * FROM employment_payload_versions
      WHERE tenant_id = ${ctx.tenantId} AND business_id = ${businessId}::uuid
      ORDER BY version_no DESC LIMIT 1
    `),
  );
  if (!row) return;
  const payload = camelRow(row);
  const savedDeferred = new Set(payload.deferredFieldCodes as string[]);
  const positionApplies =
    payload.kind === 'transfer' && (await isEmployeeTransfer(tx, ctx, businessId))
      ? employeePositionApplicability(tx, ctx, payload.effectiveDate as string)
      : undefined;
  const settled = await settleFieldValues(
    tx,
    ctx,
    businessId,
    { fields: snapshotFields(payload), deferredFieldCodes: [...savedDeferred] },
    { positionApplies },
  );
  const decided = new Set(
    settled.origins
      .filter(({ originKind }) => originKind === 'fallback' || originKind === 'restore')
      .map(({ fieldCode }) => fieldCode),
  );
  const saved = (code: string) =>
    code.startsWith('preset:')
      ? (snapshotFields(payload) as unknown as Record<string, unknown>)[code.slice('preset:'.length)]
      : (payload.customFields as Record<string, unknown> | undefined)?.[code.slice('custom:'.length)];
  const stale = [...decided].some(
    (code) =>
      !sameValue(saved(code), settled.values.get(code)) || savedDeferred.has(code) !== settled.deferred.has(code),
  );
  if (stale)
    throw new AppError('CONFLICT', '已保存的字段值不再适用，请刷新后重新保存', { reason: 'FIELD_NOT_APPLICABLE' });
}
