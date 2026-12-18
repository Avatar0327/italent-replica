import { adminRegions, eq, pgErrorCode, type Tx } from '@italent/db';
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
export async function validateProvinceCode(tx: Tx, code: unknown, field: string) {
  if (code === null || code === undefined) return;
  if (typeof code !== 'string' || !provinceCodeSchema.safeParse(code).success)
    throw provinceCodeError(field, 'REGION_CODE_INVALID');
  const [region] = await tx
    .select({ level: adminRegions.level })
    .from(adminRegions)
    .where(eq(adminRegions.code, code))
    .limit(1);
  if (!region) throw provinceCodeError(field, 'REGION_CODE_NOT_FOUND');
  if (region.level !== 1) throw provinceCodeError(field, 'REGION_NOT_PROVINCE');
}

/** F-605 §2：保存点回滚后，仅省份外键冲突可以重新查字典并映射为字段错误。 */
export async function writeWithProvinceCode(
  tx: Tx,
  code: unknown,
  field: string,
  constraint: string,
  write: (tx: Tx) => Promise<unknown>,
) {
  if (typeof code !== 'string') {
    await write(tx);
    return;
  }
  try {
    await tx.transaction(write);
  } catch (error) {
    if (pgErrorCode(error) === '23503' && violatedConstraint(error, constraint))
      await validateProvinceCode(tx, code, field);
    throw error;
  }
}

function violatedConstraint(error: unknown, name: string): boolean {
  for (let depth = 0; depth < 5 && typeof error === 'object' && error !== null; depth++) {
    const { constraint, constraint_name, cause } = error as {
      constraint?: unknown;
      constraint_name?: unknown;
      cause?: unknown;
    };
    if (constraint === name || constraint_name === name) return true;
    error = cause;
  }
  return false;
}
