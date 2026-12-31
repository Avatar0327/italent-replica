/** F-645 §8.1 人员导入的冲突清单一行：键、摘要、将被覆盖的字段名，按当前查看人的字段查看权裁剪。 */
import { and, eq, importSheetChunks, type importRowResults, type Tx } from '@italent/db';
import { ONBOARD_COLUMNS, ONBOARD_SHEET, PERSONNEL_OBJECT, tenantLocalDate } from '@italent/domain';
import { AppError } from '../../errors.js';
import { orgNamesAt } from '../org-adjustment/queries.js';
import { authorizeInTransaction, getModuleViewableFieldsInTransaction } from '../permission/module-access.js';
import { EMPLOYEE_OBJECT, EMPLOYMENT_OBJECT } from './context.js';
import { getEmployee } from './employees.js';
import type { ImportReader, ImportSourceRow } from './import-kind.js';
import { view } from './onboard-resolve.js';
import { overwriteFieldsOf } from './onboard-verdict.js';
import { findCurrentRecord } from './read-model.js';

/** 看不到的键不出现；键在而值为 null 才表示没有值。 */
export type OnboardConflict = {
  key: { code?: string | null; sourceCode?: string | null };
  summary: Record<string, unknown>;
  overwriteFields: string[];
};
type Row = typeof importRowResults.$inferSelect;
type Values = ImportSourceRow['values'];

const nothing = () => false;
/** 能否看某字段。不能看整租户时与完全没有查看权一样，一个字段都不给。 */
async function fieldAccess(tx: Tx, viewer: ImportReader, resource: string): Promise<(field: string) => boolean> {
  if (!(await view(tx, viewer, resource))?.all) return nothing;
  const deps = { authorize: authorizeInTransaction(viewer.authorize, tx), clock: viewer.clock };
  const fields = await getModuleViewableFieldsInTransaction(deps, viewer, resource, tx);
  return (field) => !fields || fields.has(field);
}

async function load(tx: Tx, viewer: ImportReader, batchId: string) {
  const { tenantId, batchId: batch, sheet, rows } = importSheetChunks;
  const chunks = await tx
    .select({ rows })
    .from(importSheetChunks)
    .where(and(eq(tenantId, viewer.tenantId), eq(batch, batchId), eq(sheet, ONBOARD_SHEET)));
  const sources = chunks.flatMap((chunk) => (chunk.rows ?? []) as ImportSourceRow[]);
  return {
    today: tenantLocalDate(viewer.clock(), viewer.timezone),
    sources: new Map(sources.map(({ rowNo, values }) => [rowNo, values])),
    employee: await fieldAccess(tx, viewer, EMPLOYEE_OBJECT),
    profile: await fieldAccess(tx, viewer, PERSONNEL_OBJECT),
    record: await fieldAccess(tx, viewer, EMPLOYMENT_OBJECT),
  };
}
type Loaded = ReturnType<typeof load>;

// 勾选和提交会在一个事务里逐行取整批冲突，权限和原始行每个事务只取一次；换事务即按当时权限重取。
const cache = new WeakMap<Tx, Map<string, Loaded>>();
function loadOnce(tx: Tx, viewer: ImportReader, batchId: string): Loaded {
  const loaded = cache.get(tx) ?? new Map<string, Loaded>();
  cache.set(tx, loaded);
  const key = JSON.stringify([viewer.tenantId, viewer.userId, batchId]);
  const found = loaded.get(key) ?? load(tx, viewer, batchId);
  loaded.set(key, found);
  return found;
}

async function findTarget(tx: Tx, tenantId: string, id: string | null, today: string) {
  try {
    return id ? await getEmployee(tx, tenantId, id, today) : null;
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_FOUND') return null;
    throw error;
  }
}

async function departmentName(tx: Tx, tenantId: string, employeeId: string, today: string) {
  const id = (await findCurrentRecord(tx, tenantId, employeeId, today))?.fields.departmentId;
  return id ? ((await orgNamesAt(tx, tenantId, [id], today)).get(id) ?? null) : null;
}

function overwritten(rowNo: number, values: Values) {
  const data = ONBOARD_COLUMNS.flatMap(({ key, letter }) => (key ? [[key, values[letter]?.trim() || null]] : []));
  return overwriteFieldsOf({ rowNo, data: Object.fromEntries(data) as Record<string, string | null> });
}

/** 供处理器的 conflict 使用。目标不存在、看不到时与完全没有查看权同形，不透露任何目标信息。 */
export async function onboardConflict(tx: Tx, viewer: ImportReader, row: Row): Promise<OnboardConflict> {
  const { today, sources, employee, profile, record } = await loadOnce(tx, viewer, row.batchId);
  const { tenantId } = viewer;
  const target = employee === nothing ? null : await findTarget(tx, tenantId, row.targetId, today);
  if (!target) return { key: {}, summary: {}, overwriteFields: [] };
  const values = sources.get(row.rowNo) ?? {};
  return {
    // 原系统人员编码随工号列授权：看不到工号时两个都不给。
    key: employee('code') ? { code: values.C?.trim() || null, sourceCode: row.sourceCode } : {},
    summary: {
      ...(employee('name') && { name: target.name }),
      ...(employee('code') && { code: target.code }),
      ...(employee('status') && { status: target.status }),
      ...(record('departmentId') && { departmentName: await departmentName(tx, tenantId, target.id, today) }),
    },
    overwriteFields: overwritten(row.rowNo, values).filter((f) => (f === 'name' ? employee(f) : profile(f))),
  };
}
