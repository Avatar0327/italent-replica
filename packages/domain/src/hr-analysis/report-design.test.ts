import { describe, expect, it } from 'vitest';
import {
  CONTRACT_LEDGER_COLUMNS,
  EMPLOYMENT_HISTORY_COLUMNS,
  MOVEMENT_CATEGORIES,
  MOVEMENT_DETAIL_COLUMNS,
  REPORT_DESIGN_DATASETS,
  reportDesignDataset,
} from './reports.js';
import { ROSTER_COLUMNS, ROSTER_FIXED_COLUMNS } from './roster.js';

const rosterColumns = [...ROSTER_FIXED_COLUMNS, ...ROSTER_COLUMNS];

describe('F-548 §3 数据集目录', () => {
  const datasets = REPORT_DESIGN_DATASETS;

  it('五个数据集各用固定报表的完整列白名单及字段权来源', () => {
    expect(
      datasets.map(({ code, name, columns, requires }) => ({
        code,
        name,
        columns,
        requires,
      })),
    ).toEqual([
      { code: 'onDuty', name: '在职人员', columns: rosterColumns, requires: [] },
      { code: 'allEmployees', name: '全部员工', columns: rosterColumns, requires: ['record'] },
      {
        code: 'employmentHistory',
        name: '员工任职信息',
        columns: EMPLOYMENT_HISTORY_COLUMNS,
        requires: ['record'],
      },
      { code: 'contractLedger', name: '合同台账', columns: CONTRACT_LEDGER_COLUMNS, requires: ['contract'] },
      { code: 'movementDetail', name: '异动人员明细', columns: MOVEMENT_DETAIL_COLUMNS, requires: ['record'] },
    ]);
  });

  it('固定人群与固定报表一一对应，人员状态与雇佣关系作为基准口径', () => {
    const onDuty = reportDesignDataset('onDuty');
    expect(onDuty?.code === 'onDuty' && onDuty.populations).toEqual([
      { code: 'internal', reportCode: '1.01', base: { statuses: [2, 3], employTypes: ['internal'] } },
      { code: 'intern', reportCode: '1.04', base: { statuses: [2, 3], employTypes: ['intern'] } },
      { code: 'external', reportCode: '1.05', base: { statuses: [2, 3], employTypes: ['external'] } },
      {
        code: 'internalAndIntern',
        reportCode: '1.08',
        base: { statuses: [2, 3], employTypes: ['internal', 'intern'] },
      },
    ]);
    expect(datasets.flatMap((dataset) => (dataset.code === 'onDuty' ? [] : [dataset.reportCode]))).toEqual([
      '1.1.01',
      '1.1.02',
      '1.06',
      '1.07',
    ]);
  });

  it.each(['quality', 'roster', 'constructor', '__proto__'])('目录拒绝数据集编码 %s', (code) => {
    expect(reportDesignDataset(code)).toBeUndefined();
  });

  it('运行日期与可保存筛选相互独立，三个数据集隐藏 asOf', () => {
    expect(datasets.map(({ params }) => params)).toEqual([
      [{ key: 'asOf', editable: true }],
      [{ key: 'asOf', editable: false }],
      [{ key: 'asOf', editable: false }],
      [{ key: 'asOf', editable: true }],
      [
        { key: 'asOf', editable: false },
        { key: 'from', editable: true },
        { key: 'to', editable: true },
      ],
    ]);
  });

  it('可保存筛选只包含规格白名单，区间两个端点共用字段权', () => {
    const name = { key: 'name', gate: ['person', 'name'], operator: 'contains', minLength: 1, maxLength: 200 };
    const roster = [
      name,
      { key: 'email', gate: ['person', 'email'], operator: 'contains', minLength: 1, maxLength: 200 },
      { key: 'workDateFrom', gate: ['person', 'workDate'], operator: 'gte' },
      { key: 'workDateTo', gate: ['person', 'workDate'], operator: 'lte' },
    ];
    expect(datasets.map(({ filters }) => filters)).toEqual([
      [...roster, { key: 'employeeStatus', gate: ['person', 'employeeStatus'], operator: 'eq', options: [2, 3] }],
      [...roster, { key: 'employeeStatus', gate: ['person', 'employeeStatus'], operator: 'eq', options: [2, 3, 6, 8] }],
      [name],
      [name, { key: 'number', gate: ['contract', 'number'], operator: 'contains', minLength: 1, maxLength: 200 }],
      [{ key: 'category', gate: ['record', 'kind'], operator: 'eq', options: MOVEMENT_CATEGORIES }, name],
    ]);
  });
});
