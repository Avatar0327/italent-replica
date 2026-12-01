import { adminRegions, eq, type Tx } from '@italent/db';
import { z } from 'zod';
import { AppError } from '../../errors.js';

export const provinceCodeSchema = z
  .string()
  .length(6)
  .regex(/^[0-9]{6}$/)
  .nullable();
type ProvinceCodeReason = 'REGION_CODE_INVALID' | 'REGION_CODE_NOT_FOUND' | 'REGION_NOT_PROVINCE';

export function provinceCodeError(field: string, reason: ProvinceCodeReason) {
  return new AppError('VALIDATION_FAILED', '省份编码不合法', { field, reason });
}

/** F-605 §2：各业务入口在通过自身授权后，使用同一省级字典语义。 */
export async function validateProvinceCode(tx: Tx, code: string | null | undefined, field: string) {
  if (code === null || code === undefined) return;
  if (!provinceCodeSchema.safeParse(code).success) throw provinceCodeError(field, 'REGION_CODE_INVALID');
  const [region] = await tx
    .select({ level: adminRegions.level })
    .from(adminRegions)
    .where(eq(adminRegions.code, code))
    .limit(1);
  if (!region) throw provinceCodeError(field, 'REGION_CODE_NOT_FOUND');
  if (region.level !== 1) throw provinceCodeError(field, 'REGION_NOT_PROVINCE');
}
