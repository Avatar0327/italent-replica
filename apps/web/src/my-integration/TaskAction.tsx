import { Alert, Button, Descriptions, Drawer, Form, Input, InputNumber, Space, Switch, message } from 'antd';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ApiError, type ApiClient, type Command } from '../foundation/client.js';
import { tenantDate } from '../foundation/dates.js';
import { ui } from '../foundation/messages.js';
import { PageState } from '../foundation/PageState.js';
import { usePermissions } from '../foundation/Permissions.js';
import { TenantDatePicker } from '../foundation/selectors.js';
import { useApiClient, useSession } from '../foundation/Session.js';
import { CommandStatus } from '../foundation/forms/CommandStatus.js';
import { queryCommandResult } from '../foundation/forms/command-result.js';
import { useConflictCommand } from '../foundation/forms/ConflictCommands.js';
import { FormLock, LockedField } from '../foundation/forms/FormLock.js';
import { messages as kernel } from '../foundation/forms/messages.js';
import { createFormStore, type Latest, type Submission } from '../foundation/forms/store.js';
import { FormCommands, useDraftRefill } from '../foundation/forms/useCommandForm.js';
import { isBlank, type Values } from '../foundation/forms/values.js';
import { useRead } from '../part-time/useRead.js';
import type { TaskActionProps } from './MyIntegrationPage.js';
import { m } from './messages.js';

type Kind = 'text' | 'number' | 'boolean' | 'date';
type Field = { code: string; label: string; kind: Kind; required: boolean };
/** GET /my/integration/tasks/:id：字段按后端裁剪返回；只有本人受托且可见表单时才带 formFields / formValues。 */
type Detail = Values & { id: string; status?: string; revision?: number; formFields?: Field[]; formValues?: Values };
type Props = TaskActionProps & {
  /** task 是当前详情（冲突重读后为最新），opened 是打开时读到的那份：命令基线与版本取后者。 */
  task: Detail;
  opened: Detail;
  /** 本次打开或冲突重读后已按服务端当前授权重核过办理权；核完前不放出提交。 */
  verified: boolean;
  /** 详情收到、尚未交表单收口的回查落定结论（详情加载中先到的也在这里等表单挂载）。 */
  arrived?: { settled?: Submission };
  received(): void;
  reread(): Promise<Latest>;
  denied(cause: unknown): void;
  close(): void;
};

const tasks = '/api/tenant/onboarding/my/integration/tasks';
const object = 'TenantBase.OnboardingIntegration';
const controls = { text: <Input />, number: <InputNumber />, boolean: <Switch />, date: <TenantDatePicker /> };
// 模块级存储：结果未知的命令在关闭详情、切换标签或重开后仍钉在原任务上（claude_fe_rules e / g）。
const store = createFormStore();
// 回查落定交给当前打开的同一任务详情：成功时关掉它；其余结论在发起回查的抽屉已关闭重开时，由新表单回填真实值并给出，
// 重开的详情还在加载时先存着，表单挂载后收口。
const landing = new Map<string, (settled?: Submission) => void>();
type Receipt = { id?: unknown; businessId?: unknown; status?: unknown; revision?: unknown };
/** 办理回执 / 命令结果：须指向本任务，且版本高于本次实际提交的 revision；办理回执另须已完成。 */
function accept(receipt: Receipt, id: string, sent: { revision?: number }) {
  const own = (receipt.id ?? receipt.businessId) === id;
  const done = receipt.status === 'completed' || receipt.status === 'succeeded';
  if (!own || !done || !(Number(receipt.revision) > (sent.revision ?? Infinity)))
    throw new Error(kernel.invalidReceipt);
  return { id };
}
/** 只提交表单值；回执不对时抛错，由内核按结果未知锁定。 */
async function complete(api: ApiClient, id: string, command: Command<{ values: Values }>) {
  const path = `${tasks}/${encodeURIComponent(id)}/complete`;
  return accept(await api.request<Receipt>(path, { method: 'POST', command }), id, command);
}
const rejectionText = (error: unknown) => (error instanceof Error ? error.message : ui.failed);
const blocked = (cause: unknown) => cause instanceof ApiError && [403, 404].includes(cause.status);

// 打开中的详情登记在这里、由页面级宿主渲染，不挂在待办表的行里：待办回读临时失败时整表卸载，正在填写的抽屉和输入仍在。
let shown: string[] = [];
const watchers = new Set<() => void>();
const show = (next: string[]) => {
  shown = next;
  watchers.forEach((notify) => notify());
};
const watch = (notify: () => void) => (watchers.add(notify), () => void watchers.delete(notify));

export function TaskAction({ id }: { id: string }) {
  return (
    <Button type="link" onClick={() => show([...shown.filter((other) => other !== id), id])}>
      {m.detail}
    </Button>
  );
}

/** 页面级宿主：随页面卸载（换租户、明确拒权清屏、权限快照重挂）一并关掉所有详情。 */
export function TaskDrawers({ refresh }: Pick<TaskActionProps, 'refresh'>) {
  const ids = useSyncExternalStore(watch, () => shown);
  useEffect(() => () => void (shown = []), []);
  return ids.map((id) => (
    <FormCommands key={id} store={store}>
      <TaskDetail id={id} refresh={refresh} close={() => show(shown.filter((other) => other !== id))} />
    </FormCommands>
  ));
}

function TaskDetail({ id, refresh, close }: TaskActionProps & { close(): void }) {
  const api = useApiClient();
  const path = `${tasks}/${encodeURIComponent(id)}`;
  const permissions = usePermissions(object);
  const { data, error, refresh: clear } = useRead<Detail>(path);
  // 提交或重读被拒（403/404）后停在通用拒绝状态：详情再读到 200 也不恢复，重新验权后才恢复（DEC-1278 清屏口径）。
  const [refusal, setRefusal] = useState<unknown>();
  // 冲突重读拿到的最新完整详情：名称、说明、状态、字段集合与办理资格都以它为准。
  const [latest, setLatest] = useState<Detail>();
  const [arrived, setArrived] = useState<{ settled?: Submission }>();
  useEffect(() => {
    // 成功已由发起回查的表单刷新待办，这里只关掉详情（加载中、读取失败也一样）；其余结论等表单挂载后收口。
    const receive = (settled?: Submission) => (settled?.status === 'done' ? close() : setArrived({ settled }));
    landing.set(id, receive);
    return () => void (landing.get(id) === receive && landing.delete(id));
  }, [id]);
  // 打开详情与冲突重读都按服务端当前授权重核对象权限（DEC-1268 recheck：空授权即明确失权），不沿用缓存的办理权。
  // 只有最新一次复核能放开提交：迟到的旧响应不得覆盖新的失败或失权。
  const [verified, setVerified] = useState(false);
  const turn = useRef(0);
  const verify = async () => {
    const mine = ++turn.current;
    setVerified(false);
    const grant = await permissions.ensure(object, new AbortController().signal, 'recheck');
    if (mine === turn.current) setVerified(!!grant);
  };
  useEffect(() => {
    if (!permissions.loading) void verify();
  }, [permissions.loading]);
  const recheck = () => {
    setRefusal(undefined);
    setLatest(undefined);
    permissions.refresh();
    clear();
  };
  const reload = () => {
    clear();
    void verify();
  };
  const reread = async () => {
    const [detail] = await Promise.all([api.request<Detail>(path), verify()]);
    setLatest(detail);
    return { id, revision: detail.revision ?? -1, values: detail.formValues ?? {} };
  };
  const failure = refusal ?? error;
  const status = failure instanceof ApiError ? failure.status : 0;
  const state = status === 403 ? 'forbidden' : status === 404 ? 'not-found' : 'error';
  const task = failure ? undefined : (latest ?? data);
  const title = typeof task?.name === 'string' ? task.name : m.detail;
  return (
    <Drawer open width={640} rootClassName="integration-task" title={title} onClose={close}>
      {failure ? (
        <PageState kind={state} error={failure} retry={refusal ? recheck : reload} />
      ) : (
        !data && <PageState kind="loading" />
      )}
      {task && data && (
        <TaskForm
          key={data.revision}
          {...{ id, refresh, close, reread, task, verified, arrived }}
          received={() => setArrived(undefined)}
          opened={data}
          denied={setRefusal}
        />
      )}
    </Drawer>
  );
}

function TaskForm({ id, task, opened, verified, arrived, received, refresh, reread, denied, close }: Props) {
  const api = useApiClient();
  const [form] = Form.useForm<Values>();
  const fields = task.formFields ?? [];
  const codes = fields.map((field) => field.code);
  const current = { id, revision: opened.revision ?? -1, values: opened.formValues ?? {} };
  const { deny, read } = denial(reread, denied);
  const [notice, setNotice] = useState<string>();
  const writer = useConflictCommand(tasks, current, read, { action: 'complete' });
  const finish = () => {
    void message.success(m.done);
    refresh();
    close();
  };
  const queryResult = async () => {
    const lookup = (sent: Command<Values>) => queryCommandResult(api, sent.id, async (r) => accept(r, id, sent).id);
    const settled = await writer.form.recoverResult(lookup);
    // 成功落定当场刷新待办，恰好一次，不等任何表单挂载。
    if (settled?.status === 'done') {
      writer.form.clear();
      void message.success(m.done);
      refresh();
    }
    (landing.get(id) ?? landed)(settled);
  };
  // 按本次落定的结果处理：内核落定时已放开恢复槽，跨版本重开后再按槽查不到原命令。
  const landed = (settled?: Submission) => {
    if (settled?.status === 'done') return close();
    if (settled?.status === 'rejected') setNotice(rejectionText(settled.error));
    // 跨版本落定后原命令已离开当前槽：表单回到本次读到的服务端真实值，不留本人未执行的草稿。
    if (settled && settled.revision !== current.revision) form.resetFields();
  };
  useArrived(arrived, received, landed);
  const submission = { ...writer.form, queryResult };
  const permission = usePermissions(object);
  // 复核中或对象权限明细未取到（快照重载中、读取出错或只有入口摘要）只挡提交、不算失权：可提交字段照常回填，免得用服务端空值盖掉同版本草稿。
  const pending = permission.loading || !!permission.error || !!permission.snapshot.objects[object]?.summary;
  const handling = !writer.invalid && (pending ? actionable(task) : eligible(task, permission));
  const writable = verified && !pending && handling;
  useDraftRefill(submission, handling ? codes : [], form);
  const locked = submission.locked || !writable;
  const submit = async () => {
    const values = await form.validateFields().catch(() => undefined);
    if (locked || !values) return;
    try {
      await writer.run({
        values,
        editableFields: codes,
        send: ({ edited, command }) => {
          const all = { ...writer.full, ...edited };
          const values = Object.fromEntries(codes.filter((c) => !isBlank(all[c])).map((c) => [c, all[c]]));
          return complete(api, id, { ...command, body: { values } });
        },
      });
    } catch (cause) {
      if (deny(cause)) writer.form.clear();
      return;
    }
    finish();
  };
  const labels = Object.fromEntries(fields.map((field) => [field.code, field.label]));
  return (
    <Space direction="vertical" style={{ width: '100%' }}>
      <TaskInfo task={task} />
      <CommandStatus submission={submission} labels={labels} />
      {/* 跨版本重开时落定的原命令已不在当前槽上，CommandStatus 不显示它：由这里给出回查结论。 */}
      {notice && !submission.state && <Alert type="error" showIcon message={notice} />}
      <FormLock locked={locked}>
        <Form form={form} layout="vertical" initialValues={current.values} disabled={locked}>
          {fields.map(formItem)}
        </Form>
      </FormLock>
      <Space>
        <Button onClick={close}>{ui.cancel}</Button>
        {/* 显隐只看当前办理资格；结果未知的锁定只决定能否点击，查询结果入口在 CommandStatus 里保留。 */}
        {writable && (
          <Button type="primary" loading={submission.busy} disabled={locked} onClick={() => void submit()}>
            {m.submit}
          </Button>
        )}
      </Space>
    </Space>
  );
}

/** 详情转来的回查落定结论只交本表单收口一次。 */
function useArrived(arrived: Props['arrived'], received: () => void, landed: (settled?: Submission) => void) {
  useEffect(() => {
    if (!arrived) return;
    received();
    landed(arrived.settled);
  }, [arrived]);
}

/** 办理资格：开放中的纯表单任务，且有对象 update、办理按钮与 formValues 字段写权（后端 integration-task-complete）。 */
function eligible(task: Detail, permission: ReturnType<typeof usePermissions>) {
  const update = !!permission.snapshot.objects[object]?.dataOperations.update;
  const handle = permission.can('BE16.IntegrationComplete') && permission.field('formValues').editable;
  return actionable(task) && update && handle;
}
const actionable = (task: Detail) => !!task.formFields && task.status === 'open';

/**
 * 提交或重读被拒（403/404）：交详情进入拒绝状态。提交被拒的草稿由调用方清掉；
 * 409 后的草稿内核按冲突锁定保留（claude_fe_rules g），拒绝状态下不显示，重新验权后才回到表单。
 */
function denial(reread: Props['reread'], denied: Props['denied']) {
  const deny = (cause: unknown) => {
    if (!blocked(cause)) return false;
    denied(cause);
    return true;
  };
  const read = async () => {
    try {
      return await reread();
    } catch (cause) {
      deny(cause);
      throw cause;
    }
  };
  return { deny, read };
}

function TaskInfo({ task }: { task: Detail }) {
  const { timezone } = useSession();
  const info = (['description', 'status', 'startOn', 'dueOn', 'completedAt'] as const).filter((key) =>
    Object.hasOwn(task, key),
  );
  const shown = (key: (typeof info)[number]) => {
    const value = task[key];
    if (key === 'status') return m.states[value as keyof typeof m.states];
    if (key === 'completedAt') return typeof value === 'string' && tenantDate(new Date(value), timezone);
    return typeof value === 'string' ? value : '';
  };
  return <Descriptions column={1} items={info.map((key) => ({ key, label: m.info[key], children: shown(key) }))} />;
}

const formItem = (field: Field) => (
  <Form.Item
    key={field.code}
    name={field.code}
    label={field.label}
    valuePropName={field.kind === 'boolean' ? 'checked' : 'value'}
    rules={field.required ? [{ required: true, message: m.required(field.label) }] : undefined}
  >
    <LockedField>{controls[field.kind]}</LockedField>
  </Form.Item>
);
