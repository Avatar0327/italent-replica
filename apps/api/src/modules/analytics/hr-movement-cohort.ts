import { sql, type Tx } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import type { SQL } from 'drizzle-orm';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext } from '../../tenant-context.js';
import { employmentCreator } from '../employment/context.js';
import { employmentVisibilitySql } from '../employment/visibility.js';
import {
  authorizeInTransaction,
  getModuleViewableFieldsInTransaction,
  resolveModuleScopeInTransaction,
  type ModuleScope,
} from '../permission/module-access.js';

const SOURCE_OBJECT = MODULE_OBJECTS.employmentRecord.code;
export const MOVEMENT_EMPLOY_TYPES = ['internal', 'intern', 'all'] as const;
export interface MovementFilters {
  readonly employType?: (typeof MOVEMENT_EMPLOY_TYPES)[number];
  readonly recordStart?: { readonly from: string; readonly to: string };
}

interface Capabilities {
  readonly employType?: typeof MOVEMENT_EMPLOY_TYPES;
  readonly recordStart?: true;
  readonly hireSource?: true;
  readonly transferType?: true;
}
export interface MovementCohort {
  readonly capabilities: Capabilities;
  readonly scope: ModuleScope | undefined;
  readonly filters: MovementFilters;
}

/** F-605 §6.1：能力只取请求时的任职对象及字段权。显式筛选还要裁相同任职 list 的记录范围。 */
export async function movementSourceAccess(
  tx: Tx,
  deps: TenantRouteDeps,
  ctx: TenantContext,
  flow: boolean,
  filters: MovementFilters,
): Promise<MovementCohort> {
  const authorize = authorizeInTransaction(deps.authorize, tx);
  const allowed = await authorize({ ...ctx, action: 'object.view', resource: SOURCE_OBJECT });
  const fields = allowed ? await getModuleViewableFieldsInTransaction(deps, ctx, SOURCE_OBJECT, tx) : new Set();
  const has = (key: string) => allowed && (fields === undefined || fields.has(key));
  const capabilities: Capabilities = {
    ...(has('employType') ? { employType: MOVEMENT_EMPLOY_TYPES } : {}),
    ...(flow && has('effectiveDate') ? { recordStart: true } : {}),
    ...(flow && has('employmentSource') ? { hireSource: true } : {}),
    ...(flow && has('transferTypeCode') ? { transferType: true } : {}),
  };
  if ((filters.employType && !capabilities.employType) || (filters.recordStart && !capabilities.recordStart)) {
    throw new AppError('FORBIDDEN', '无权使用此报表筛选');
  }
  const scope = Object.keys(capabilities).length
    ? await resolveModuleScopeInTransaction(deps, ctx, tx, SOURCE_OBJECT, `${SOURCE_OBJECT}.list`)
    : undefined;
  return { capabilities, scope, filters };
}

interface SourceRecord {
  readonly id: SQL;
  readonly employee: SQL;
  readonly department: SQL;
}

function sourceVisible(tenantId: string, scope: ModuleScope, record: SourceRecord) {
  return sql`(${record.id} IS NOT NULL AND ${employmentVisibilitySql(scope, {
    employee: record.employee,
    department: record.department,
    creator: employmentCreator(tenantId, record.id, true),
  })})`;
}

export function hasMovementFilters(cohort: MovementCohort | undefined) {
  return !!(cohort?.filters.employType || cohort?.filters.recordStart);
}

export function movementCohortPredicate(
  tenantId: string,
  cohort: MovementCohort | undefined,
  record: SourceRecord,
  startDate: SQL,
  employType: SQL,
): SQL {
  if (!cohort?.scope || !hasMovementFilters(cohort)) return sql``;
  const { employType: selected, recordStart } = cohort.filters;
  const type = selected && selected !== 'all' ? sql`AND ${employType} = ${selected}` : sql``;
  const dates = recordStart
    ? sql`AND ${startDate} BETWEEN ${recordStart.from}::date AND ${recordStart.to}::date`
    : sql``;
  return sql`AND ${sourceVisible(tenantId, cohort.scope, record)} ${type} ${dates}`;
}

/** JSON 包裹区分「范围外」与「有权、值为空」；只有 flow 请求选择原值。 */
export function movementDimension(
  tenantId: string,
  cohort: MovementCohort | undefined,
  dimension: 'hireSource' | 'transferType',
  record: SourceRecord,
  value: SQL,
): SQL {
  if (!cohort?.scope || !cohort.capabilities[dimension]) return sql``;
  return sql`, CASE WHEN ${sourceVisible(tenantId, cohort.scope, record)}
    THEN jsonb_build_object('value', ${value}) END AS ${sql.identifier(dimension)}`;
}
