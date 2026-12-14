import { Descriptions, Empty, Table, type TableColumnsType } from 'antd';
import { ApiError } from '../foundation/client.js';
import { tenantDate } from '../foundation/dates.js';
import { PageState } from '../foundation/PageState.js';
import { useSession } from '../foundation/Session.js';
import { DetailPage } from '../foundation/templates.js';
import { useRead } from '../part-time/useRead.js';
import type { ReactNode } from 'react';
import type { InitiatedPlan } from './IntegrationPage.js';
import { m } from './messages.js';
import { PlanActions, RemindButton, remindable, type ActionPlan } from './PlanActions.js';

interface PlanTask {
  id?: string;
  revision?: number;
  availableActions?: string[];
  name?: string;
  stageName?: string;
  status?: keyof typeof m.taskStates;
  startOn?: string;
  dueOn?: string;
  completedAt?: string | null;
}
type Plan = InitiatedPlan & { tasks?: PlanTask[] };

/** 只保留本次响应里出现过的字段列：被裁剪的字段不显示、不补空列（与列表同口径）。 */
function present<T extends object>(columns: TableColumnsType<T>, rows: T[]) {
  return columns.filter((column) => {
    const field = 'dataIndex' in column && column.dataIndex;
    return typeof field !== 'string' || rows.some((row) => Object.hasOwn(row, field));
  });
}

function taskColumns(timezone: string): TableColumnsType<PlanTask> {
  return [
    { title: m.taskName, dataIndex: 'name' },
    { title: m.stage, dataIndex: 'stageName' },
    { title: m.taskStartOn, dataIndex: 'startOn' },
    { title: m.dueOn, dataIndex: 'dueOn' },
    { title: m.taskStatus, dataIndex: 'status', render: (_, row) => row.status && m.taskStates[row.status] },
    {
      title: m.completedAt,
      dataIndex: 'completedAt',
      render: (_, row) => row.completedAt && tenantDate(new Date(row.completedAt), timezone),
    },
  ];
}

type BodyProps = { id: string; columns: TableColumnsType<InitiatedPlan>; onChanged?(next?: string): void };
function PlanBody({ id, columns, onChanged }: BodyProps) {
  const { timezone } = useSession();
  const { data, error, refresh, reload } = useRead<Plan>(
    `/api/tenant/onboarding/integration/plans/${encodeURIComponent(id)}`,
  );
  // 拒权与范围外（404）都不回显服务端明细，也不保留上一份详情（DEC-1278：先清掉计划头与任务表再显示通用状态）。
  if (error instanceof ApiError && (error.status === 403 || error.status === 404))
    return <PageState kind={error.status === 403 ? 'forbidden' : 'not-found'} />;
  if (error) return <PageState kind="error" error={error} retry={refresh} />;
  if (!data) return <PageState kind="loading" />;
  const head = present(columns, [data]);
  const tasks = data.tasks ?? [];
  const visible = present(taskColumns(timezone), tasks);
  // F-651D：写入落定后重读详情（403 / 404 由重读清屏）；重新发起成功由页面换看新计划。
  const changed = (next?: string) => {
    if (!next) refresh();
    onChanged?.(next);
  };
  const acts = typeof data.id === 'string' && typeof data.revision === 'number';
  const props = { reread: () => reload() as Promise<ActionPlan>, onChanged: changed };
  // 操作列只在有任务带 remind 时出现，且任务业务字段至少有一列可见。
  if (visible.length && tasks.some(remindable))
    visible.push({
      title: m.taskActions,
      key: 'actions',
      render: (_, task) => <RemindButton task={task} {...props} />,
    });
  return (
    <>
      {acts && <PlanActions plan={data as ActionPlan} {...props} />}
      <Descriptions
        size="small"
        column={2}
        items={head.map((column, index) => {
          const field = 'dataIndex' in column ? String(column.dataIndex) : '';
          const value = data[field as keyof Plan];
          const cell = column.render ? column.render(value, data, index) : value;
          return { key: field, label: column.title as string, children: cell as ReactNode };
        })}
      />
      <h2>{m.tasks}</h2>
      {/* 任务业务字段全被裁剪（或没有任务）时不挂表格，否则表格会自动补一个空列。 */}
      {visible.length ? (
        <Table<PlanTask>
          size="small"
          pagination={false}
          columns={visible}
          dataSource={tasks}
          rowKey={(row) => row.id ?? String(tasks.indexOf(row))}
        />
      ) : (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={tasks.length ? m.noFields : undefined} />
      )}
    </>
  );
}

interface DetailProps {
  id: string | null;
  /** 计划头复用列表列定义（标题、取值与日期换算同口径）。 */
  columns: TableColumnsType<InitiatedPlan>;
  onClose(): void;
  /** F-651D：动作写入落定后通知页面重读计数；重新发起成功时带新计划 ID。 */
  onChanged?(next?: string): void;
}
export function PlanDetail({ id, columns, onClose, onChanged }: DetailProps) {
  // 按计划 id 重挂载：换看另一计划时不沿用上一份结果。
  return (
    <DetailPage
      open={!!id}
      onClose={onClose}
      title={m.planDetail}
      summary={id && <PlanBody key={id} id={id} columns={columns} onChanged={onChanged} />}
    />
  );
}
