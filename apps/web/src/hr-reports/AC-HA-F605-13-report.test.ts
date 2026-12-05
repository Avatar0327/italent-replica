import { expect, it } from 'vitest';
import { movementResultFilters, reportOf, reportUrl, tablesOf, validMovementFilters } from './model.js';

const asOf = '2026-10-13';
const filters = {
  asOf,
  year: '2025',
  parentId: 'parent',
  departmentId: 'department',
  departmentLabel: '合成部门',
  employType: 'intern',
  recordStartFrom: '2025-03-01',
  recordStartTo: '2025-07-01',
  groupBy: 'place',
  table: 'places',
};
const range = { recordStartFrom: filters.recordStartFrom, recordStartTo: filters.recordStartTo };
const common = { asOf, year: '2025', departmentId: 'department' };
const cohort = { ...common, employType: 'intern' };
const feature = { ...cohort, ...range, groupBy: 'place' };

it.each([
  ['flow', { ...cohort, ...range, parentId: 'parent' }],
  ['monthly', cohort],
  ['institution', { ...cohort, month: '7' }],
  ['inflow', feature],
  ['outflow', feature],
  ['establishment', common],
] as const)('AC-HA-F605-13 %s 按页签附加有效参数，CSV 只在流出下载附表键', (code, expected) => {
  const report = reportOf(code)!;
  const context = { ...filters, month: '7' };
  const params = (url: string) => Object.fromEntries(new URL(url, 'https://example.com').searchParams);
  expect(params(reportUrl(report, context, 2))).toEqual(expected);
  expect(params(reportUrl(report, context, undefined, true))).toEqual({
    ...expected,
    ...(code === 'outflow' ? { table: 'places' } : {}),
  });
});

it('AC-HA-F605-13 任职开始日期必须成对、存在且有序', () => {
  expect(validMovementFilters({ asOf, recordStartFrom: '2026-02-01' })).toBe(false);
  expect(validMovementFilters({ asOf, recordStartFrom: '2026-02-30', recordStartTo: '2026-03-01' })).toBe(false);
  expect(validMovementFilters({ asOf, recordStartFrom: '2026-03-01', recordStartTo: '2026-02-01' })).toBe(false);
  expect(validMovementFilters({ asOf, ...range })).toBe(true);
});

it('AC-HA-F605-13 已成功参数取回执，列头随回执维度和表键切换', () => {
  const result = {
    asOf,
    year: 2025,
    month: null,
    hasDataPermission: true,
    capabilities: { groupBy: ['sequence', 'level'] },
    groupBy: 'level',
    tables: [{ key: 'levels', columns: [{ key: 'total', label: '合计' }], rows: [], summary: { cells: {} } }],
  };
  expect(movementResultFilters(filters, result)).toMatchObject({ groupBy: 'level' });
  expect(movementResultFilters(filters, result).employType ?? '').toBe('');
  expect(tablesOf('outflow', result)[0]?.columns.map(({ label }) => label)).toEqual(['职级', '合计']);
  expect(tablesOf('inflow', { ...result, groupBy: 'place' })[0]?.columns[0]?.label).toBe('工作地省份');
});
