import { Button, type TableColumnsType } from 'antd';
import { useState } from 'react';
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
  // 姓名进入详情（原站详情未截到，按最保守做法）；裁剪掉 id 的行没有可读的详情，不给入口。
  const listed = columns.map((column) =>
    'dataIndex' in column && column.dataIndex === 'employeeName'
      ? {
          ...column,
          render: (_: unknown, row: InitiatedPlan) =>
            row.id ? (
              <Button type="link" onClick={() => setPlanId(row.id!)}>
                {row.employeeName}
              </Button>
            ) : (
              row.employeeName
            ),
        }
      : column,
  );
  // 详情抽屉叠在列表上，列表保持挂载：关闭后页码、条数与已读结果原样保留，不重读。
  return (
    <>
      <IntegrationList source="initiated" title={m.initiated} columns={listed} />
      <PlanDetail id={planId} columns={columns} onClose={() => setPlanId(null)} />
    </>
  );
}
