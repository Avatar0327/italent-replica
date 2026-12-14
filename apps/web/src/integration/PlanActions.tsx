// F-651D：融入计划的终止、重新发起、同步任务文本与任务催办（R2-T01 §7.2），按钮只按服务端 availableActions 显示。
import { Button, Popconfirm, Space, message } from 'antd';
import { rejectionMessage } from '../foundation/client.js';
import { useApiClient } from '../foundation/Session.js';
import { CommandStatus } from '../foundation/forms/CommandStatus.js';
import { forAction } from '../foundation/forms/action.js';
import { queryCommandResult } from '../foundation/forms/command-result.js';
import { messages as kernel } from '../foundation/forms/messages.js';
import { slotKey } from '../foundation/forms/slot.js';
import { createFormStore, type Latest, type Outcome, type Values } from '../foundation/forms/store.js';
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
  const settle = (result: Outcome | undefined, next?: string) => {
    if (!result || !['done', 'rejected'].includes(result.status)) return;
    command.clear();
    if (result.status === 'done') void message.success(m.actionDone[action]);
    // 被拒（含 403 / 404、计划已结束等业务冲突）按通用文案提示，再重读：撤权时详情由重读的 403 / 404 清屏。
    else if (!result.race) void message.error(result.refused ?? rejectionMessage(result.error));
    props.onChanged(result.status === 'done' && action === 'restart' ? next : undefined);
  };
  const submit = async (values: Values) => {
    let next: string | undefined;
    const result = await form.submit({
      values,
      baseline: {},
      editableFields: Object.keys(values),
      revision: target.revision,
      businessId: target.id,
      send: async (sent) => {
        const raw = await api.request<{ id?: unknown; revision?: unknown }>(path(action, target.id), {
          method: 'POST',
          command: sent,
        });
        if (!accepted(action, target.id, sent.revision ?? target.revision, raw?.id, raw?.revision))
          throw new Error(kernel.invalidReceipt);
        next = String(raw.id);
        return { id: target.id };
      },
    });
    settle(result, next);
  };
  // 版本冲突：重读本计划（催办取同一任务）给内核核对，界面同时换成最新详情。
  const reload = () =>
    form.reread(async (): Promise<Latest> => {
      const plan = await props.reread();
      const row = action === 'remind' ? plan.tasks?.find((task) => task.id === target.id) : plan;
      return { id: row?.id ?? '', revision: row?.revision ?? -1, values: {} };
    });
  // 结果未知：只按原命令 ID 查 F-120 结果，摘要按回执同一口径核对；查不到保持只读锁定。
  const queryResult = async () => {
    let next: string | undefined;
    const result = await form.recoverResult((sent) =>
      queryCommandResult(api, sent.id, async (summary) => {
        if (!accepted(action, target.id, sent.revision ?? target.revision, summary.businessId, summary.revision))
          throw new Error(kernel.invalidReceipt);
        next = summary.businessId!;
        return target.id;
      }),
    );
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
      {/* 被拒已在 settle 提示并清槽；别的动作锁着槽时只禁用按钮，不在每个按钮下重复提示。 */}
      {form.state && form.state.status !== 'rejected' && <CommandStatus submission={form} />}
    </Space>
  );
}

export function PlanActions({ plan, ...props }: Props) {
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

export const remindable = (task: ActionTask) => can(task, 'remind') && !!task.id && task.revision !== undefined;

export function RemindButton({ task, ...props }: Omit<Props, 'plan'> & { task: ActionTask }) {
  if (!remindable(task)) return null;
  return <ActionButton action="remind" target={{ id: task.id!, revision: task.revision! }} {...props} />;
}
