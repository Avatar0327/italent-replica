import { Button, type TableColumnsType } from 'antd';
import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { ApiError } from '../foundation/client.js';
import { tenantDate } from '../foundation/dates.js';
import { PageState } from '../foundation/PageState.js';
import { usePermissions } from '../foundation/Permissions.js';
import { useSession } from '../foundation/Session.js';
import { useRead } from '../part-time/useRead.js';
import { IntegrationList } from './IntegrationList.js';
import { m } from './messages.js';
import { PlanDetail } from './PlanDetail.js';
import { canBatch, useStart, type NotStarted } from './StartPlans.js';
import '../intern/intern.css';
import './integration.css';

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
/** 到期类与全部任务视图的行（projectViewRow 的 TASK_ROW 投影）；planId 只用于打开所属计划详情。 */
interface ViewTask {
  planId?: string;
  employeeName?: string;
  employeeCode?: string | null;
  name?: string;
  status?: keyof typeof m.taskStates;
  startOn?: string;
  dueOn?: string;
}
type ViewName = keyof typeof m.views;
const viewNames = Object.keys(m.views) as ViewName[];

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

// 列取原站“即将到期任务”页（员工 / 任务名称 / 开始日期 / 截止日期）中视图接口返回的部分；
// 全部任务含已完成、已终止，另加任务状态（原站该视图列未截到，未验证）。
function taskColumns(view: ViewName): TableColumnsType<ViewTask> {
  const columns: TableColumnsType<ViewTask> = [
    { title: m.employee, dataIndex: 'employeeName' },
    { title: m.employeeCode, dataIndex: 'employeeCode' },
    { title: m.taskName, dataIndex: 'name' },
    { title: m.taskStartOn, dataIndex: 'startOn' },
    { title: m.dueOn, dataIndex: 'dueOn' },
  ];
  if (view !== 'tasks') return columns;
  return [
    ...columns,
    { title: m.taskStatus, dataIndex: 'status', render: (_, row) => row.status && m.taskStates[row.status] },
  ];
}

const notStartedColumns: TableColumnsType<NotStarted> = [
  { title: m.employeeName, dataIndex: 'employeeName' },
  { title: m.employeeCode, dataIndex: 'employeeCode' },
  { title: m.startOn, dataIndex: 'startOn' },
];

/**
 * 详情入口放在本行首个有值的业务列：姓名在就是姓名，姓名被裁剪时落到工号等后续列（原站详情未截到，按最保守做法）。
 * 只换单元格渲染，列定义、列序与表头不动；取不到计划 id 的行没有可读的详情，不给入口。
 */
function linked<T extends object>(
  columns: TableColumnsType<T>,
  planOf: (row: T) => string | undefined,
  open: (id: string) => void,
) {
  const cell = (column: (typeof columns)[number], row: T, index: number) => {
    const value = 'dataIndex' in column ? row[column.dataIndex as keyof T] : undefined;
    return (column.render ? column.render(value, row, index) : value) as ReactNode;
  };
  const blank = (value: ReactNode) => value === undefined || value === null || value === '';
  return columns.map((column) => ({
    ...column,
    render: (_: unknown, row: T, index: number) => {
      const entry = columns.find((each) => !blank(cell(each, row, index)));
      const id = planOf(row);
      return id && entry === column ? (
        <Button type="link" onClick={() => open(id)}>
          {cell(column, row, index)}
        </Button>
      ) : (
        cell(column, row, index)
      );
    },
  }));
}

type ListMore<T extends object> = Partial<ComponentProps<typeof IntegrationList<T>>>;

// F-651D：落定事件可能来自已卸载的详情，按来源计划与当前抽屉判断；计数与当前列表总要重读。
function useDetailRuns(planId: string | null, setPlanId: (id: string) => void, refreshCounts: () => void) {
  // 提交阶段同步（不在渲染中写 ref），先于任何迟到回执回调。
  const viewing = useRef(planId);
  useLayoutEffect(() => {
    viewing.current = planId;
  }, [planId]);
  const [runs, setRuns] = useState({ list: 0, detail: 0 });
  const reread = (detail = 0) => {
    refreshCounts();
    setRuns((n) => ({ list: n.list + 1, detail: n.detail + detail }));
  };
  // 仍在看来源计划：重新发起换看新一轮，其它重读详情；已关闭或换看别的计划时不抢占当前抽屉。
  const changed = (source: string, next?: string) => {
    const same = viewing.current === source;
    reread(same && !next ? 1 : 0);
    if (same && next) setPlanId(next);
  };
  // 重读遇拒权：仍在看来源计划才清屏（含关闭重开后的新抽屉）；换看或关闭即作废，不干扰别的计划。
  const [gone, setGone] = useState<{ id: string; status: number }>();
  if (gone && gone.id !== planId) setGone(undefined);
  const denied = (source: string, status: number) => {
    reread();
    if (viewing.current === source) setGone({ id: source, status });
  };
  return { runs, changed, denied, gone };
}

export function IntegrationPage() {
  const { timezone } = useSession();
  const [params, setParams] = useSearchParams();
  const view = viewNames.find((name) => name === params.get('view')) ?? 'initiated';
  const [planId, setPlanId] = useState<string | null>(null);
  // 发起后重挂载列表（页码归 1，勾选清空）并重读计数，复用 B 片的视图与计数读口。
  const [generation, setGeneration] = useState(0);
  const { refresh } = usePermissions();
  // 计数缺键 = 该视图依赖未授权字段，不给入口；计数读不到时一律不出入口（fail-closed）。
  const read = useRead<{ counts: Partial<Record<ViewName, number>> }>('/api/tenant/onboarding/integration/views');
  const counts = read.data?.counts;
  const start = useStart(() => {
    read.refresh();
    setGeneration((value) => value + 1);
  });
  // 视图一变（点卡片、浏览器后退 / 前进）：旧视图上开的详情作废（卸载即中止读取，迟到结果不回显），
  // 计数按当前授权重读，撤权后不沿用旧计数（DEC-1278）。
  const [shown, setShown] = useState(view);
  if (shown !== view) {
    setShown(view);
    setPlanId(null);
    start.reset();
    read.refresh();
  }
  const { runs, changed, denied, gone } = useDetailRuns(planId, setPlanId, read.refresh);
  const columns = initiatedColumns(timezone);
  const switchView = (next: ViewName) => setParams({ view: next });
  // 计数与列表同走对象查看权：计数 403（含重试）整页无权限，列表与详情一起卸载。
  if (read.error instanceof ApiError && read.error.status === 403)
    return <PageState kind="forbidden" refresh={refresh} />;
  // 卡片随列表传入：列表 403 时与旧行一起清掉，读取中仍可换视图；计数其它失败在卡片位置提示并可重试。
  const cards = read.error ? (
    <PageState kind="error" error={read.error} retry={read.refresh} />
  ) : (
    counts && (
      <nav className="intern-views integration-views" aria-label={m.title}>
        {viewNames
          .filter((name) => counts[name] !== undefined)
          .map((name) => (
            <button key={name} aria-pressed={view === name} onClick={() => switchView(name)}>
              <span>{m.views[name]}</span>
              <strong>{counts[name]}</strong>
            </button>
          ))}
      </nav>
    )
  );
  // 按视图重挂载列表：页码归 1，上一视图的结果与迟到响应都不进入新视图。
  const list = <T extends object>(listed: TableColumnsType<T>, more?: ListMore<T>) => (
    <IntegrationList<T>
      key={`${view}-${generation}`}
      source={view}
      title={m.title}
      columns={listed}
      filters={cards}
      reloads={runs.list}
      {...more}
    />
  );
  const listFor = (name: ViewName) => {
    if (name === 'initiated') return list(linked(columns, (row) => row.id, setPlanId));
    // 原站“批量发起融入计划”在已发起视图工具栏；后端只给未发起行 start / startBatch，复刻放在本视图的勾选操作里。
    if (name === 'not-started')
      return list<NotStarted>(notStartedColumns, {
        rowAction: start.action,
        selectable: canBatch,
        selection: start.selection,
        onForbidden: start.deny,
      });
    return list(linked(taskColumns(name), (row) => row.planId, setPlanId));
  };
  // 详情抽屉叠在列表上，列表保持挂载：关闭后页码、条数与已读结果原样保留，不重读。
  return (
    <>
      {listFor(view)}
      <PlanDetail
        id={planId}
        columns={columns}
        onClose={() => setPlanId(null)}
        run={runs.detail}
        onChanged={changed}
        onDenied={denied}
        denied={gone?.status}
      />
      {start.dialog}
    </>
  );
}
