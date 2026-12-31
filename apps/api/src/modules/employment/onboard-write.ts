/**
 * F-645 S1b-5a 人员导入：一行的写入（设计 §3.3、§6.3）。人员、档案、教育、账号、任职、来源映射全部在调用方给的
 * 同一事务里，任何一步抛错都整行回滚。调用方须先取好租户初始化门的共享锁，并传入已解析完的行。
 */
import { sql, type Tx } from '@italent/db';
import { ONBOARD_SHEET } from '@italent/domain';
import { AppError } from '../../errors.js';
import { lockOrganizationSettings } from '../org/locks.js';
import { provisionEmployeeUser } from '../permission/user-provisioning.js';
import { appendEmployee } from '../personnel/employee-write.js';
import { saveSubset } from '../personnel/subsets.js';
import { createEmployee } from './employees.js';
import type { ImportReader } from './import-kind.js';
import { ImportUnitError } from './import-worker.js';
import { onboardColumn, requireOnboardImportAccess } from './onboard-authority.js';
import type { ResolvedOnboardRow } from './onboard-resolve.js';
import { lockEmploymentEmployee, rowsOf } from './record-store.js';
import type { EmploymentContext } from './types.js';
import { createEmploymentBusiness } from './write-service.js';

const failed = (column: string | null, reason: string) => new ImportUnitError([{ column, reason }]);

/** 重试也不会变的 409，对应的列号和原因码。其余 409 是并发冲突，不能记成这一行的错。 */
const LASTING_CONFLICTS = new Map<unknown, readonly [column: string | null, reason: string]>([
  ['ACCOUNT_BOUND_TO_OTHER_PERSON', ['E', 'LOGIN_BOUND_OTHER']],
  ['EMPLOYEE_BLACKLISTED', [null, 'VALIDATION_FAILED']],
  ['ESTABLISHMENT_EXCEEDED', [null, 'VALIDATION_FAILED']],
]);

/** 领域错误转成人员模板的行错误（DEC-1537①）。原消息会带看不见的人和部门，只留列号和原因码。 */
function rowError(error: unknown, data: ResolvedOnboardRow['data']): unknown {
  if (!(error instanceof AppError) || error instanceof ImportUnitError || error.status >= 500) return error;
  const { field, reason } = (error.details ?? {}) as { field?: unknown; reason?: unknown };
  if (error.status === 409) {
    const lasting = LASTING_CONFLICTS.get(reason);
    return lasting ? failed(...lasting) : error;
  }
  return failed(typeof field === 'string' ? onboardColumn(field, data) : null, 'VALIDATION_FAILED');
}

/** 建人端口只在工号重复时抛不带原因的 CONFLICT。 */
function codeTaken(error: unknown): never {
  throw error instanceof AppError && error.code === 'CONFLICT' && !error.details
    ? failed('C', 'CONFLICT_APPEARED')
    : error;
}

export async function writeOnboardRow(
  tx: Tx,
  ctx: ImportReader,
  batch: { readonly id: string },
  row: ResolvedOnboardRow,
): Promise<string> {
  const now = ctx.clock();
  const plan = await requireOnboardImportAccess(tx, { ...ctx, clock: () => now }, row);
  // DEC-1629④：这里只新增人员。已命中的行走到这里是调用方分错了，不能另建一个人；先判授权，无权的人看不出是否命中
  if (row.byCode || row.bySource) throw new Error('导入行已命中现有人员，不能按新增写入');
  const { tenantId, userId, timezone } = ctx;
  let seq = 0;
  /** 每次端口调用一个命令号，序号从 1 连续递增，按它能精确查回这一步的审计。 */
  const call = async <T>(port: (write: EmploymentContext) => Promise<T>): Promise<T> => {
    const commandId = `import:${batch.id}:${ONBOARD_SHEET}:${row.rowNo}:${(seq += 1)}`;
    try {
      return await port({ tenantId, userId, timezone, now, commandId, expectedRevision: 0 });
    } catch (error) {
      throw rowError(error, row.data);
    }
  };

  const { employee, profile, education, hire } = plan;
  const { id } = await call((write) => createEmployee(tx, write, employee).catch(codeTaken));
  await call((write) => appendEmployee(tx, write, id, profile, false));
  if (education) await call((write) => saveSubset(tx, write, id, 'education', education));
  // 与录用、同步开账号的次序一致：先锁组织设置，再动账号和成员，避免与它们互相等待
  await lockOrganizationSettings(tx, tenantId);
  const account = { employeeId: id, loginEmail: String(profile.email), displayName: employee.name };
  await call((write) => provisionEmployeeUser(tx, write, { ...account, accountRequired: true }));
  await call(async (write) => {
    const { revision } = await lockEmploymentEmployee(tx, write, id);
    const context = { ...write, expectedRevision: revision };
    return createEmploymentBusiness(tx, context, id, { ...hire, customFields: {} });
  });

  // 只认“同租户同原系统编码”这一条约束，别的唯一键冲突照常抛出
  const mapped =
    await tx.execute(sql`INSERT INTO employee_import_mappings (tenant_id, source_code, employee_id, batch_id)
    VALUES (${tenantId}, ${row.data!.sourceCode}, ${id}, ${batch.id})
    ON CONFLICT ON CONSTRAINT employee_import_mappings_tenant_id_source_code_pk DO NOTHING RETURNING employee_id`);
  if (!rowsOf(mapped).length) throw failed('B', 'CONFLICT_APPEARED');
  return id;
}
