import { validateProvinceCode } from '../insurance/province-code.js';
import { employmentDashboardDate, refreshApprovedDashboardDate } from '../approval/dashboard-date.js';
import { validateEmploymentForm } from './employment-forms.js';
import { validateEmploymentType } from './employment-types.js';
import { isUuid, pgErrorCode, sql, type Tx } from '@italent/db';
import { PART_TIME_KIND } from '@italent/domain';
import { AppError } from '../../errors.js';
import { assertRevision } from './context.js';
import type { PreparedInheritance } from './inheritance.js';
import type { VersionStatus } from './employee-status.js';
import { appendFieldOrigins, projectPayloadMarkers, type FieldOriginDraft } from './field-origin-store.js';
import {
  PRESET_FIELD_NAMES,
  type ChangeType,
  type EmploymentBusiness,
  type EmploymentContext,
  type PresetFields,
} from './types.js';

export interface EmploymentEmployeeRow {
  id: string;
  tenantId: string;
  code: string | null;
  name: string;
  revision: number;
}

export interface EmploymentPayloadRow extends PreparedInheritance {
  id: string;
  tenantId: string;
  employeeId: string;
  businessId: string;
  versionNo: number;
  previousVersionId: string | null;
  commandId?: string | null;
  triggerBusinessId?: string | null;
  isRecordSnapshot?: boolean;
  kind: EmploymentBusiness['kind'];
  changeType?: ChangeType | null;
  mode: 'direct' | 'application';
  effectiveDate: string;
  lastWorkDate: string | null;
  formId: string;
  selectedStaffId: string | null;
  /** 人工计划生效日（F-140）：读自库；写入时由 insertEmploymentRow 丢弃，由插入触发器维护（迁移 0130）。 */
  plannedEffectiveDate?: string;
  /** F255A：兼职机构的版本存值，不属于人工预置字段。 */
  institutionId?: string | null;
  /** 读自库；写入时由 insertEmploymentRow 丢弃，只经显式状态流转或触发器继承（F-022）。 */
  employeeStatus?: number;
  entryStatus?: number | null;
}

export interface LockedEmploymentBusiness {
  id: string;
  employeeId: string;
  revision: number;
  employee: EmploymentEmployeeRow;
  payload: EmploymentPayloadRow;
  state: EmploymentBusiness['status'];
  eventNo: number;
}

export function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

function camelCase(field: string): string {
  return field.replace(/_([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase());
}

export function camelRow(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [camelCase(key), value]));
}

export function snapshotFields(row: Record<string, unknown>): PresetFields {
  return Object.fromEntries(
    PRESET_FIELD_NAMES.map((key) => [
      key,
      key === 'workYearCompanyBefore' ? Number(row[key] ?? 0) : (row[key] ?? null),
    ]),
  ) as unknown as PresetFields;
}

export async function lockEmploymentEmployee(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  expectedRevision?: number,
): Promise<EmploymentEmployeeRow> {
  if (!isUuid(employeeId)) throw new AppError('VALIDATION_FAILED', '员工标识必须是 UUID');
  const [row] = rowsOf<Record<string, unknown>>(
    await tx.execute(sql`
      SELECT id, tenant_id, code, name, revision FROM employment_employees
      WHERE tenant_id = ${ctx.tenantId} AND id = ${employeeId}::uuid FOR NO KEY UPDATE
    `),
  );
  if (!row) throw new AppError('NOT_FOUND', '员工不存在');
  const employee = camelRow(row) as unknown as EmploymentEmployeeRow;
  if (expectedRevision !== undefined) assertRevision(expectedRevision, employee.revision);
  return employee;
}

/** 预览等只读路径不取行锁，一致性由单个数据库快照保证。 */
export async function readEmploymentEmployee(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
): Promise<EmploymentEmployeeRow> {
  if (!isUuid(employeeId)) throw new AppError('VALIDATION_FAILED', '员工标识必须是 UUID');
  const [row] = rowsOf<Record<string, unknown>>(
    await tx.execute(sql`
      SELECT id, tenant_id, code, name, revision FROM employment_employees
      WHERE tenant_id = ${ctx.tenantId} AND id = ${employeeId}::uuid
    `),
  );
  if (!row) throw new AppError('NOT_FOUND', '员工不存在');
  return camelRow(row) as unknown as EmploymentEmployeeRow;
}

/**
 * 所有业务先锁员工再锁业务头，统一锁顺序，也串行同员工的时间线改动。
 * 兼职底层业务只有兼职模块传 partTime 才能锁到；通用任职写入口（修改 / 流转 / 删除 / 生效重试 / 记录编辑 / 批量编辑 /
 * 导入编辑）缺省遇兼职一律 404（R2-T05 §3.4 P-06 / P-42 / P-43）；反过来传 partTime 时非兼职业务同样 404。
 */
export async function lockEmploymentBusiness(
  tx: Tx,
  ctx: EmploymentContext,
  id: string,
  options: { readonly partTime?: true } = {},
): Promise<LockedEmploymentBusiness> {
  if (!isUuid(id)) throw new AppError('VALIDATION_FAILED', '业务标识必须是 UUID');
  const [owner] = rowsOf<{ employeeId: string }>(
    await tx.execute(sql`
      SELECT employee_id AS "employeeId" FROM employment_business_objects
      WHERE tenant_id = ${ctx.tenantId} AND id = ${id}::uuid LIMIT 1
    `),
  );
  if (!owner) throw new AppError('NOT_FOUND', '任职业务不存在');
  const employee = await lockEmploymentEmployee(tx, ctx, owner.employeeId);
  const [head] = rowsOf<{ id: string; revision: number }>(
    await tx.execute(sql`
      SELECT id, revision FROM employment_business_objects
      WHERE tenant_id = ${ctx.tenantId} AND employee_id = ${employee.id}::uuid AND id = ${id}::uuid FOR UPDATE
    `),
  );
  if (!head) throw new AppError('NOT_FOUND', '任职业务不存在');
  const [rawPayload] = rowsOf<Record<string, unknown>>(
    await tx.execute(sql`
      SELECT * FROM employment_payload_versions
      WHERE tenant_id = ${ctx.tenantId} AND employee_id = ${employee.id}::uuid AND business_id = ${id}::uuid
      ORDER BY version_no DESC LIMIT 1
    `),
  );
  const [event] = rowsOf<{ state: EmploymentBusiness['status']; eventNo: number }>(
    await tx.execute(sql`
      SELECT state, event_no AS "eventNo" FROM employment_state_events
      WHERE tenant_id = ${ctx.tenantId} AND employee_id = ${employee.id}::uuid AND business_id = ${id}::uuid
      ORDER BY event_no DESC LIMIT 1
    `),
  );
  if (!rawPayload || !event) throw new AppError('SERVICE_UNAVAILABLE', '任职业务版本链不完整');
  // 类型守卫先于 revision 校验：对兼职传错 revision 也只得 404，不经 409 带出 actual
  if ((rawPayload.kind === PART_TIME_KIND) !== (options.partTime === true))
    throw new AppError('NOT_FOUND', '任职业务不存在');
  assertRevision(ctx.expectedRevision, head.revision);
  const payload = camelRow(rawPayload);
  return {
    ...head,
    employeeId: employee.id,
    employee,
    payload: { ...payload, fields: snapshotFields(payload) } as unknown as EmploymentPayloadRow,
    ...event,
  };
}

export async function bumpEmploymentEmployee(tx: Tx, ctx: EmploymentContext, employee: EmploymentEmployeeRow) {
  await tx.execute(sql`
    UPDATE employment_employees SET revision = ${employee.revision + 1}
    WHERE tenant_id = ${ctx.tenantId} AND id = ${employee.id}::uuid
  `);
  employee.revision += 1;
}

export async function bumpEmploymentBusiness(tx: Tx, ctx: EmploymentContext, business: LockedEmploymentBusiness) {
  await tx.execute(sql`
    UPDATE employment_business_objects SET revision = ${business.revision + 1}
    WHERE tenant_id = ${ctx.tenantId} AND id = ${business.id}::uuid
  `);
  business.revision += 1;
  // F-417③：离职内部生效会另持业务对象，外层快照可能过期；投影必须取同事务最新载荷。
  if (business.payload.mode === 'application') {
    const [date] = rowsOf<{ kind: string; effective: string; last: string | null }>(
      await tx.execute(sql`SELECT kind, effective_date::text AS effective, last_work_date::text AS last
        FROM employment_payload_versions WHERE tenant_id=${ctx.tenantId} AND business_id=${business.id}::uuid
        ORDER BY version_no DESC LIMIT 1`),
    );
    if (!date) throw new AppError('SERVICE_UNAVAILABLE', '任职业务版本链不完整');
    await refreshApprovedDashboardDate(
      tx,
      ctx,
      'employment',
      business.id,
      employmentDashboardDate(date.kind, date.last, date.effective),
    );
  }
  await bumpEmploymentEmployee(tx, ctx, business.employee);
}

const TABLES = new Set([
  'employment_business_objects',
  'employment_payload_versions',
  'employment_state_events',
  'employment_cycles',
  'employment_records',
  'employment_record_tombstones',
]);
const VERSION_TABLES = new Set(['employment_payload_versions', 'employment_records']);
const JSON_COLUMNS = new Set(['customFields', 'formSnapshot']);
const ARRAY_COLUMNS = new Set(['deferredFieldCodes', 'explicitFieldCodes']);

type PayloadInput = Pick<EmploymentPayloadRow, 'id' | 'tenantId' | 'employeeId' | 'businessId' | 'previousVersionId'> &
  Partial<Pick<EmploymentPayloadRow, 'deferredFieldCodes' | 'explicitFieldCodes'>> &
  Record<string, unknown>;
type PayloadMarkers = Pick<EmploymentPayloadRow, 'deferredFieldCodes' | 'explicitFieldCodes'>;
type OtherEmploymentTable =
  | 'employment_business_objects'
  | 'employment_state_events'
  | 'employment_cycles'
  | 'employment_records'
  | 'employment_record_tombstones';

interface OriginWrite {
  readonly ctx: Pick<EmploymentContext, 'tenantId' | 'userId' | 'now' | 'commandId'>;
  readonly origins: readonly FieldOriginDraft[] | 'carry-only';
  readonly recordId?: string;
  readonly status?: VersionStatus;
  readonly manualPlan?: boolean;
}

/**
 * 表名固定于本模块；字段名由服务构造，业务值全部绑定为参数。
 * 任职版本（载荷、记录）的人员状态 / 入职状态是所有追加路径共用的继承点（F-022）：调用方展开旧载荷带来的值一律丢弃，
 * 只有业务流转端口经 status 显式给出新状态；未给出时由插入触发器按版本链继承（迁移 0062）。
 */
export async function insertEmploymentRow(
  tx: Tx,
  table: 'employment_payload_versions',
  input: PayloadInput,
  write: OriginWrite,
): Promise<PayloadMarkers>;
export async function insertEmploymentRow(
  tx: Tx,
  table: OtherEmploymentTable,
  input: Record<string, unknown>,
  status?: VersionStatus,
): Promise<void>;
export async function insertEmploymentRow(
  tx: Tx,
  table: string,
  input: Record<string, unknown>,
  write?: VersionStatus | OriginWrite,
): Promise<void | PayloadMarkers> {
  if (table === 'employment_payload_versions') {
    if (!write || !('origins' in write) || write.ctx.tenantId !== input.tenantId)
      throw new TypeError('载荷版本缺少同租户字段来源');
    const payload = input as PayloadInput;
    const origins = write.origins === 'carry-only' ? [] : write.origins;
    const markers = await projectPayloadMarkers(tx, write.ctx, payload, origins);
    await insertVersionRow(tx, table, { ...input, ...markers, manualPlan: write.manualPlan ?? false }, write.status);
    await appendFieldOrigins(
      tx,
      write.ctx,
      origins.map((row) => ({
        ...row,
        businessId: payload.businessId,
        employeeId: payload.employeeId,
        payloadVersionId: payload.id,
        recordId: write.recordId,
      })),
    );
    return markers;
  }
  await insertVersionRow(tx, table, input, write as VersionStatus | undefined);
}

async function insertVersionRow(tx: Tx, table: string, input: Record<string, unknown>, status?: VersionStatus) {
  if (VERSION_TABLES.has(table)) {
    await validateEmploymentForm(tx, String(input.tenantId), input.employmentForm);
    await validateEmploymentType(tx, String(input.tenantId), input.employmentType);
  }
  if (!TABLES.has(table)) throw new TypeError('非任职模块写入表');
  const values = VERSION_TABLES.has(table) ? versionValues(input, status) : input;
  if (table === 'employment_payload_versions') values.manualPlan = input.manualPlan;
  const keys = Object.keys(values).filter((key) => values[key] !== undefined);
  const columns = sql.join(
    keys.map((key) => sql.identifier(key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`))),
    sql`, `,
  );
  const parameters = sql.join(
    keys.map((key) => {
      if (key === 'addedSubordinateIds') {
        const ids = values[key] as readonly string[] | null;
        return sql`${ids === null ? null : `{${ids.join(',')}}`}::uuid[]`;
      }
      if (JSON_COLUMNS.has(key)) return sql`${JSON.stringify(values[key])}::jsonb`;
      if (ARRAY_COLUMNS.has(key)) {
        const entries = values[key] as readonly string[];
        return sql`ARRAY[${sql.join(
          entries.map((entry) => sql`${entry}`),
          sql`, `,
        )}]::text[]`;
      }
      return sql`${values[key]}`;
    }),
    sql`, `,
  );
  const statement = sql`INSERT INTO ${sql.identifier(table)} (${columns}) VALUES (${parameters})`;
  const region = values.placeRegionCode;
  if (!VERSION_TABLES.has(table) || typeof region !== 'string') {
    await tx.execute(statement);
    return;
  }
  try {
    // F-605 §2：用保存点先撤销失败写入，才能复查可能发生变化的字典。
    await tx.transaction((savepoint) => savepoint.execute(statement));
  } catch (error) {
    if (pgErrorCode(error) === '23503' && violatedConstraint(error, `${table}_place_region_fk`))
      await validateProvinceCode(tx, region, 'placeRegionCode');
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

function versionValues(input: Record<string, unknown>, status?: VersionStatus): Record<string, unknown> {
  // 人工计划生效日只由插入触发器按“人工版本取本版本日期、派生版本沿用上一版本”写入（迁移 0130，F-140 约束 2）。
  const {
    employeeStatus: _status,
    entryStatus: _entry,
    plannedEffectiveDate: _planned,
    manualPlan: _manual,
    placeRegionLevel: _placeRegionLevel,
    ...values
  } = input;
  return status ? { ...values, employeeStatus: status.employeeStatus, entryStatus: status.entryStatus } : values;
}
