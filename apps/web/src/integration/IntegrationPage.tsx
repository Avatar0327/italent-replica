import type { TableColumnsType } from 'antd';
import { tenantDate } from '../foundation/dates.js';
import { useSession } from '../foundation/Session.js';
import { IntegrationList } from './IntegrationList.js';
import { m } from './messages.js';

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
  return <IntegrationList source="initiated" title={m.initiated} columns={initiatedColumns(timezone)} />;
}
