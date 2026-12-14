// F-651D：融入计划的终止、重新发起、同步任务文本与任务催办（R2-T01 §7.2），按钮只按服务端 availableActions 显示。
import { Alert, Button, Popconfirm, Space, message } from 'antd';
import { rejectionMessage } from '../foundation/client.js';
import { useApiClient } from '../foundation/Session.js';
import { CommandStatus } from '../foundation/forms/CommandStatus.js';
import { forAction } from '../foundation/forms/action.js';
import { queryCommandResult } from '../foundation/forms/command-result.js';
import { messages as kernel } from '../foundation/forms/messages.js';
import { slotKey } from '../foundation/forms/slot.js';
import { createFormStore, isLocked, type Latest, type Outcome, type Values } from '../foundation/forms/store.js';
import { useCommandForm, type CommandForm } from '../foundation/forms/useCommandForm.js';
import { m } from './messages.js';

export type Action = keyof typeof m.actions;
export interface Target {
  id: string;
  revision: number;
}
export interface ActionTask extends Partial<Target> {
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
}

// 模块级存储（同 esign / contracts 先例）：关闭重开详情、切换视图后，结果未知的命令仍锁定，不另起命令 ID。
const store = createFormStore();
const base = '/api/tenant/onboarding/integration';
const planActions = ['terminate', 'restart', 'syncTaskText'] as const;
/** 同步每次最多 100 条（integration-commands-routes.ts targetsInput），超出按批提交。 */
const batch = 100;
/**
 * P2-4：分批同步中途停下（冲突 / 结果未知 / 被拒）时按计划记下已同步的任务（模块级，关闭重开仍在），
 * 再点同步只提交其余任务；整轮最后一批落定即清除。
 */
const synced = new Map<string, Set<string>>();
const segments = { terminate: 'terminate', restart: 'restart', syncTaskText: 'sync-task-text' } as const;
const path = (action: Action, id: string) =>
  action === 'remind'
    ? `${base}/tasks/${encodeURIComponent(id)}/remind`
    : `${base}/plans/${encodeURIComponent(id)}/${segments[action]}`;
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
const unsynced = (plan: string, targets: Target[]) => targets.filter((each) => !synced.get(plan)?.has(each.id));
/** 续传去掉已同步的任务；记录里已全部同步过（过期）时按全部未结束任务重来。 */
const remaining = (plan: string, targets: Target[]) => {
  const rest = unsynced(plan, targets);
  return rest.length ? rest : targets;
};
function progress(plan: string, values: Values, more: boolean) {
  if (!more) return void synced.delete(plan);
  const ids = (values.targets as Target[]).map((each) => each.id);
  synced.set(plan, new Set([...(synced.get(plan) ?? []), ...ids]));
}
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
  const collection = action === 'remind' ? `${base}/tasks` : `${base}/plans`;
  // 槽按稳定原单路径：计划三个动作共用计划槽，动作记在上下文里（F-147），任一未确认时其他动作一并锁定。
  const command: CommandForm = useCommandForm(slotKey(collection, target.id), store);
  const form = forAction(command, { action });
  // more：同步整轮还没完（分批中途、或此前停过的续传批次经查询确认），记下本批；否则整轮完成、清除记录。
  const settle = (result: Outcome | undefined, next?: string, more = false) => {
    if (!result || !['done', 'rejected'].includes(result.status)) return;
    if (action === 'syncTaskText' && result.status === 'done') progress(target.id, result.values, more);
    const partial = action === 'syncTaskText' && synced.has(target.id);
    command.clear();
    if (result.status === 'done' && !partial) void message.success(m.actionDone[action]);
    // 被拒（含 403 / 404、计划已结束等业务冲突）按通用文案提示，再重读：撤权时详情由重读的 403 / 404 清屏。
    else if (!result.race) void message.error(result.refused ?? rejectionMessage(result.error));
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
    const batches = sync ? chunks(remaining(target.id, values.targets as Target[])) : [values];
    [next, revision] = [undefined, target.revision];
    let result: Outcome | undefined;
    for (const [index, each] of batches.entries()) {
      result = await send(each);
      if (result.status !== 'done' || index === batches.length - 1) break;
      progress(target.id, each, true);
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
    settle(result, next, synced.has(target.id));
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
function PlanStatus({ plan, ...props }: Props) {
  const { state } = useCommandForm(slotKey(`${base}/plans`, plan.id), store);
  const held = isLocked(state) ? planActions.find((action) => action === state!.context?.action) : undefined;
  const done = synced.get(plan.id);
  const left = unsynced(plan.id, syncTargets(plan)).length;
  const text = m.syncPartial.replace('{done}', String(done?.size)).replace('{left}', String(left));
  return (
    <>
      {held && <Pending action={held} target={plan} {...props} />}
      {done && left > 0 && can(plan, 'syncTaskText') && <Alert type="warning" showIcon message={text} />}
    </>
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

export function PlanActions(props: Props) {
  return (
    <Space direction="vertical">
      <Buttons {...props} />
      <PlanStatus {...props} />
    </Space>
  );
}

export const remindable = (task: ActionTask) => can(task, 'remind') && !!task.id && task.revision !== undefined;

export function RemindButton({ task, ...props }: Omit<Props, 'plan'> & { task: ActionTask }) {
  if (!remindable(task)) return null;
  return <ActionButton action="remind" target={{ id: task.id!, revision: task.revision! }} {...props} />;
}
