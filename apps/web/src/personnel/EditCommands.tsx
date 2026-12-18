// F-329（DEC-705）：员工档案三类编辑入口，全部经 F-123 内核 useConflictCommand 提交，只复用既有写接口。
// 恢复槽是集合路径（新增）或集合路径 + 对象 id（修改 / 删除），未确认的命令由模块级存储 PersonnelCommands 持有：
// 员工页、实习生页都能打开档案，存储不能随所在页面根部走（第 2 轮 P2-1）。
import { Alert, App, Button, Drawer, Input, InputNumber, Modal, Popconfirm, Space, Switch, message } from 'antd';
import { useState, type ReactNode } from 'react';
import { PERSONNEL_OBJECT } from '@italent/domain';
import { ApiError, rejectionMessage, type Command } from '../foundation/client.js';
import { FormOverlay, type FormField } from '../foundation/FormOverlay.js';
import { usePermissions } from '../foundation/Permissions.js';
import { canButton, fieldAccess, type ObjectPermission } from '../foundation/permission-model.js';
import { useApiClient, useSession } from '../foundation/Session.js';
import { TenantDatePicker } from '../foundation/selectors.js';
import { CommandStatus } from '../foundation/forms/CommandStatus.js';
import { useConflictCommand, validObject } from '../foundation/forms/ConflictCommands.js';
import { queryCommandResult } from '../foundation/forms/command-result.js';
import type { CommandForm } from '../foundation/forms/useCommandForm.js';
import { changedFields, type Values } from '../foundation/forms/values.js';
import { RefSelect, refPaths } from '../contracts/references.js';
import { EmploymentTypeSelect } from '../employment-types/EmploymentTypeSelect.js';
import { EMPLOYMENT_TYPE_FIELD, employmentTypeLabel } from '../employment-types/labels.js';
import { PersonnelCommands } from './commands.js';
import {
  canDeleteSubset,
  personEditable,
  personFieldKind,
  personInfoFields,
  personJobFields,
  personReceipt,
  recordBody,
  recordEditable,
  recordFields,
  recordReceipt,
  subsetEditable,
  subsetFields,
  subsetReceipt,
  subsetRequiredMark,
} from './edit-model.js';
import { fieldValue, type Row } from './model.js';
import { usePersonnelCustomFields, customControl } from './custom-fields.js';
import { customFieldsNoticeField } from '../shared/CustomFieldsNotice.js';
import { customBody, customText, flattenCustom, isCustomKey } from './custom-model.js';
import { ReadPanel } from './ReadPanel.js';
import { useRead } from './useRead.js';
import type { ProfileSubset } from './useSubsetAccess.js';
import { m, subsetLabels } from './messages.js';
import { sendWithEstablishmentConfirm, useEstablishmentConfirm } from '../transfer/establishment-confirm.js';
import { deleteRecord, RecordDeleteError } from './record-delete.js';
import { ProvinceName, ProvinceSelect } from '../shared/ProvinceField.js';
import './personnel.css';

type Api = ReturnType<typeof useApiClient>;
type Kind = ReturnType<typeof personFieldKind>;
const people = '/api/tenant/personnel/employees';
const records = '/api/tenant/employment/records';
const personPath = (id: string) => `${people}/${encodeURIComponent(id)}`;
const subsetPath = (employeeId: string, kind: ProfileSubset) => `${personPath(employeeId)}/subsets/${kind}`;
const label = (name: string) => m.editing.labels[name] ?? m.labels[name] ?? name;
const revisionOf = (command: Command<Values>) => command.revision ?? 0;
const required = [{ required: true, whitespace: true, message: m.editing.required }];
const native = 'nativeRegionCode';
const place = 'placeRegionCode';
const isProvince = (name: string) => name === native || name === place;
const personTitle = (editable: string[]) => (editable.includes(native) ? m.editing.nativeProvince : m.editing.person);
/** 引用字段沿用合同模块的候选（按服务端权限有界读取），经理选人员。 */
const references: Record<string, string> = {
  departmentId: refPaths.departmentId,
  positionId: refPaths.positionId,
  postId: refPaths.postId,
  directManagerId: refPaths.employeeId,
  dottedManagerId: refPaths.employeeId,
};

function control(name: string, kind: Kind, row: Values): ReactNode {
  if (isProvince(name)) return <ProvinceSelect label={label(name)} />;
  if (references[name]) return <RefSelect path={references[name]} ariaLabel={label(name)} />;
  if (name === EMPLOYMENT_TYPE_FIELD)
    return <EmploymentTypeSelect ariaLabel={label(name)} currentName={row.employmentTypeName} />;
  if (kind === 'date') return <TenantDatePicker />;
  if (kind === 'boolean') return <Switch aria-label={label(name)} />;
  if (kind === 'integer') return <InputNumber min={0} precision={0} />;
  if (kind === 'decimal') return <InputNumber min={0} />;
  return <Input maxLength={2000} />;
}
export function staffFieldDisplay(name: string, row: Values) {
  if (isProvince(name)) return <ProvinceName value={row[name]} />;
  if (name === EMPLOYMENT_TYPE_FIELD) return employmentTypeLabel(row);
  return fieldValue(name, row[name], 'long');
}

const field = (name: string, kind: Kind, access: FormField['access'], row: Values): FormField => ({
  name,
  label: label(name),
  control: control(name, kind, row),
  access,
  display: staffFieldDisplay(name, row),
});

function provinceDenial(
  visible: boolean,
  refresh: () => void,
  saved: () => void,
  form: CommandForm,
  close: () => void,
) {
  return (error: unknown): never => {
    if (
      visible &&
      error instanceof ApiError &&
      [403, 404].includes(error.status) &&
      form.peek()?.status !== 'unknown'
    ) {
      form.clear();
      void message.error(rejectionMessage(error));
      refresh();
      saved();
      close();
    }
    throw error;
  };
}
/** 读回最新版本：内核核对差异后按最新版本重提（DEC-067 先回查再重提）。 */
const reader = (api: Api, path: string, values: (raw: Row) => Values) => async () => {
  const raw = await api.request<Row>(path);
  return { id: raw.id, revision: Number(raw.revision), values: values(raw) };
};
/** 行内命令（删除）：明确拒绝与冲突提示原因并刷新，结果未知时保持锁定、不刷新成功。 */
const rowFailure = (form: { peek(): { status: string } | undefined; clear(): void }, error: unknown) => {
  if (form.peek()?.status === 'unknown') return false;
  void message.error(rejectionMessage(error));
  form.clear();
  return true;
};

type PersonButtonProps = { employeeId: string; saved(): void; provinceOnly?: boolean };
/** 抬头与列表行共用 F-329 两节抽屉；档案籍贯省份单项复用相同的写入内核。 */
export function EditPersonButton({ employeeId, saved, provinceOnly }: PersonButtonProps) {
  const permission = usePermissions(PERSONNEL_OBJECT);
  const editable = personEditable(permission.snapshot.objects[PERSONNEL_OBJECT], provinceOnly);
  const [open, setOpen] = useState(false);
  if (!editable.length) return null;
  return (
    <>
      <Button type="link" onClick={() => setOpen(true)}>
        {personTitle(editable)}
      </Button>
      {open && (
        <PersonnelCommands>
          <PersonDrawer
            key={employeeId}
            employeeId={employeeId}
            editable={editable}
            close={() => setOpen(false)}
            saved={saved}
          />
        </PersonnelCommands>
      )}
    </>
  );
}

/** 列表行只有摘要字段：打开时读详情取全量与版本，读不到就不画表单。 */
function PersonDrawer(props: { employeeId: string; editable: string[]; close(): void; saved(): void }) {
  const result = useRead<Row>(personPath(props.employeeId));
  if (!result.data || !validObject(result.data))
    return (
      <Drawer open title={personTitle(props.editable)} onClose={props.close}>
        <ReadPanel {...result}>{null}</ReadPanel>
      </Drawer>
    );
  return <PersonForm {...props} row={result.data} />;
}

function PersonForm({ row, editable, close, saved }: { row: Row; editable: string[]; close(): void; saved(): void }) {
  const api = useApiClient();
  const permission = usePermissions(PERSONNEL_OBJECT);
  const provinceOnly = editable.includes(native);
  const path = personPath(row.id);
  const writer = useConflictCommand(
    people,
    // 快照取平铺后的行：控件与差异比较都用 custom:<id> 键，嵌套的 customFields 对不上会把没改的字段当成改动（P2-1）。
    { id: row.id, revision: Number(row.revision), values: flattenCustom(row) },
    reader(api, path, flattenCustom),
    { action: provinceOnly ? 'edit-native-province' : 'edit' },
  );
  const custom = usePersonnelCustomFields();
  // 提交范围：预置字段 + 定义目录里仍存在的自定义字段（已删定义的权限键不进请求体）。
  const submittable = [
    ...editable.filter((name) => !isCustomKey(name) && (name !== native || Object.hasOwn(writer.full, name))),
    ...custom.keys.filter((key) => editable.includes(key)),
  ];
  const customItem = (key: string) => ({
    name: key,
    label: custom.labels[key]!,
    control: customControl(custom.byKey[key]!, writer.full[key]),
    access: { visible: true, editable: submittable.includes(key) },
    display: customText(custom.byKey[key]!, writer.full[key]),
  });
  // 定义目录读取失败 / 重试中：员工信息分组末尾放一行提示（F-527），不进请求体。
  const customFields = [...custom.keys.map(customItem), ...customFieldsNoticeField(custom.notice)];
  // 只读展示取内核最新全量：409 重读核对后显示同事改后的值，不停在打开时（第 2 轮 P2-5）。
  const item = (name: string) => ({
    ...field(
      name,
      personFieldKind(name),
      {
        visible: permission.field(name).visible && (name !== native || Object.hasOwn(writer.full, name)),
        editable: submittable.includes(name),
      },
      writer.full,
    ),
    rules: ['name', 'email'].includes(name) ? required : undefined,
  });
  const employeeFields = provinceOnly ? [item(native)] : [...personInfoFields.map(item), ...customFields];
  return (
    <FormOverlay
      open
      mode="drawer"
      className="personnel-edit-form"
      recordKey={path}
      submission={writer.form}
      title={personTitle(editable)}
      initialValues={flattenCustom(row)}
      groups={[
        { title: m.employeeInfo, fields: employeeFields },
        ...(provinceOnly ? [] : [{ title: m.recordFields, fields: personJobFields.map(item) }]),
      ]}
      onClose={() => {
        if (writer.stale) saved();
        close();
      }}
      onSubmit={async (values) => {
        // 补丁语义：没有改动不发空请求。
        if (!changedFields(values, writer.full, submittable).length) return;
        await writer
          .run({
            values,
            editableFields: submittable,
            // 平铺的 custom:<id> 收进 customFields 再发（F-474-6c）；回执仍按提交时的版本核对。
            send: async ({ command }) =>
              personReceipt(
                await api.request(path, { method: 'PATCH', command: { ...command, body: customBody(command.body) } }),
                { id: row.id, revision: revisionOf(command) },
              ),
          })
          .catch(provinceDenial(provinceOnly, permission.refresh, saved, writer.form, close));
        saved();
      }}
    />
  );
}

/** 子集分区标题栏的「新增」：要列表级 create 按钮且有可编辑字段。 */
export function SubsetCreate(props: {
  employeeId: string;
  kind: ProfileSubset;
  permission?: ObjectPermission;
  saved(): void;
}) {
  const [open, setOpen] = useState(false);
  if (!subsetEditable(props.permission, props.kind, 'create').length) return null;
  return (
    <>
      <Button type="link" size="small" onClick={() => setOpen(true)}>
        {m.editing.create}
      </Button>
      {open && (
        <PersonnelCommands>
          <SubsetForm {...props} close={() => setOpen(false)} />
        </PersonnelCommands>
      )}
    </>
  );
}

type RowProps = {
  employeeId: string;
  kind: ProfileSubset;
  permission?: ObjectPermission;
  row: Row;
  saved(): void;
};
/** 子集逐条「编辑」「删除」；本单位经历由任职同步，不能删，同步字段只读。 */
export const SubsetRowCommands = (props: RowProps) => (
  <PersonnelCommands>
    <RowCommands {...props} />
  </PersonnelCommands>
);

function RowCommands(props: RowProps) {
  const { employeeId, kind, permission, row, saved } = props;
  const api = useApiClient();
  const [editing, setEditing] = useState(false);
  const path = subsetPath(employeeId, kind);
  const writer = useConflictCommand(
    path,
    { id: row.id, revision: Number(row.revision), values: row },
    reader(api, `${path}/${encodeURIComponent(row.id)}`, (raw) => raw),
    { action: 'delete' },
  );
  const editable = subsetEditable(permission, kind, 'update', row).length > 0 && validObject(row);
  const deletable = canDeleteSubset(permission, kind, row);
  if (!editable && !deletable) return null;
  const remove = async () => {
    try {
      await writer.run({
        values: {},
        editableFields: [],
        send: async ({ command }) => {
          const raw = await api.request(`${path}/${encodeURIComponent(row.id)}`, {
            method: 'DELETE',
            command: { ...command, body: {} },
          });
          return subsetReceipt(raw, { id: row.id, revision: revisionOf(command), deleted: true });
        },
      });
    } catch (error) {
      if (!rowFailure(writer.form, error)) return;
    }
    saved();
  };
  return (
    <Space direction="vertical" size={0} className="staff-subset-commands">
      <Space size={4}>
        {editable && (
          <Button type="link" size="small" onClick={() => setEditing(true)}>
            {m.editing.edit}
          </Button>
        )}
        {deletable && (
          <Popconfirm
            title={m.editing.removeConfirm(subsetLabels[kind])}
            okText={m.confirm}
            cancelText={m.cancel}
            disabled={writer.form.locked}
            onConfirm={() => void remove()}
          >
            <Button type="link" size="small" danger disabled={writer.form.locked}>
              {m.editing.remove}
            </Button>
          </Popconfirm>
        )}
      </Space>
      <CommandStatus submission={writer.form} labels={m.labels} />
      {editing && <SubsetForm {...props} close={() => setEditing(false)} />}
    </Space>
  );
}

function SubsetForm({
  employeeId,
  kind,
  permission,
  row,
  close,
  saved,
}: {
  employeeId: string;
  kind: ProfileSubset;
  permission?: ObjectPermission;
  row?: Row;
  close(): void;
  saved(): void;
}) {
  const api = useApiClient();
  const path = subsetPath(employeeId, kind);
  const target = row && `${path}/${encodeURIComponent(row.id)}`;
  const editable = subsetEditable(permission, kind, row ? 'update' : 'create', row);
  const writer = useConflictCommand(
    path,
    row ? { id: row.id, revision: Number(row.revision), values: row } : { revision: 0, values: {} },
    target ? reader(api, target, (raw) => raw) : undefined,
    row ? { action: 'edit' } : {},
  );
  const values: Values = row ?? {};
  const shown = subsetFields(kind).filter(
    (item) => !item.system && item.kind !== 'uuid' && m.labels[item.code] && (row || editable.includes(item.code)),
  );
  const fields = shown.map((item) => ({
    ...field(
      item.code,
      item.kind,
      { visible: fieldAccess(permission, item.code).visible, editable: editable.includes(item.code) },
      writer.full,
    ),
    requiredMark: subsetRequiredMark(kind, item.code, Boolean(row)),
  }));
  const title = `${row ? m.editing.edit : m.editing.create}${subsetLabels[kind]}`;
  return (
    <FormOverlay
      open
      mode="drawer"
      className={`personnel-subset-form${['education', 'jobhistory'].includes(kind) ? ' personnel-subset-two' : ''}`}
      recordKey={target ?? path}
      submission={writer.form}
      title={title}
      initialValues={values}
      groups={[{ title: subsetLabels[kind], fields }]}
      onClose={() => {
        if (writer.stale) saved();
        close();
      }}
      onSubmit={async (submitted) => {
        if (row && !changedFields(submitted, writer.full, editable).length) return;
        await writer.run({
          values: submitted,
          editableFields: editable,
          send: async ({ command }) => {
            const raw = await api.request(target ?? path, { method: row ? 'PATCH' : 'POST', command });
            return subsetReceipt(raw, { id: row?.id, revision: revisionOf(command) });
          },
        });
        saved();
      }}
    />
  );
}

/** 任职记录逐条「编辑任职」：要 Employment.Edit 按钮；只改预置字段，生效日期、业务类型另走任职业务。 */
export function RecordEdit({
  record,
  permission,
  saved,
}: {
  record: Row;
  permission?: ObjectPermission;
  saved(): void;
}) {
  const [open, setOpen] = useState(false);
  const editable = recordEditable(permission, record);
  if (!editable.length) return null;
  return (
    <>
      <Button type="link" size="small" onClick={() => setOpen(true)}>
        {m.editing.job}
      </Button>
      {open && (
        <PersonnelCommands>
          <RecordForm
            key={JSON.stringify([record.id, fieldAccess(permission, place)])}
            record={record}
            editable={editable}
            viewProvince={fieldAccess(permission, place).visible}
            close={() => setOpen(false)}
            saved={saved}
          />
        </PersonnelCommands>
      )}
    </>
  );
}

type RecordDeleteEffects = { saved(): void; refresh(): void };
export function RecordDelete({
  record,
  permission,
  ...effects
}: RecordDeleteEffects & {
  record: Row;
  permission?: ObjectPermission;
}) {
  const [open, setOpen] = useState(false);
  const { kind, revision, status } = record;
  if (
    permission?.dataOperations.delete !== true ||
    !canButton(permission, 'Employment.Delete', 'detail') ||
    typeof revision !== 'number' ||
    !validObject({ id: record.id, revision }) ||
    !record.id.trim() ||
    typeof kind !== 'string' ||
    !Object.hasOwn(m.kinds, kind) ||
    ['leave', 'retirement', 'part_time'].includes(kind) ||
    (status !== undefined && status !== 'effective')
  )
    return null;
  return (
    <>
      <Button type="link" size="small" danger onClick={() => setOpen(true)}>
        {m.recordDelete.title}
      </Button>
      {open && (
        <PersonnelCommands>
          <RecordDeleteModal id={record.id} revision={revision} {...effects} close={() => setOpen(false)} />
        </PersonnelCommands>
      )}
    </>
  );
}

function RecordDeleteModal({
  id,
  revision,
  saved,
  refresh,
  close,
}: RecordDeleteEffects & {
  id: string;
  revision: number;
  close(): void;
}) {
  const api = useApiClient();
  const { tenantId } = useSession();
  const { message: toast } = App.useApp();
  const writer = useConflictCommand(records, { id, revision, values: {} }, undefined, { action: 'delete' });
  const form: CommandForm = writer.form;
  const draft = form.state?.values.reason;
  const [input, setInput] = useState(typeof draft === 'string' ? draft : '');
  const reason = input.trim();
  const tooLong = [...reason].length > 200;
  const finish = () => {
    close();
    saved();
    void toast.success(m.recordDelete.success);
  };
  const submit = () => {
    if (form.locked || form.blocked || tooLong) return;
    void writer
      .run({
        values: reason ? { reason } : {},
        editableFields: ['reason'],
        send: ({ command }) => deleteRecord(tenantId, `${records}/${encodeURIComponent(id)}`, id, command),
      })
      .then(finish, () => undefined);
  };
  const queryResult = async () => {
    await form.recoverResult((sent) =>
      queryCommandResult(api, sent.id, async (result) => {
        if (result.businessId !== id || (result.revision ?? -1) <= (sent.revision ?? -1))
          throw new Error(m.editing.badReceipt);
        return id;
      }),
    );
    if (form.peek()?.status === 'done') {
      form.clear();
      finish();
    }
  };
  const refreshList = () => {
    close();
    refresh();
  };
  return (
    <Modal
      open
      title={m.recordDelete.title}
      okText={m.confirm}
      cancelText={m.cancel}
      onOk={submit}
      confirmLoading={form.busy}
      okButtonProps={{ disabled: form.locked || !!form.blocked || tooLong, danger: true }}
      onCancel={() => {
        if (!form.busy) {
          form.clear();
          close();
        }
      }}
    >
      <Space direction="vertical">
        <p>{m.recordDelete.confirm}</p>
        <label>
          {m.recordDelete.reason}
          <Input.TextArea value={input} onChange={(event) => setInput(event.target.value)} disabled={form.locked} />
        </label>
        {tooLong && <Alert type="error" message={m.recordDelete.tooLong} />}
        <RecordDeleteStatus form={{ ...form, queryResult }} refresh={refreshList} />
      </Space>
    </Modal>
  );
}

function RecordDeleteStatus({ form, refresh }: { form: CommandForm; refresh(): void }) {
  if (form.status === 'conflict')
    return (
      <Alert
        type="warning"
        message={m.recordDelete.conflict}
        action={<Button onClick={refresh}>{m.recordDelete.refresh}</Button>}
      />
    );
  const refusal = form.state?.error;
  if (form.status !== 'rejected' || !(refusal instanceof RecordDeleteError)) return <CommandStatus submission={form} />;
  return (
    <Alert
      type="error"
      message={refusal.message}
      description={refusal.lines.map((line, index) => (
        <div key={index}>{line}</div>
      ))}
    />
  );
}

function RecordForm({
  record,
  editable,
  viewProvince,
  close,
  saved,
}: {
  record: Row;
  editable: string[];
  viewProvince: boolean;
  close(): void;
  saved(): void;
}) {
  const api = useApiClient();
  const permissions = usePermissions();
  const confirmEstablishment = useEstablishmentConfirm();
  const path = `${records}/${encodeURIComponent(record.id)}`;
  const preset = (raw: Row) => ({ ...((raw.fields ?? {}) as Values) });
  const values = preset(record);
  const writer = useConflictCommand(
    records,
    { id: record.id, revision: Number(record.revision), values },
    reader(api, path, preset),
    { action: 'edit' },
  );
  const canReadProvince = viewProvince && Object.hasOwn(writer.full, place);
  const submittable = editable.filter((name) => name !== place || canReadProvince);
  const fields = recordFields
    .filter((name) => submittable.includes(name) || (name === place && canReadProvince))
    .map((name) => field(name, undefined, { visible: true, editable: submittable.includes(name) }, writer.full));
  return (
    <FormOverlay
      open
      mode="modal"
      recordKey={path}
      submission={writer.form}
      title={m.editing.job}
      initialValues={values}
      groups={[{ title: m.recordFields, fields }]}
      onClose={() => {
        if (writer.stale) saved();
        close();
      }}
      onSubmit={async (submitted) => {
        if (!changedFields(submitted, writer.full, submittable).length) return;
        // F-026 / F-110：超编确认重提使用新的内核命令，结果未知时原槽锁定实际发出的 ID。
        await sendWithEstablishmentConfirm(
          (confirmed) =>
            writer.run({
              values: submitted,
              editableFields: submittable,
              send: async ({ command }) => {
                const raw = await api.request(path, {
                  method: 'PATCH',
                  command: {
                    ...command,
                    body: { ...recordBody(command.body), ...(confirmed ? { confirmed: true } : {}) },
                  },
                });
                return recordReceipt(raw, { id: record.id, revision: revisionOf(command) });
              },
            }),
          confirmEstablishment,
        ).catch(provinceDenial(canReadProvince, permissions.refresh, saved, writer.form, close));
        saved();
      }}
    />
  );
}
