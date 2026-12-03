import { PLACE_REGION_FIELD } from '@italent/domain';
import { sameValue } from '../foundation/forms/values.js';
import type { FieldValues, TransferFormModel } from './types.js';

export const province = PLACE_REGION_FIELD.code;
const formCode = `preset:${province}`;

export function provinceMode(model: TransferFormModel) {
  if (model.initiator !== 'hr' || !model.preview || !Object.hasOwn(model.preview.fields, province)) return 'absent';
  if (model.catalog.viewableFields && !model.catalog.viewableFields.includes(province)) return 'absent';
  const mode = model.preview.form.fieldModes[formCode];
  return mode === 'editable' && model.catalog.editableFields && !model.catalog.editableFields.includes(province)
    ? 'readonly'
    : mode;
}

export function withoutProvince(fields: FieldValues): FieldValues {
  const { [province]: _province, ...other } = fields;
  return other;
}

export function transferFields(model: TransferFormModel): FieldValues {
  const baseline =
    model.provinceBaseline !== undefined
      ? model.provinceBaseline
      : (model.preview?.before?.fields[province] ?? model.preview?.fields[province]);
  const value = model.fields[province];
  return provinceMode(model) === 'editable' &&
    (value === null || (typeof value === 'string' && /^[0-9]{6}$/.test(value))) &&
    !sameValue(value, baseline)
    ? model.fields
    : withoutProvince(model.fields);
}

export function forgetProvince(model: TransferFormModel): TransferFormModel {
  const { pendingDraft, ...rest } = model;
  return {
    ...rest,
    fields: withoutProvince(model.fields),
    provinceBaseline: undefined,
    ...(pendingDraft ? { pendingDraft: { ...pendingDraft, fields: withoutProvince(pendingDraft.fields) } } : {}),
  };
}
