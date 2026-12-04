import { lockTransferParticipants } from './transfer-locks.js';
import type { EstablishmentWarning } from './activation-checks.js';
import { sql, type Tx } from '@italent/db';
import { z } from 'zod';
import { assertRevision } from './context.js';
import { AppError } from '../../errors.js';
import { normalizeBusinessPatch, normalizeEmploymentInput, normalizedUuid, parseEmploymentInput } from './fields.js';
import { editEmploymentRecord } from './record-edit.js';
import { lockEmploymentEmployee, rowsOf } from './record-store.js';
import { createEmploymentBusiness } from './write-service.js';
import type { EmploymentContext } from './types.js';
import { previewEmploymentEditForwardUpdate, previewEmploymentForwardUpdate } from './forward-preview.js';

const schema = z.strictObject({
  items: z
    .array(
      z.discriminatedUnion('operation', [
        z.strictObject({ operation: z.literal('create'), business: z.unknown() }),
        z.strictObject({
          operation: z.literal('edit'),
          id: normalizedUuid,
          revision: z.number().int().positive(),
          patch: z.unknown(),
        }),
      ]),
    )
    .min(1)
    .max(100),
  updateLaterEmployment: z.enum(['是', '否', '']).nullable().optional(),
});

export function normalizeEmploymentImport(input: unknown) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', '任职导入批次不合法', parsed.error.issues);
  const edited = parsed.data.items.filter((item) => item.operation === 'edit').map((item) => item.id);
  if (new Set(edited).size !== edited.length) throw new AppError('VALIDATION_FAILED', '批次不能重复编辑同一任职记录');
  const items = parsed.data.items.map((item, index) => {
    try {
      if (item.operation === 'create') {
        const business = cleanImportProvince(item.business);
        parseEmploymentInput(business);
        return { ...item, business };
      }
      const patch = cleanImportProvince(item.patch);
      normalizeBusinessPatch(patch);
      return { ...item, patch };
    } catch (error) {
      throw importProvinceError(error, index);
    }
  });
  assertDistinctSameDayTransitions(items);
  return { ...parsed.data, items };
}

function cleanImportProvince(row: unknown): unknown {
  if (!row || typeof row !== 'object' || !('fields' in row)) return row;
  const fields = row.fields;
  if (!fields || typeof fields !== 'object' || !('placeRegionCode' in fields)) return row;
  const { placeRegionCode, ...rest } = fields;
  if (typeof placeRegionCode !== 'string') return row;
  const code = placeRegionCode.trim();
  return { ...row, fields: code ? { ...rest, placeRegionCode: code } : rest };
}

function importProvinceError(error: unknown, index: number): unknown {
  if (!(error instanceof AppError) || error.code !== 'VALIDATION_FAILED') return error;
  const details = error.details as { field?: string; reason?: string } | undefined;
  if (details?.field !== 'placeRegionCode') return error;
  return new AppError(error.code, error.message, { ...details, index });
}

/**
 * DEC-108（原站 SenFAQ 106169520）：页面、接口不限制同日多条，导入要求同一员工同一生效日的多条异动类型不同。
 * 批次整体成功或整体失败（DEC-067），逐行给出原因。复刻尚无“异动类型”字段，暂以业务类型判定，补字段后改按异动类型。
 * TODO(需取证 #43)：库中已有的同日记录是否参与比较未实测，暂只比较本批次内的行。
 */
function assertDistinctSameDayTransitions(items: readonly { operation: string; business?: unknown }[]) {
  const seen = new Map<string, number>();
  const rows: { index: number; duplicateOf: number; effectiveDate: string; kind: string }[] = [];
  items.forEach((item, index) => {
    if (item.operation !== 'create') return;
    const { kind, effectiveDate } = parseEmploymentInput(item.business);
    const key = `${effectiveDate}:${kind}`;
    const first = seen.get(key);
    if (first === undefined) seen.set(key, index);
    else rows.push({ index, duplicateOf: first, effectiveDate, kind });
  });
  if (rows.length) {
    throw new AppError('VALIDATION_FAILED', '同一生效日导入的多条任职，异动类型不能相同', {
      reason: 'IMPORT_SAME_DAY_TRANSITION_DUPLICATE',
      rows,
    });
  }
}

/** 导入预览逐项返回计划，不取锁也不保留批内模拟写入。 */
export async function previewEmploymentImport(tx: Tx, ctx: EmploymentContext, employeeId: string, raw: unknown) {
  const input = normalizeEmploymentImport(raw);
  const items = [];
  for (const [index, item] of input.items.entries()) {
    try {
      items.push(
        item.operation === 'create'
          ? await previewEmploymentForwardUpdate(tx, ctx, employeeId, normalizeEmploymentInput(ctx, item.business))
          : await previewEmploymentEditForwardUpdate(tx, ctx, item.id, normalizeBusinessPatch(item.patch)),
      );
    } catch (error) {
      throw importProvinceError(error, index);
    }
  }
  return { items, notice: '预览不模拟批内前项写入，申请制结果以生效时为准' };
}

/** 07 A6/A7：结构化导入核心端口；模板/人员导入界面接入时复用，批次整体提交。 */
export async function importEmploymentRecords(tx: Tx, ctx: EmploymentContext, employeeId: string, raw: unknown) {
  const input = normalizeEmploymentImport(raw);
  await lockImportParticipants(tx, ctx, employeeId, input);
  await lockEmploymentEmployee(tx, ctx, employeeId, ctx.expectedRevision);
  await validateImportRevisions(tx, ctx, employeeId, input);
  const warnings: EstablishmentWarning[] = [];
  const createOptions = {
    forwardUpdate: input.updateLaterEmployment !== '否',
    establishmentWarnings: warnings,
    forwardTrigger: 'import' as const,
  };
  const results = [];
  for (const [index, item] of input.items.entries()) {
    try {
      results.push(await writeImportItem(tx, ctx, employeeId, item, createOptions));
    } catch (error) {
      throw importProvinceError(error, index);
    }
  }
  const employee = await lockEmploymentEmployee(tx, ctx, employeeId);
  return { items: results, revision: employee.revision, warnings };
}

async function writeImportItem(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  item: ReturnType<typeof normalizeEmploymentImport>['items'][number],
  options: { forwardUpdate: boolean; establishmentWarnings: EstablishmentWarning[] },
) {
  if (item.operation === 'create') {
    const business = normalizeEmploymentInput(ctx, item.business);
    // R2-T03 §4：离职不走任职新增导入，改用离职入口（历史离职导入归 F-139）
    if (business.kind === 'leave' || business.kind === 'retirement')
      throw new AppError('VALIDATION_FAILED', '离职请使用离职入口办理，不支持任职新增导入', {
        reason: 'EXIT_IMPORT_USE_EXIT_ENDPOINT',
      });
    if (business.mode !== 'direct' || !['transfer', 'regularization', 'org_adjustment'].includes(business.kind)) {
      throw new AppError('VALIDATION_FAILED', '任职新增导入仅支持直接调动、转正、组织调整');
    }
    const employee = await lockEmploymentEmployee(tx, ctx, employeeId);
    return createEmploymentBusiness(tx, { ...ctx, expectedRevision: employee.revision }, employeeId, business, options);
  } else {
    // 已在员工锁下校验整批原 revision；这里仅承接本事务前项产生的版本变化。
    const revision = await importRecordRevision(tx, ctx, employeeId, item.id);
    return editEmploymentRecord(
      tx,
      { ...ctx, expectedRevision: revision },
      item.id,
      normalizeBusinessPatch(item.patch),
      'import',
      // 07 A7.1 / AC-FWD-10：编辑模式始终向后更新，新增开关不影响它。
      { ...options, forwardUpdate: true },
    );
  }
}

async function importRecordRevision(tx: Tx, ctx: EmploymentContext, employeeId: string, id: string) {
  const [owner] = rowsOf<{ revision: number }>(
    await tx.execute(sql`
    SELECT revision FROM employment_business_objects WHERE tenant_id=${ctx.tenantId}
      AND employee_id=${employeeId}::uuid AND id=${id}::uuid LIMIT 1
  `),
  );
  if (!owner) throw new AppError('NOT_FOUND', '导入编辑目标不属于此员工');
  return owner.revision;
}

async function validateImportRevisions(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  input: ReturnType<typeof normalizeEmploymentImport>,
) {
  for (const item of input.items) {
    if (item.operation === 'edit') {
      assertRevision(item.revision, await importRecordRevision(tx, ctx, employeeId, item.id));
    }
  }
}

/** 批内各行可能分别新增下属，整批取同一组锁，不能等处理到下一行再倒序追加。 */
export async function lockImportParticipants(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  input: ReturnType<typeof normalizeEmploymentImport>,
) {
  const ids = input.items.flatMap((item) =>
    item.operation === 'create'
      ? (normalizeEmploymentInput(ctx, item.business).fields.addedSubordinateIds ?? [])
      : (normalizeBusinessPatch(item.patch).fields?.addedSubordinateIds ?? []),
  );
  await lockTransferParticipants(tx, ctx, employeeId, ids);
}
