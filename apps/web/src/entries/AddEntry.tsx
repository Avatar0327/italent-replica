import { Button, Input, Select } from 'antd';
import { useContext, useSyncExternalStore, type ReactNode } from 'react';
import { FormOverlay, type FormField } from '../foundation/FormOverlay.js';
import { ApiError, type Command } from '../foundation/client.js';
import { ui } from '../foundation/messages.js';
import { usePermissions } from '../foundation/Permissions.js';
import { useApiClient } from '../foundation/Session.js';
import { queryCommandResult } from '../foundation/forms/command-result.js';
import { messages as kernel } from '../foundation/forms/messages.js';
import { slotKey } from '../foundation/forms/slot.js';
import { useCommandForm } from '../foundation/forms/useCommandForm.js';
import type { Values } from '../foundation/forms/values.js';
import { TenantDatePicker } from '../foundation/selectors.js';
import { EMPLOYEE_OBJECT } from '../employment-records/model.js';
import { EmployeeSelect } from '../idp/selects.js';
import { FormOrgChoice } from '../org-adjustment/OrgChoice.js';
import { required } from './CompleteFields.js';
import { EntryStore, refreshAfter, useEntryAccess } from './commands.js';
import { base, collection, object, pendingBody } from './model.js';
import { m } from './messages.js';

// pendingBody 写入的任职字段：缺任一编辑权不给入口（后端 requireEmploymentWrite 按同一请求体校验）。
const written = ['kind', 'mode', 'effectiveDate', 'departmentId', 'employType'];
function field(name: string, label: string, control: ReactNode, rules: FormField['rules'] = required): FormField {
  return { name, label, control, rules, access: { visible: true, editable: true } };
}
const relations = Object.entries(m.relation).map(([value, label]) => ({ value, label }));
const fields = [
  field('employeeId', m.person, <EmployeeSelect />),
  field('effectiveDate', m.plannedDate, <TenantDatePicker />),
  field('departmentId', m.department, <FormOrgChoice label={m.department} />),
  field('employType', m.employType, <Select options={relations} />),
  field('loginEmail', m.loginEmail, <Input />, [{ type: 'email' }]),
];
// 用户自己填写的字段：403 后保留；人员、部门是服务端引用，失权后不再展示（F-649 权限负例：403 清屏）。
const typed = ['effectiveDate', 'employType', 'loginEmail'];
const isDenied = (error: unknown) => error instanceof ApiError && error.status === 403;
// 提交前读人员版本失败：命令尚未生成，不能显示“结果尚未确认”（403 仍按拒权清屏处理）。
const notSent = (error: unknown) =>
  Promise.reject(isDenied(error) ? error : new ApiError(0, 'NOT_SENT', 'unknown', m.notSent));
const unconfirmed = () => Promise.reject(new Error(kernel.unknown));
// 403 后的创建入口：checking / failed 时暂停，两个对象的最新授权都取回才回到 open（F-649 403 清屏）。
export type Gate = 'open' | 'checking' | 'failed';
type Props = { refresh(): Promise<void>; denied(): Promise<void>; gate: Gate; retry(): void };
const Recheck = ({ retry }: Pick<Props, 'retry'>) => (
  <Button size="small" onClick={retry}>
    {m.recheck}
  </Button>
);
// 复核临时失败：提示并给重新核验入口；否则沿用拒权后的通用提示。
function notice(gate: Gate, retry: () => void, denied: boolean) {
  if (gate !== 'failed') return denied ? ui.denied : undefined;
  return (
    <>
      {m.addRecheckFailed} <Recheck retry={retry} />
    </>
  );
}

export function AddEntry(props: Props) {
  const p = useEntryAccess();
  const create = !!p.snapshot.objects[object]?.dataOperations.create && p.can('Employment.Create');
  // 任职侧都允许才查人员对象权限（选人要看姓名），无新增权不多发授权请求（同 F-649a）。
  return create && p.field('employeeId').visible && written.every((key) => p.field(key).editable) ? (
    <AddButton {...props} />
  ) : null;
}
/**
 * 页面层的添加弹窗状态（r2）：挂在页面根部的命令存储上，切到别的页签卸载 AddEntry 也不丢，换租户 / 身份随存储重建。
 * round / values：403 后换一份只含本人填写字段的表单；checked：已回查原单的命令 ID（换键的新命令须重新回查）；
 * closing：查询确认成功、等列表刷新完才关闭的命令 ID，期间无论弹窗关开都不可提交。
 */
type Dialog = { open: boolean; round: number; values?: Values; checked?: string; closing?: string };
const dialogs = new WeakMap<object, { state: Dialog; listeners: Set<() => void> }>();
function useAddDialog() {
  const store = useContext(EntryStore)!;
  if (!dialogs.has(store)) dialogs.set(store, { state: { open: false, round: 0 }, listeners: new Set() });
  const entry = dialogs.get(store)!;
  const subscribe = (listener: () => void) => (entry.listeners.add(listener), () => entry.listeners.delete(listener));
  const snapshot = () => entry.state;
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  const set = (patch: Partial<Dialog>) => {
    entry.state = { ...entry.state, ...patch };
    entry.listeners.forEach((listener) => listener());
  };
  return { state, peek: () => entry.state, set };
}
type AddDialog = ReturnType<typeof useAddDialog>;
function AddButton(props: Props) {
  const dialog = useAddDialog();
  const people = usePermissions(EMPLOYEE_OBJECT);
  // 选人要看姓名；提交要读人员 id 与 revision 作 If-Match，拿不到版本就不给可提交入口。
  if (!['id', 'name', 'revision'].every((key) => people.field(key).visible)) return null;
  return (
    <>
      <Button type="primary" disabled={props.gate !== 'open'} onClick={() => dialog.set({ open: true })}>
        {m.add}
      </Button>
      {props.gate === 'failed' && <Recheck retry={props.retry} />}
      {dialog.state.open && <AddForm {...props} dialog={dialog} />}
    </>
  );
}
function usePersonCommand(refresh: Props['refresh']) {
  const api = useApiClient();
  // 创建的版本对象是所选人员（If-Match = 人员 revision）；重读只回填人员 ID，其余字段都是本人草稿。
  const read = async (id: string) => {
    const latest = await api.request<Values>(`${base}/employees/${id}`);
    if (latest.id !== id || !Number.isSafeInteger(latest.revision)) throw new Error(kernel.invalidReceipt);
    return { id, revision: Number(latest.revision), values: { employeeId: id } };
  };
  // 首次提交与按原命令重发共用：请求体由内核保存的命令体按同一规则生成，键、版本取自同一命令（逐字节相同）。
  const deliver = (id: string) => async (command: Command<Values>) => {
    const receipt = await api.request<Values>(`${base}/employees/${id}/businesses`, {
      method: 'POST',
      command: { ...command, body: pendingBody(command.body) },
    });
    if (!receipt.id || receipt.employeeId !== id || !Number.isSafeInteger(receipt.revision)) return unconfirmed();
    // employeeRevision 无查看权时缺键（context.ts trimEmploymentResponse）：在场严格核验递增，缺键回读人员版本确认。
    const after = Object.hasOwn(receipt, 'employeeRevision')
      ? receipt.employeeRevision
      : (await read(id).catch(unconfirmed)).revision;
    if (!Number.isSafeInteger(after) || Number(after) <= Number(command.revision)) return unconfirmed();
    await refreshAfter(refresh);
    return { id };
  };
  return { api, read, deliver };
}
// 与延期、取消一致：弹窗打开才挂表单内核，命令状态留在页面根部的存储里。
// 落定处理只认页面层状态与内核存储，发起时的弹窗已关闭 / 页签已切走也照样作用到当前弹窗（r2 P2-2、P2-3）。
function useSettle(form: ReturnType<typeof useCommandForm>, dialog: AddDialog, denied: Props['denied']) {
  // 用户关闭：清掉可清的命令（结果未知 / 在途的锁定命令清不掉，重开仍锁定）；拒权的表单不带到下次打开。
  const close = () => void (form.clear(), dialog.set({ open: false, round: 0, values: undefined }));
  // 403：清掉命令、只保留本人填写的字段并复核权限（F-649 权限负例：403 清屏）；首次提交与重发同一处理。
  // 弹窗开着就换一份只含本人填写字段的表单（重新挂载，清掉回填的人员、部门）；已关闭则下次打开是空表单。
  const deny = (values: Values) => {
    form.clear();
    const kept = Object.fromEntries(typed.map((k) => [k, values[k]]));
    if (dialog.peek().open) dialog.set({ round: dialog.peek().round + 1, values: kept });
    void denied();
  };
  // 只落到仍是当前命令的那一份上：旧回执不能关闭 / 清掉别的命令的表单。
  const current = (commandId: string) => form.peek()?.command?.id === commandId;
  // 查询确认成功的那条刷新完一律关闭（期间重开的弹窗也关）；重发成功只在仍是当前命令时关闭。
  const finish = (commandId: string) => {
    const own = dialog.peek().closing === commandId;
    if (own) dialog.set({ closing: undefined });
    if (own || current(commandId)) close();
  };
  return { close, deny, current, finish };
}
function AddForm({ refresh, denied, gate, retry, dialog }: Props & { dialog: AddDialog }) {
  const { api, read, deliver } = usePersonCommand(refresh);
  const form = useCommandForm(slotKey(collection));
  const { close, deny, current, finish } = useSettle(form, dialog, denied);
  // 用户显式按原命令重发（内核只重发结果未知、本页发出过的命令，不换键、不重算请求体）；成功即关闭，再未知仍锁定。
  const replay = async () => {
    const state = form.peek();
    if (!state?.businessId || !state.command) return;
    const commandId = state.command.id;
    const result = await form.replay(deliver(state.businessId));
    if (!current(commandId)) return;
    if (result?.status === 'done') return finish(commandId);
    if (isDenied(result?.error)) deny(result!.values);
  };
  // 查询确认成功后到列表刷新完成前保持不可提交（页面层 closing，弹窗关开都锁），刷新完再关闭（afterWrite 暂停语义不变）。
  const queryResult = async () => {
    const commandId = form.peek()?.command?.id;
    const result = await form.recoverResult((cmd) => queryCommandResult(api, cmd.id, async () => undefined));
    if (result?.status !== 'done' || !commandId) return;
    dialog.set({ closing: commandId });
    const done = () => finish(commandId);
    await refresh().then(done, done);
  };
  // 回查成功才记下这条命令可重发；换键生成的新命令沿用旧回查的读回值，但命令 ID 不同，须重新回查（r2 P2-1）。
  const reload = async () => {
    await form.reread((id) => read(String(id)));
    const state = form.peek();
    if (state?.status === 'unknown' && state.latest && !state.readError && state.command)
      dialog.set({ checked: state.command.id });
  };
  const submit = async (values: Values) => {
    const id = String(values.employeeId);
    const prior = form.peek();
    // 冲突核对后同一人员沿用已确认的版本；改选人员时清掉上一人的版本基线（结果未知的锁定命令清不掉，内核仍锁定）。
    if (prior?.businessId !== id) form.clear();
    // 本次读取失败时清掉上一条已确认失败的状态，让“尚未发送命令”不被旧拒绝遮住（未知锁定时 clear 不生效）。
    const fresh = () => read(id).catch((error: unknown) => (form.clear(), notSent(error)));
    const revision = prior?.latest?.id === id ? prior.revision : (await fresh()).revision;
    const result = await form.submit({
      values,
      revision,
      businessId: id,
      baseline: {},
      editableFields: fields.map((f) => f.name),
      send: deliver(id),
    });
    if (result.status !== 'done') throw result.error ?? new Error(kernel.unknown);
  };
  // 回查原单后才给重发（claude_fe_rules g）；刷新前 / 别页载入的命令没有请求体，只能查询结果。
  const { state } = form;
  const { round, values: kept, checked, closing } = dialog.state;
  const replayable = state?.status === 'unknown' && checked === state.command?.id && !state.restored && !state.reading;
  return (
    <FormOverlay
      key={round}
      open
      initialValues={kept}
      notice={notice(gate, retry, round > 0 && !form.state)}
      mode="modal"
      className="entry-form"
      title={m.add}
      recordKey={collection}
      onClose={close}
      footerExtra={
        replayable && (
          <Button disabled={gate !== 'open'} onClick={() => void replay()}>
            {m.replay}
          </Button>
        )
      }
      groups={[{ title: m.entryInfo, fields }]}
      submission={{
        ...form,
        locked: form.locked || !!closing || gate !== 'open',
        reload,
        queryResult,
      }}
      onSubmit={(values) =>
        submit(values).catch((error: unknown) => {
          if (isDenied(error)) deny(values);
          throw error;
        })
      }
    />
  );
}
