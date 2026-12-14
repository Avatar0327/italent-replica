import type { IntegrationTaskStatus } from '@italent/domain';
import { Button, Tabs, type TableColumnsType } from 'antd';
import { useEffect, useRef, useState, type ComponentType } from 'react';
import { ApiError, pageQuery, type PageRequest } from '../foundation/client.js';
import { tenantDate } from '../foundation/dates.js';
import { ui } from '../foundation/messages.js';
import { PageState } from '../foundation/PageState.js';
import { usePermissions } from '../foundation/Permissions.js';
import { useSession } from '../foundation/Session.js';
import { ListPage } from '../foundation/templates.js';
import { useRead } from '../part-time/useRead.js';
import { m } from './messages.js';

type Plan = { id: string; name?: Record<string, string> };
type Task = {
  id: string;
  name?: string;
  status?: IntegrationTaskStatus;
  startOn?: string;
  dueOn?: string;
  completedAt?: string | null;
};
type Result = { items: Plan[]; todos: Task[] } | (Plan & { tasks: Task[] });
const plans = '/api/tenant/onboarding/my/integration/plans';
const tabs = [
  { key: 'items', label: m.plans },
  { key: 'todos', label: m.todos },
];

// E2 独立登记任务操作，尚未接入时不显示操作列。
export type TaskActionProps = { id: string; refresh(): void };
const { './TaskAction.tsx': TaskAction } = import.meta.glob<ComponentType<TaskActionProps>>('./TaskAction.tsx', {
  eager: true,
  import: 'TaskAction',
});

function taskColumns(timezone: string, refresh: () => void): TableColumnsType<Task> {
  const columns: TableColumnsType<Task> = [
    { title: m.name, dataIndex: 'name' },
    { title: m.status, dataIndex: 'status', render: (_, row) => row.status && m.states[row.status] },
    { title: m.start, dataIndex: 'startOn' },
    { title: m.due, dataIndex: 'dueOn' },
    {
      title: m.completed,
      dataIndex: 'completedAt',
      render: (_, row) => row.completedAt && tenantDate(new Date(row.completedAt), timezone),
    },
  ];
  if (TaskAction) columns.push({ key: 'task', render: (_, row) => <TaskAction id={row.id} refresh={refresh} /> });
  return columns;
}

export function MyIntegrationPage() {
  const { timezone } = useSession();
  const permissions = usePermissions();
  const [tab, setTab] = useState<'items' | 'todos'>('items');
  const [plan, setPlan] = useState<{ id: string; from: PageRequest }>();
  const [page, setPage] = useState({ page: 1, pageSize: 15 });
  const path = plan ? `${plans}/${encodeURIComponent(plan.id)}` : plans;
  const read = useRead<Result>(`${path}?${pageQuery(page)}`);
  const { error, refresh } = read;
  // 任务办理完成后回读待办期间保留当前这份表：整表卸载会连带关掉别的任务正在填写的抽屉；换页、换标签不保留。
  const [kept, setKept] = useState<Result>();
  useEffect(() => {
    if (!read.loading) setKept(undefined);
  }, [read.loading]);
  const data = read.data ?? (read.loading ? kept : undefined);
  const loading = read.loading && !data;
  const shown = useRef(data);
  shown.current = data;
  const done = () => {
    setKept(shown.current);
    refresh();
  };
  const change = (next: PageRequest) => {
    setKept(undefined);
    setPage(next);
    // 本人计划与办理人待办共用 URL，切换时也要重新读取当前授权下的结果。
    refresh();
  };
  const changeTab = (key: string) => {
    setTab(key === 'todos' ? 'todos' : 'items');
    change({ ...page, page: 1 });
  };
  const open = (id: string) => {
    setPlan({ id, from: page });
    change({ ...page, page: 1 });
  };
  const back = () => {
    if (plan) change(plan.from);
    setPlan(undefined);
  };
  if (error instanceof ApiError && error.status === 403)
    return <PageState kind="forbidden" refresh={permissions.refresh} />;
  if (loading) return <PageState kind="loading" />;

  const planColumns: TableColumnsType<Plan> = [
    { title: m.scheme, dataIndex: 'name', render: (_, row) => row.name?.['zh-CN'] },
    {
      key: 'view',
      render: (_, row) => (
        <Button type="link" onClick={() => open(row.id)}>
          {m.view}
        </Button>
      ),
    },
  ];
  const title = data && 'tasks' in data ? (data.name?.['zh-CN'] ?? m.tasks) : m.title;
  const props = {
    title,
    page,
    onPageChange: change,
    rowKey: 'id',
    error,
    retry: refresh,
    exportAction: null,
    actions: plan && <Button onClick={back}>{ui.back}</Button>,
    filters: !plan && <Tabs items={tabs} activeKey={tab} onChange={changeTab} />,
  };
  function list<T extends object>(items: T[], columns: TableColumnsType<T>) {
    const visible = columns.filter((column) => {
      const field = 'dataIndex' in column && column.dataIndex;
      return typeof field !== 'string' || items.some((row) => Object.hasOwn(row, field));
    });
    if (items.length && !visible.length) visible.push({ title: m.noFields });
    return <ListPage {...props} data={{ items }} columns={visible} />;
  }
  if (data && 'items' in data && tab === 'items') return list(data.items, planColumns);
  const tasks = data && 'tasks' in data ? data.tasks : data?.todos;
  return list(tasks ?? [], taskColumns(timezone, done));
}
