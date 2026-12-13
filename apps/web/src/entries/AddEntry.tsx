import { Button, Input, Select } from 'antd';
import { useState, type ReactNode } from 'react';
import { FormOverlay, type FormField } from '../foundation/FormOverlay.js';
import { ApiError } from '../foundation/client.js';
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
import { refreshAfter, useEntryAccess } from './commands.js';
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
// 拒权只给通用提示：服务端说明与字段明细不回填表单（F-649 权限负例：403 不泄露详情）。
const hide = (error: unknown) =>
  error instanceof ApiError && error.status === 403 ? new ApiError(403, error.code, 'forbidden', ui.denied) : error;

export function AddEntry({ refresh }: { refresh(): Promise<void> }) {
  const p = useEntryAccess();
  const create = !!p.snapshot.objects[object]?.dataOperations.create && p.can('Employment.Create');
  // 任职侧都允许才查人员对象权限（选人要看姓名），无新增权不多发授权请求（同 F-649a）。
  return create && p.field('employeeId').visible && written.every((key) => p.field(key).editable) ? (
    <AddButton refresh={refresh} />
  ) : null;
}
function AddButton({ refresh }: { refresh(): Promise<void> }) {
  const [open, setOpen] = useState(false);
  if (!usePermissions(EMPLOYEE_OBJECT).field('name').visible) return null;
  return (
    <>
      <Button type="primary" onClick={() => setOpen(true)}>
        {m.add}
      </Button>
      {open && <AddForm refresh={refresh} onClose={() => setOpen(false)} />}
    </>
  );
}
// 与延期、取消一致：弹窗打开才挂表单内核，命令状态留在页面根部的存储里。
function AddForm({ refresh, onClose }: { refresh(): Promise<void>; onClose(): void }) {
  const api = useApiClient();
  const form = useCommandForm(slotKey(collection));
  const close = () => void (form.clear(), onClose());
  // 创建的版本对象是所选人员（If-Match = 人员 revision）；重读只回填人员 ID，其余字段都是本人草稿。
  const read = async (id: string) => {
    const latest = await api.request<Values>(`${base}/employees/${id}`);
    if (latest.id !== id || !Number.isSafeInteger(latest.revision)) throw new Error(kernel.invalidReceipt);
    return { id, revision: Number(latest.revision), values: { employeeId: id } };
  };
  const queryResult = async () => {
    const result = await form.recoverResult((cmd) => queryCommandResult(api, cmd.id, async () => undefined));
    if (result?.status === 'done') await refresh().then(close, close);
  };
  const submit = async (values: Values) => {
    const id = String(values.employeeId);
    const confirmed = form.peek();
    // 冲突核对后沿用已确认的版本重提，不悄悄换成最新版本；其余情况提交时读取人员版本。
    const revision = confirmed?.latest?.id === id ? confirmed.revision : (await read(id)).revision;
    const result = await form.submit({
      values,
      revision,
      businessId: id,
      baseline: {},
      editableFields: fields.map((f) => f.name),
      async send(command) {
        const receipt = await api.request<Values>(`${base}/employees/${id}/businesses`, {
          method: 'POST',
          command: { ...command, body: pendingBody(command.body) },
        });
        const bumped = Number(receipt.employeeRevision) > Number(command.revision);
        if (!receipt.id || receipt.employeeId !== id || !Number.isSafeInteger(receipt.revision) || !bumped)
          throw new Error(kernel.unknown);
        await refreshAfter(refresh);
        return { id };
      },
    });
    if (result.status !== 'done') throw result.error ?? new Error(kernel.unknown);
  };
  return (
    <FormOverlay
      open
      mode="modal"
      className="entry-form"
      title={m.add}
      recordKey={collection}
      onClose={close}
      groups={[{ title: m.entryInfo, fields }]}
      submission={{ ...form, reload: () => form.reread((id) => read(String(id))), queryResult }}
      onSubmit={(values) => submit(values).catch((error: unknown) => Promise.reject(hide(error)))}
    />
  );
}
