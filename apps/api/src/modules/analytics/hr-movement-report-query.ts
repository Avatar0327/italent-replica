import type { HrMovementReportCode } from '@italent/domain';
import type { Context } from 'hono';
import { AppError } from '../../errors.js';
import { validateComponentExportQuery } from './component-export.js';
import { dateQuery } from './hr-dashboard-routes.js';
import {
  MOVEMENT_EMPLOY_TYPES,
  MOVEMENT_FEATURE_TABLE,
  MOVEMENT_GROUPS,
  type MovementFilters,
  type MovementGroup,
} from './hr-movement-cohort.js';
import type { ReportPeriod } from './hr-movement-report.js';
import { uuidQuery } from './hr-structure-routes.js';

export const isMovementWorkbook = (code: HrMovementReportCode) => code === 'monthly' || code === 'institution';

export function requireOutflowTable(table: string, groupBy: MovementGroup = 'sequence') {
  if (table !== 'reasons' && table !== MOVEMENT_FEATURE_TABLE[groupBy]) {
    throw new AppError('VALIDATION_FAILED', 'table 必须是流出报表当前维度下的表键');
  }
}

const integer = (raw: string | undefined, name: string, min: number, max: number) => {
  if (raw === undefined) return undefined;
  const value = /^\d{1,4}$/.test(raw) ? Number(raw) : NaN;
  if (!(value >= min && value <= max)) throw new AppError('VALIDATION_FAILED', `${name} 必须是 ${min}～${max} 的整数`);
  return value;
};

/** 年份默认 asOf 所在年；各机构默认该年最后可用的月份。 */
export function periodOf(c: Context, asOf: string): ReportPeriod {
  const thisYear = Number(asOf.slice(0, 4));
  const year = integer(c.req.query('year'), 'year', 1900, thisYear) ?? thisYear;
  const last = year === thisYear ? Number(asOf.slice(5, 7)) : 12;
  return { year, month: integer(c.req.query('month'), 'month', 1, last) ?? last, asOf };
}

function movementFilters(c: Context): MovementFilters {
  const selected = c.req.query('employType');
  const employType = MOVEMENT_EMPLOY_TYPES.find((type) => type === selected);
  if (selected !== undefined && !employType) {
    throw new AppError('VALIDATION_FAILED', 'employType 只能是 internal / intern / all');
  }
  const from = dateQuery(c, 'recordStartFrom');
  const to = dateQuery(c, 'recordStartTo');
  if ((from === undefined) !== (to === undefined) || (from && to && from > to)) {
    throw new AppError('VALIDATION_FAILED', '任职开始日期必须成对提供，开始日不能晚于结束日');
  }
  return { ...(employType ? { employType } : {}), ...(from && to ? { recordStart: { from, to } } : {}) };
}

export function movementReportQuery(c: Context, code: HrMovementReportCode, asOf: string, exportFile = false) {
  const keys = ['asOf', 'year', 'departmentId'];
  const features = code === 'inflow' || code === 'outflow';
  if (code === 'flow') keys.push('parentId');
  if (code === 'flow' || features) keys.push('recordStartFrom', 'recordStartTo');
  if (features) keys.push('groupBy');
  if (code === 'outflow' && exportFile) keys.push('table');
  if (code === 'institution') keys.push('month');
  if (code !== 'establishment') keys.push('employType');
  if (exportFile && isMovementWorkbook(code)) keys.push('mode');
  validateComponentExportQuery(c, keys, '流动情况报表查询包含不支持或重复的参数');
  const selected = c.req.query('groupBy');
  const groupBy = MOVEMENT_GROUPS.find((group) => group === selected);
  if (selected !== undefined && !groupBy) {
    throw new AppError('VALIDATION_FAILED', 'groupBy 只能是 sequence / level / place');
  }
  return {
    groupBy,
    // 空缺也留待字段鉴权之后处理，和无效表键采用同一优先级。
    table: code === 'outflow' && exportFile ? (c.req.query('table') ?? '') : undefined,
    period: periodOf(c, asOf),
    departmentId: uuidQuery(c, 'departmentId'),
    parentId: uuidQuery(c, 'parentId'),
    filters: movementFilters(c),
  };
}
