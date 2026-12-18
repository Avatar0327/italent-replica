import { PLACE_REGION_FIELD } from '@italent/domain';
import { sameValue, type Values } from '../foundation/forms/values.js';

export const workplaceProvince = PLACE_REGION_FIELD.code;

export function provinceProjection(values?: Values): Values {
  return values && Object.hasOwn(values, workplaceProvince) ? { [workplaceProvince]: values[workplaceProvince] } : {};
}

export function provinceChanges(values: Values, baseline: Values): Values {
  const value = values[workplaceProvince];
  return value === undefined || sameValue(value, baseline[workplaceProvince]) ? {} : provinceProjection(values);
}
