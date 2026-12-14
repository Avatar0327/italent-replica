import { Button, Descriptions, Drawer, Form, Input, InputNumber, Space, Switch, message } from 'antd';
import { useState } from 'react';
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
import { createFormStore, type Latest } from '../foundation/forms/store.js';
import { FormCommands, useDraftRefill } from '../foundation/forms/useCommandForm.js';
import { isBlank, type Values } from '../foundation/forms/values.js';
import { useRead } from '../part-time/useRead.js';
import type { TaskActionProps } from './MyIntegrationPage.js';
import { m } from './messages.js';

type Kind = 'text' | 'number' | 'boolean' | 'date';
type Field = { code: string; label: string; kind: Kind; required: boolean };
/** GET /my/integration/tasks/:id：字段按后端裁剪返回；只有本人受托且可见表单时才带 formFields / formValues。 */
type Detail = Values & { id: string; status?: string; revision?: number; formFields?: Field[]; formValues?: Values };
type Props = TaskActionProps & { task: Detail; reread(): Promise<Latest>; denied(cause: unknown): void; close(): void };

const tasks = '/api/tenant/onboarding/my/integration/tasks';
const object = 'TenantBase.OnboardingIntegration';
const controls = { text: <Input />, number: <InputNumber />, boolean: <Switch />, date: <TenantDatePicker /> };
// 模块级存储：结果未知的命令在关闭详情、切换标签或重开后仍钉在原任务上（claude_fe_rules e / g）。
const store = createFormStore();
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
const blocked = (cause: unknown) => cause instanceof ApiError && [403, 404].includes(cause.status);

export function TaskAction(props: TaskActionProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="link" onClick={() => setOpen(true)}>
        {m.detail}
      </Button>
      {open && (
        <FormCommands store={store}>
          <TaskDetail {...props} close={() => setOpen(false)} />
        </FormCommands>
      )}
    </>
  );
}

function TaskDetail({ id, refresh, close }: TaskActionProps & { close(): void }) {
  const api = useApiClient();
  const path = `${tasks}/${encodeURIComponent(id)}`;
  const { data, error, refresh: clear } = useRead<Detail>(path);
  // 无权或任务已不属于本人：重新读取让旧数据退场，只显示拒绝状态（DEC-1278 清屏口径）。
  const denied = (cause: unknown) => blocked(cause) && clear();
  const reread = async () => {
    try {
      const latest = await api.request<Detail>(path);
      return { id, revision: latest.revision ?? -1, values: latest.formValues ?? {} };
    } catch (cause) {
      denied(cause);
      throw cause;
    }
  };
  const status = error instanceof ApiError ? error.status : 0;
  const state = status === 403 ? 'forbidden' : status === 404 ? 'not-found' : 'error';
  const title = typeof data?.name === 'string' ? data.name : m.detail;
  return (
    <Drawer open width={640} rootClassName="integration-task" title={title} onClose={close}>
      {error ? <PageState kind={state} error={error} retry={clear} /> : !data && <PageState kind="loading" />}
      {data && <TaskForm key={data.revision} {...{ id, refresh, close, denied, reread }} task={data} />}
    </Drawer>
  );
}

function TaskForm({ id, task, refresh, reread, denied, close }: Props) {
  const api = useApiClient();
  const permission = usePermissions(object);
  const [form] = Form.useForm<Values>();
  const fields = task.formFields ?? [];
  const codes = fields.map((field) => field.code);
  const current = { id, revision: task.revision ?? -1, values: task.formValues ?? {} };
  const writer = useConflictCommand(tasks, current, reread, { action: 'complete' });
  const finish = () => {
    void message.success(m.done);
    refresh();
    close();
  };
  const queryResult = async () => {
    await writer.form.recoverResult((sent) => queryCommandResult(api, sent.id, async (r) => accept(r, id, sent).id));
    if (writer.form.peek()?.status !== 'done') return;
    writer.form.clear();
    finish();
  };
  const submission = { ...writer.form, queryResult };
  // 办理权看对象 update、按钮与 formValues 字段写权；只有开放中的纯表单任务才可提交（后端 integration-task-complete）。
  const writable =
    !!task.formFields &&
    task.status === 'open' &&
    !writer.invalid &&
    !!permission.snapshot.objects[object]?.dataOperations.update &&
    permission.can('BE16.IntegrationComplete') &&
    permission.field('formValues').editable;
  useDraftRefill(submission, writable ? codes : [], form);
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
      denied(cause);
      return;
    }
    finish();
  };
  const labels = Object.fromEntries(fields.map((field) => [field.code, field.label]));
  return (
    <Space direction="vertical" style={{ width: '100%' }}>
      <TaskInfo task={task} />
      <CommandStatus submission={submission} labels={labels} />
      <FormLock locked={locked}>
        <Form form={form} layout="vertical" initialValues={current.values} disabled={locked}>
          {fields.map(formItem)}
        </Form>
      </FormLock>
      <Space>
        <Button onClick={close}>{ui.cancel}</Button>
        {writable || submission.locked ? (
          <Button type="primary" loading={submission.busy} disabled={locked} onClick={() => void submit()}>
            {m.submit}
          </Button>
        ) : null}
      </Space>
    </Space>
  );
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
