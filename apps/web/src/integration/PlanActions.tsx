// F-651D：融入计划的终止、重新发起、同步任务文本与任务催办（R2-T01 §7.2），按钮只按服务端 availableActions 显示。
import { Alert, Button, Popconfirm, Space, message } from 'antd';
import { ApiError, rejectionMessage } from '../foundation/client.js';
import { useApiClient, useSession, type Session } from '../foundation/Session.js';
import { CommandStatus } from '../foundation/forms/CommandStatus.js';
import { forAction } from '../foundation/forms/action.js';
import { queryCommandResult } from '../foundation/forms/command-result.js';
import { messages as kernel } from '../foundation/forms/messages.js';
import { sharedRecovery } from '../foundation/forms/recovery.js';
import { slotKey } from '../foundation/forms/slot.js';
import { createFormStore, isLocked } from '../foundation/forms/store.js';
import type { Latest, Outcome, Submission, Values } from '../foundation/forms/store.js';
import { useCommandForm, type CommandForm } from '../foundation/forms/useCommandForm.js';
import { m } from './messages.js';

export type Action = keyof typeof m.actions;
export interface Target {
  id: string;
  revision: number;
}
export interface ActionTask extends Partial<Target> {
  name?: unknown;
  status?: string;
  availableActions?: string[];
}
export interface ActionPlan extends Target {
  availableActions?: string[];
  tasks?: ActionTask[];
}
interface Props {
  plan: ActionPlan;
  /** 写后重读本计划（不清屏）：版本冲突的「重读最新版本」用。 */
  reread(): Promise<ActionPlan>;
  /** 写入已落定：重读详情与视图计数；重新发起成功时带新计划 ID。 */
  onChanged(next?: string): void;
  onDenied(status: number): void;
}

// 模块级存储：关闭重开详情、切换视图后，结果未知的命令仍锁定，不另起命令 ID。F-737：接共用恢复记录，整页刷新后
// 仍按原命令 ID 查询结果；DEC-955 只禁调动 / 审批，浏览器没有 Web Locks 时与组织调整一样退回无锁读写。
const store = createFormStore({ recovery: sharedRecovery('integration-plan', { requireLocks: false }) });
const base = '/api/tenant/onboarding/integration';
/** 命令槽与写路径共用的原单集合：计划、任务。 */
const [plansAt, tasksAt] = [`${base}/plans`, `${base}/tasks`];
const planActions = ['terminate', 'restart', 'syncTaskText'] as const;
/** 同步每次最多 100 条（integration-commands-routes.ts targetsInput），超出按批提交。 */
const batch = 100;
/**
 * P2-4：分批同步按计划记本轮待同步任务与已同步任务。每批落定（含查询确认）先计入，本轮全部同步完才算完成并清除；
 * 中途停下（冲突 / 结果未知 / 被拒）后再点同步只提交其余任务。F-737：同时存 localStorage（键含租户、身份与计划），
 * 整页刷新后续提也只发剩余任务；存储不可用时只在本页内存里续传。
 */
type Round = { all: string[]; done: string[] };
const roundsAt = 'italent.integration.sync-rounds';
const rounds = new Map<string, Round>();
const roundKey = (session: Session, plan: string) => JSON.stringify([session.tenantId, session.identityKey, plan]);
function stored(): Record<string, Partial<Round> | undefined> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(roundsAt) ?? '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, Partial<Round>>) : {};
  } catch {
    return {};
  }
}
function roundOf(plan: string): Round | undefined {
  const round = rounds.get(plan) ?? stored()[plan];
  return Array.isArray(round?.all) && Array.isArray(round.done) ? (round as Round) : undefined;
}
function keep(plan: string, round?: Round) {
  // 清除的计划值为 undefined，序列化时自然去掉。
  const all = JSON.stringify({ ...stored(), [plan]: round });
  if (round) rounds.set(plan, round);
  else rounds.delete(plan);
  try {
    if (all === '{}') localStorage.removeItem(roundsAt);
    else localStorage.setItem(roundsAt, all);
  } catch {
    // 存储不可用：本页内存仍记着进度。
  }
}
const segments = { terminate: 'terminate', restart: 'restart', syncTaskText: 'sync-task-text' } as const;
const path = (action: Action, id: string) =>
  action === 'remind'
    ? `${tasksAt}/${encodeURIComponent(id)}/remind`
    : `${plansAt}/${encodeURIComponent(id)}/${segments[action]}`;
const can = (row: { availableActions?: unknown }, action: Action) =>
  Array.isArray(row.availableActions) && row.availableActions.includes(action);
/** 同步只带未结束（未开始 / 未完成）且有 id、版本的任务（integration-commands.ts syncText）。 */
const syncTargets = (plan: ActionPlan) =>
  (plan.tasks ?? [])
    .filter((task) => (task.status === 'open' || task.status === 'scheduled') && task.id && task.revision !== undefined)
    .map(({ id, revision }) => ({ id: id!, revision: revision! }));
const chunks = (targets: Target[]) =>
  Array.from({ length: Math.ceil(targets.length / batch) }, (_, index) => ({
    targets: targets.slice(index * batch, (index + 1) * batch),
  }));
const ids = (targets: Target[]) => targets.map((each) => each.id);
const unsynced = (plan: string, targets: Target[]) => targets.filter((each) => !roundOf(plan)?.done.includes(each.id));
/**
 * 开始或续传一轮：去掉已同步的任务；记录里已全部同步过（过期）时按全部未结束任务重开一轮。
 * 审查 r3 P2-1：续传时本轮待同步目标按最新详情重定（期间被办理人完成的任务不再计入），已同步记录保留。
 */
function begin(plan: string, targets: Target[]) {
  const rest = unsynced(plan, targets);
  const next = rest.length ? rest : targets;
  const done = rest.length ? roundOf(plan)?.done : undefined;
  keep(plan, { all: ids(next), done: done ?? [] });
  return next;
}
/** 计入一批，返回本轮是否已全部同步（是则清除记录）。 */
function record(plan: string, batch: readonly string[]) {
  const round = roundOf(plan);
  const done = [...new Set([...(round?.done ?? []), ...batch])];
  const complete = !round || round.all.every((id) => done.includes(id));
  keep(plan, complete ? undefined : { all: round.all, done });
  return complete;
}
/** 这批同步的任务：本页发出的取请求值；刷新后载入的命令没有请求体，取提交时记在上下文里的任务 id（F-737）。 */
const batchOf = ({ values, context }: Submission) =>
  Array.isArray(values.targets) ? ids(values.targets as Target[]) : ((context?.batch as string[] | undefined) ?? []);
/**
 * 回执与 F-120 摘要同一核对（integration-commands.ts）：终止、同步推进计划版本；催办返回任务、版本不变；
 * 重新发起返回新一轮计划，ID 须与原计划不同。sent 是实际提交的 command.revision。
 */
function accepted(action: Action, target: string, sent: number, id: unknown, revision: unknown) {
  if (typeof id !== 'string' || !id || typeof revision !== 'number' || !Number.isSafeInteger(revision)) return false;
  if (action === 'restart') return id !== target;
  return id === target && (action === 'remind' ? revision >= sent : revision > sent);
}

function useAction(action: Action, target: Target, props: Omit<Props, 'plan'>) {
  const api = useApiClient();
  const round = roundKey(useSession(), target.id);
  const collection = action === 'remind' ? tasksAt : plansAt;
  // 槽按稳定原单路径：计划三个动作共用计划槽，动作记在上下文里（F-147），任一未确认时其他动作一并锁定。
  const command: CommandForm = useCommandForm(slotKey(collection, target.id), store);
  const form = forAction(command, { action });
  // 同步落定的这批（含查询确认）先计入本轮，本轮没同步完只更新进度提示，全部完成才提示一次成功。
  const settle = (result: Outcome | undefined, next?: string) => {
    if (!result || !['done', 'rejected'].includes(result.status)) return;
    const partial = action === 'syncTaskText' && result.status === 'done' && !record(round, batchOf(result));
    command.clear();
    // 被拒（含 403 / 404、计划已结束等业务冲突）按通用文案提示，再重读：撤权时详情由重读的 403 / 404 清屏。
    if (result.status === 'rejected' && !result.race)
      void message.error(result.refused ?? rejectionMessage(result.error));
    else if (result.status === 'done' && !partial) void message.success(m.actionDone[action]);
    props.onChanged(result.status === 'done' && action === 'restart' ? next : undefined);
  };
  let next: string | undefined;
  let revision = target.revision;
  const send = (values: Values) =>
    form.submit({
      values,
      baseline: {},
      editableFields: Object.keys(values),
      revision,
      businessId: target.id,
      // 本批任务 id 随恢复记录保存：刷新后查询确认这批时据此计入进度（不存请求体）。
      ...(action === 'syncTaskText' && { context: { batch: ids(values.targets as Target[]) } }),
      send: async (sent) => {
        const raw = await api.request<{ id?: unknown; revision?: unknown }>(path(action, target.id), {
          method: 'POST',
          command: sent,
        });
        if (!accepted(action, target.id, sent.revision ?? target.revision, raw?.id, raw?.revision))
          throw new Error(kernel.invalidReceipt);
        [next, revision] = [String(raw.id), raw.revision as number];
        return { id: target.id };
      },
    });
  // 同步按 ≤100 条分批：每批独立命令 ID、带上一批回执的计划版本；任一批未落定即停，内核按该批显示冲突 / 待确认。
  const submit = async (values: Values) => {
    const sync = action === 'syncTaskText';
    // 冲突核对后的空闲条目会把旧批次的上下文带进新命令：续提前先清掉，上下文只记本次提交的任务。
    if (sync && command.peek()?.status === 'idle') command.clear();
    const batches = sync ? chunks(begin(round, values.targets as Target[])) : [values];
    [next, revision] = [undefined, target.revision];
    let result: Outcome | undefined;
    for (const [index, each] of batches.entries()) {
      result = await send(each);
      if (result.status !== 'done' || index === batches.length - 1) break;
      record(round, ids(each.targets as Target[]));
    }
    settle(result, next);
  };
  // 版本冲突：重读本计划（催办取同一任务）给内核核对，界面同时换成最新详情。
  const reload = async () => {
    let gone = false;
    await form.reread(async (): Promise<Latest> => {
      const plan = await props.reread();
      const row = action === 'remind' ? plan.tasks?.find((task) => task.id === target.id) : plan;
      gone = !row || !can(row, action);
      return { id: row?.id ?? '', revision: row?.revision ?? -1, values: {} };
    });
    // P2-2：重读后原动作已不适用（如已被他人终止）：冲突命令没有执行，撤回它、放开计划槽，按最新状态操作。
    const state = command.peek();
    if (!gone || state?.status !== 'conflict' || state.readError) return;
    command.confirm();
    command.clear();
    void message.warning(m.actionGone);
  };
  // 结果未知：只按原命令 ID 查 F-120 结果，摘要按回执同一口径核对；查不到保持只读锁定。
  const queryResult = async () => {
    const result = await form.recoverResult((sent) =>
      queryCommandResult(api, sent.id, async (summary) => {
        if (!accepted(action, target.id, sent.revision ?? target.revision, summary.businessId, summary.revision))
          throw new Error(kernel.invalidReceipt);
        next = summary.businessId!;
        return target.id;
      }),
    );
    // F-738：查询被拒只清来源计划的详情，原命令仍锁定。查询 404 由内核按待确认处理。
    if (result?.status === 'unknown' && result.readError instanceof ApiError && result.readError.status === 403)
      return props.onDenied(result.readError.status);
    settle(result, next);
  };
  return { form: { ...form, reload, queryResult }, submit };
}

type ButtonProps = Omit<Props, 'plan'> & { action: Action; target: Target; values?: Values };
function ActionButton({ action, target, values, ...props }: ButtonProps) {
  const { form, submit } = useAction(action, target, props);
  const disabled = form.busy || form.locked || !!form.blocked;
  const run = () => void submit(values ?? {});
  const button = (
    <Button
      size="small"
      type={action === 'remind' ? 'link' : 'default'}
      disabled={disabled}
      onClick={action === 'terminate' ? undefined : run}
    >
      {m.actions[action]}
    </Button>
  );
  return (
    <Space direction="vertical">
      {action === 'terminate' && !disabled ? (
        <Popconfirm title={m.terminateConfirm} okText={m.ok} cancelText={m.cancel} onConfirm={run}>
          {button}
        </Popconfirm>
      ) : (
        button
      )}
      {/* 计划动作的状态统一由 PlanStatus 显示；被拒已在 settle 提示并清槽。 */}
      {action === 'remind' && form.state && form.state.status !== 'rejected' && <CommandStatus submission={form} />}
    </Space>
  );
}

/** 原单状态只查询、重读，不恢复已失权的写按钮，也不重发。 */
function Pending({ action, target, ...props }: Omit<ButtonProps, 'values'>) {
  return <CommandStatus submission={useAction(action, target, props).form} />;
}
/**
 * P2-2：计划槽里未确认的命令（处理中 / 结果未知 / 冲突）独立于当前可写按钮显示：可用动作变了（如已终止只剩重新发起）、
 * 原按钮卸载后仍按原命令的动作查询结果或重读。另显示分批同步的进度与续传方式（P2-4）。
 */
function PlanStatus({ plan, inline, ...props }: Props & { inline: boolean }) {
  const { state } = useCommandForm(slotKey(plansAt, plan.id), store);
  const key = roundKey(useSession(), plan.id);
  const held = isLocked(state) ? planActions.find((action) => action === state!.context?.action) : undefined;
  const tasks = (plan.tasks ?? []).filter((task) => task.id && !(inline && remindable(task)));
  const done = roundOf(key)?.done;
  const left = unsynced(key, syncTargets(plan)).length;
  const text = m.syncPartial.replace('{done}', String(done?.length)).replace('{left}', String(left));
  return (
    <>
      {held && <Pending action={held} target={plan} {...props} />}
      {tasks.map((task) => (
        <TaskStatus key={task.id} task={task} {...props} />
      ))}
      {!!done?.length && left > 0 && can(plan, 'syncTaskText') && <Alert type="warning" showIcon message={text} />}
    </>
  );
}

/**
 * 审查 r2b P2：任务槽里未确认的催办，在该任务行内没有催办按钮时（如任务已完成）独立给查询 / 回查入口；
 * 不恢复催办按钮、不重发。行内有按钮时仍在行内显示。
 */
function TaskStatus({ task, ...props }: Omit<Props, 'plan'> & { task: ActionTask }) {
  const { state } = useCommandForm(slotKey(tasksAt, task.id!), store);
  if (!isLocked(state)) return null;
  const name = typeof task.name === 'string' ? `「${task.name}」` : '';
  return (
    <Space direction="vertical">
      {m.actions.remind + name}
      <Pending action="remind" target={{ id: task.id!, revision: task.revision ?? 0 }} {...props} />
    </Space>
  );
}

function Buttons({ plan, ...props }: Props) {
  const shown = planActions.filter((action) => can(plan, action));
  const targets = syncTargets(plan);
  return shown.length ? (
    <Space wrap align="start">
      {shown
        .filter((action) => action !== 'syncTaskText' || targets.length)
        .map((action) => (
          <ActionButton
            key={action}
            action={action}
            target={plan}
            {...props}
            values={action === 'syncTaskText' ? { targets } : undefined}
          />
        ))}
    </Space>
  ) : null;
}

/** inline：详情里显示任务表（可催办任务的催办状态在行内）。 */
export function PlanActions({ inline = false, ...props }: Props & { inline?: boolean }) {
  return (
    <Space direction="vertical">
      <Buttons {...props} />
      <PlanStatus {...props} inline={inline} />
    </Space>
  );
}

export const remindable = (task: ActionTask) => can(task, 'remind') && !!task.id && task.revision !== undefined;

export function RemindButton({ task, ...props }: Omit<Props, 'plan'> & { task: ActionTask }) {
  if (!remindable(task)) return null;
  return <ActionButton action="remind" target={{ id: task.id!, revision: task.revision! }} {...props} />;
}
