/**
 * R2-T01 §9.1 / §9.2 融入视图与计划详情的字段投影（第 2 轮 P2-3 / P2-4）。
 * 复用融入对象现有的字段权限编码，不新增授权项；响应一律走显式白名单，原始 JSON（方案快照、行）不整体放行：
 * - 业务字段：映射到字段编码，无该编码则省略；
 * - 固定结构键（值为 null）：只表达形状与次序（尝试序号、阶段 / 任务的嵌套），不含业务取值，随计划可见性一并返回；
 * - 任务配置单独核任职设置权，不能用融入对象全字段代替。发起来源（false）仍只在融入字段不受限时返回；
 * - 阶段名称、阶段键走 name 字段权，原任务引用、快照内的阶段 / 任务标识走 id 字段权，历史的起止时间走 startOn / completedAt（第 3 轮 P2-3）；
 * - 白名单以外的键（方案范围、优先级、失败通知人、条件等管理字段）一律不输出。
 * 筛选、视图、汇总同样先看字段权：用到未授权字段判断的请求在查询前拒绝，不靠事后裁剪响应来掩盖统计。
 */
import { AppError } from '../../errors.js';
import { projectEmployeeDisplay } from '../employment/employees.js';
import { POOL_FIELDS } from './integration-pool-access.js';
import { SCHEME_FIELDS } from './integration-schemes-access.js';
import type { ViewName } from './integration-views.js';

/** 字段编码集合；undefined 表示该角色未做字段限制。 */
export type Viewable = ReadonlySet<string> | undefined;
type Spec = Readonly<Record<string, string | null | false>>;
type Json = Record<string, unknown>;

const allowed = (viewable: Viewable, code: string | null | false) =>
  code === null || viewable === undefined || (code !== false && viewable.has(code));

const [scheme] = SCHEME_FIELDS;
const [pool] = POOL_FIELDS;

function pick(row: Json, spec: Spec, viewable: Viewable, settings?: ReadonlySet<string>): Json {
  const out: Json = {};
  for (const [key, code] of Object.entries(spec)) {
    const visible = code === scheme || code === pool ? settings?.has(code) : allowed(viewable, code);
    if (key in row && visible) out[key] = row[key];
  }
  return out;
}

const PLAN_ROW: Spec = {
  id: 'id',
  revision: 'revision',
  cycleId: 'cycleId',
  schemeId: 'schemeId',
  name: 'name',
  status: 'status',
  startOn: 'startOn',
  completedAt: 'completedAt',
};
const TASK_FIELDS: Spec = {
  id: 'id',
  revision: 'revision',
  name: 'name',
  description: 'description',
  status: 'status',
  startOn: 'startOn',
  dueOn: 'dueOn',
  completedAt: 'completedAt',
};
const TASK_ROW: Spec = { ...TASK_FIELDS, planId: 'id', cycleId: 'cycleId', schemeId: 'schemeId' };
const NOT_STARTED_ROW: Spec = { cycleId: 'cycleId', startOn: 'startOn' };
const VIEW_ROWS: Record<ViewName, Spec> = {
  initiated: PLAN_ROW,
  'due-soon': TASK_ROW,
  overdue: TASK_ROW,
  tasks: TASK_ROW,
  'not-started': NOT_STARTED_ROW,
};

/** 阶段名称与阶段键共用的字段权：详情投影与阶段筛选必须同口径。 */
const STAGE_FIELD = 'name';
const PLAN_HEAD: Spec = { ...PLAN_ROW, attempt: null, origin: false };
const PLAN_TASK: Spec = {
  ...TASK_FIELDS,
  stageKey: STAGE_FIELD,
  stageName: STAGE_FIELD,
  category: pool,
  reminderDays: scheme,
  carriedFromTaskId: 'id',
};
const PLAN_HISTORY: Spec = {
  id: 'id',
  status: 'status',
  attempt: null,
  origin: false,
  startedAt: 'startOn',
  endedAt: 'completedAt',
};
const SNAPSHOT: Spec = { name: 'name', description: 'description', reminder: scheme };
const SNAPSHOT_STAGE: Spec = { id: 'id', name: 'name', start: 'startOn', due: 'dueOn' };
const SNAPSHOT_TASK: Spec = {
  id: 'id',
  poolTaskId: scheme,
  employeeVisible: scheme,
  reminder: scheme,
  start: 'startOn',
  due: 'dueOn',
  assignee: 'assignees',
};

const list = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : []);

/** 冻结的方案快照只输出任务相关字段：阶段与任务按结构键保留，管理字段不在白名单内。 */
function projectSnapshot(snapshot: Json, viewable: Viewable, settings: ReadonlySet<string>): Json {
  const stages = list(snapshot.stages).map((stage) => ({
    ...pick(stage, SNAPSHOT_STAGE, viewable),
    tasks: list(stage.tasks).map((task) => pick(task, SNAPSHOT_TASK, viewable, settings)),
  }));
  return { ...pick(snapshot, SNAPSHOT, viewable, settings), stages };
}

export interface ViewRow extends Json {
  readonly employeeName: string;
  readonly employeeCode: string | null;
}

export function projectViewRow(view: ViewName, row: ViewRow, viewable: Viewable, employeeFields: Viewable): Json {
  return {
    ...pick(row, VIEW_ROWS[view], viewable),
    ...projectEmployeeDisplay({ name: row.employeeName, code: row.employeeCode }, employeeFields),
  };
}

export interface PlanDetail extends Json {
  readonly snapshot: Json;
  readonly tasks: Json[];
  readonly history: Json[];
}

export function projectPlanDetail(detail: PlanDetail, viewable: Viewable, settings: ReadonlySet<string>): Json {
  const { snapshot, tasks, history, ...head } = detail;
  return {
    ...pick(head, PLAN_HEAD, viewable),
    snapshot: projectSnapshot(snapshot, viewable, settings),
    tasks: tasks.map((task) => pick(task, PLAN_TASK, viewable, settings)),
    history: history.map((item) => pick(item, PLAN_HISTORY, viewable)),
  };
}

/** 视图本身的成员资格依赖的字段：到期类视图按截止日与状态圈定任务，缺任一字段权不得以条数形式披露。 */
const VIEW_NEEDS: Partial<Record<ViewName, readonly string[]>> = {
  'due-soon': ['dueOn', 'status'],
  overdue: ['dueOn', 'status'],
};
export const viewAvailable = (view: ViewName, viewable: Viewable) =>
  (VIEW_NEEDS[view] ?? []).every((code) => allowed(viewable, code));

export interface ViewFilters {
  readonly stageKey?: string | undefined;
  readonly status?: string | undefined;
  readonly dueFrom?: string | undefined;
  readonly dueTo?: string | undefined;
}

const forbidden = (what: string) =>
  new AppError('FIELD_FORBIDDEN', `没有「${what}」字段的查看权限，不能据此筛选或统计`);

/** 查询前核对：视图成员资格与每个筛选条件所依赖的字段都须可查看，否则 403（不回 0 条也不回真实条数）。 */
export function assertViewFields(view: ViewName, filters: ViewFilters, viewable: Viewable) {
  if (!viewAvailable(view, viewable)) throw forbidden('截止日 / 状态');
  if ((filters.dueFrom || filters.dueTo) && !allowed(viewable, 'dueOn')) throw forbidden('截止日');
  if (filters.status && !allowed(viewable, 'status')) throw forbidden('状态');
  // 详情里 stageKey 走 name 字段权，筛选同口径，否则命中 / 未命中的条数会泄露阶段归属（第 4 轮 P2）。
  if (filters.stageKey && !allowed(viewable, STAGE_FIELD)) throw forbidden('阶段');
}

/** 排序键同样不得泄露未授权字段的相对顺序：无对应字段权时改按结构序。 */
export const canOrderBy = (viewable: Viewable, code: string) => allowed(viewable, code);
