import { Button, type TableColumnsType } from 'antd';
import { useState, type ReactNode } from 'react';
import { tenantDate } from '../foundation/dates.js';
import { useSession } from '../foundation/Session.js';
import { IntegrationList } from './IntegrationList.js';
import { m } from './messages.js';
import { PlanDetail } from './PlanDetail.js';

export interface InitiatedPlan {
  id?: string;
  revision?: number;
  availableActions?: string[];
  employeeName?: string;
  employeeCode?: string | null;
  name?: Record<string, string>;
  status?: keyof typeof m.states;
  startOn?: string;
  completedAt?: string | null;
}

export function initiatedColumns(timezone: string): TableColumnsType<InitiatedPlan> {
  return [
    { title: m.employeeName, dataIndex: 'employeeName' },
    { title: m.employeeCode, dataIndex: 'employeeCode' },
    { title: m.name, dataIndex: 'name', render: (_, row) => row.name?.['zh-CN'] },
    { title: m.status, dataIndex: 'status', render: (_, row) => row.status && m.states[row.status] },
    { title: m.startOn, dataIndex: 'startOn' },
    {
      title: m.completedAt,
      dataIndex: 'completedAt',
      render: (_, row) => row.completedAt && tenantDate(new Date(row.completedAt), timezone),
    },
  ];
}

export function IntegrationPage() {
  const { timezone } = useSession();
  const [planId, setPlanId] = useState<string | null>(null);
  const columns = initiatedColumns(timezone);
  // 详情入口放在本行首个有值的业务列：姓名在就是姓名，姓名被裁剪时落到工号等后续列（原站详情未截到，按最保守做法）。
  // 只换单元格渲染，列定义、列序与表头不动；裁剪掉 id 的行没有可读的详情，不给入口。
  const cell = (column: (typeof columns)[number], row: InitiatedPlan, index: number) => {
    const value = 'dataIndex' in column ? row[column.dataIndex as keyof InitiatedPlan] : undefined;
    return (column.render ? column.render(value, row, index) : value) as ReactNode;
  };
  const blank = (value: ReactNode) => value === undefined || value === null || value === '';
  const listed = columns.map((column) => ({
    ...column,
    render: (_: unknown, row: InitiatedPlan, index: number) => {
      const entry = columns.find((each) => !blank(cell(each, row, index)));
      return row.id && entry === column ? (
        <Button type="link" onClick={() => setPlanId(row.id!)}>
          {cell(column, row, index)}
        </Button>
      ) : (
        cell(column, row, index)
      );
    },
  }));
  // 详情抽屉叠在列表上，列表保持挂载：关闭后页码、条数与已读结果原样保留，不重读。
  return (
    <>
      <IntegrationList source="initiated" title={m.initiated} columns={listed} />
      <PlanDetail id={planId} columns={columns} onClose={() => setPlanId(null)} />
    </>
  );
}
