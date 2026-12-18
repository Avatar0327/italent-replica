import { codeText } from '../foundation/code-text.js';
import { Alert, Button, Descriptions, Form, Modal, Radio, Select, Space, message } from 'antd';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { NameOf, RefSelect } from '../contracts/references.js';
import { rejectionMessage } from '../foundation/client.js';
import { CommandStatus } from '../foundation/forms/CommandStatus.js';
import { FormLock, LockedField } from '../foundation/forms/FormLock.js';
import { slotKey } from '../foundation/forms/slot.js';
import { useDraftRefill } from '../foundation/forms/useCommandForm.js';
import { projectFields, type Values } from '../foundation/forms/values.js';
import { usePermissions } from '../foundation/Permissions.js';
import { useApiClient } from '../foundation/Session.js';
import { TenantDatePicker } from '../foundation/selectors.js';
import { PageState } from '../foundation/PageState.js';
import { refPaths } from '../part-time/references.js';
import { EmploymentProvince, ProvinceRecoveryNotice } from '../shared/ProvinceField.js';
import { provinceText } from '../shared/province-messages.js';
import { provinceProjection, workplaceProvince } from '../shared/province-values.js';
import { useDeniedRefill, useProvinceDenial } from '../shared/useProvinceDenial.js';
import type { Latest } from '../foundation/forms/store.js';
import {
  employeePath,
  useEmployeeRead,
  useInternCommand,
  useInternDraft,
  useOpening,
  useSettledRefresh,
  type ApplicationDraft,
} from './commands.js';
import { m } from './messages.js';
import {
  acceptBusiness,
  applicationBody,
  businesses,
  controlFields,
  editableFields,
  formFields,
  interns,
  monthOptions,
  object,
  openingValues,
  probationChanges,
  probationFields,
  regularizeFieldErrors,
  regularizeBody,
  validateRegularize,
  type Row,
  type ApplicationDestination,
} from './model.js';

export interface FormProps {
  row: Row;
  application?: boolean;
  onClose(): void;
  /** 写入与本单回读已确认：关闭表单与详情。 */
  onDone(): void;
  /** 写后刷新当前视图（不导航）。 */
  refresh(): Promise<unknown>;
  /** 提交开始时领取导航票据：申请确认后切换视图并独立定位；离页或期间已导航则丢弃（F-376）。 */
  navigation(): (destination: ApplicationDestination) => void;
}
const kind = 'intern_regularization';

/** 直接转正与申请共用 R2f1 五区、试用期推算和校验（DEC-647 / DEC-431①）。 */
export function RegularizeForm(props: FormProps) {
  const read = useEmployeeRead(props.row.employeeId!, openingValues, true);
  return (
    <WithOpening read={read} title={props.application ? m.entries.apply : m.entries.regularize} onClose={props.onClose}>
      {(opening) => <RegularizeEditor {...props} opening={opening} read={read} />}
    </WithOpening>
  );
}

/** 基线读到之前只显示加载 / 错误（可重试），不拿空值或列表行冒充打开基线。 */
export function WithOpening({
  read,
  title,
  onClose,
  children,
}: {
  read(): Promise<Latest>;
  title: string;
  onClose(): void;
  children(opening: Latest): ReactNode;
}) {
  const opening = useOpening(read);
  if (opening.data) return <>{children(opening.data)}</>;
  return (
    <Modal open title={title} footer={null} onCancel={onClose}>
      <PageState kind={opening.error ? 'error' : 'loading'} error={opening.error} retry={opening.retry} />
    </Modal>
  );
}

type EditorProps = FormProps & { opening: Latest; read(): Promise<Latest> };
function useRegularizeRead(employeeId: string, draft: ApplicationDraft | undefined, read: () => Promise<Latest>) {
  const api = useApiClient();
  return async (): Promise<Latest> => {
    if (!draft) return read();
    const latest = await api.request<Values>(slotKey(businesses, draft.id));
    if (latest.id !== draft.id || latest.employeeId !== employeeId || !Number.isSafeInteger(latest.revision))
      throw new Error(m.invalidReceipt);
    return {
      id: employeeId,
      revision: Number(latest.revision),
      values: {
        // F-306：与 revision 同一快照的本单值；不借用原输入，不推算未保存的结束日。
        ...projectFields(latest, probationFields),
        ...projectFields(
          latest.fields as Values | undefined,
          formFields.filter((field) => !controlFields.includes(field) && field !== 'effectiveDate'),
        ),
        ...provinceProjection(latest.fields as Values | undefined),
        effectiveDate: latest.effectiveDate ?? null,
      },
    };
  };
}

type Recover = (cause: unknown) => Promise<boolean> | undefined;
function useRejectedRead(read: EditorProps['read'], refresh: FormProps['refresh'], recover: Recover) {
  const [latest, setLatest] = useState<Latest>();
  const [readError, setReadError] = useState(false);
  const [reading, setReading] = useState(false);
  const reread = async () => {
    setLatest(undefined);
    setReading(true);
    try {
      const latest = await read();
      await refresh();
      setLatest(latest);
      setReadError(false);
    } catch {
      setReadError(true);
    } finally {
      setReading(false);
    }
  };
  const rejected = async (cause: unknown) => {
    setLatest(undefined);
    if (!(await recover(cause))) await reread();
  };
  return { latest, readError, reading, reread, rejected };
}

/** intern-views：按写后本单的真实状态选择视图，不按浏览器日期推算。 */
function applicationDestination(latest: Values, employeeId: string, id: string): ApplicationDestination {
  if (latest.employeeId !== employeeId || latest.kind !== kind || latest.mode !== 'application')
    throw new Error(m.invalidReceipt);
  if (!['in_review', 'approved', 'effective'].includes(String(latest.status))) throw new Error(m.invalidReceipt);
  return { id, view: latest.status === 'effective' ? 'converted' : 'converting' };
}

function submittedReadback(
  receipt: Values,
  id: string,
  employeeId: string,
  confirmed: (destination: ApplicationDestination) => void,
) {
  if (receipt.status !== 'in_review') throw new Error(m.invalidReceipt);
  return {
    path: slotKey(businesses, id),
    id,
    revision: Number(receipt.revision),
    verify: (latest: Values) => confirmed(applicationDestination(latest, employeeId, id)),
  };
}

function createdDraft(receipt: Values, values: Values): ApplicationDraft {
  if (receipt.status !== 'draft') throw new Error(m.invalidReceipt);
  const { [workplaceProvince]: _province, ...other } = values;
  return {
    id: String(receipt.id),
    revision: Number(receipt.revision),
    values: { ...other, ...provinceProjection(receipt.fields as Values | undefined) },
  };
}

function useRegularize({ row, application, onDone, refresh, navigation, opening, read }: EditorProps) {
  const employeeId = row.employeeId!;
  const saved = useInternDraft(employeeId);
  const draft = application ? saved.draft : undefined;
  // 第一步建草稿已确认、待自动提交第二步：携带用户这次显式提交时领的导航票据（F-376 R1 P2-2）
  const autoSubmit = useRef<Located>(undefined);
  const permissions = usePermissions(object);
  const permission = permissions.snapshot.objects[object];
  const operations = permission?.dataOperations;
  const [form] = Form.useForm();
  const { latest, ready, recover, refill, retry } = useProvinceDenial(form, object, draft?.id ?? employeeId);
  const { revision, values: baseline } = latest ?? draft ?? opening;
  const readCurrent = useRegularizeRead(employeeId, draft, read);
  const target = { id: employeeId, revision, baseline, read: readCurrent };
  const settled = useSettledRefresh(!!application, !!draft, refresh);
  const cmd = useInternCommand(interns, target, application ? 'apply' : 'regularize', settled);
  const readback = useRejectedRead(readCurrent, refresh, (cause) =>
    permission?.viewableFields.includes(workplaceProvince)
      ? recover(cause, cmd.form, readCurrent, { invalidate: () => forgetDraftProvince(draft, saved.put) })
      : undefined,
  );
  const current = ready ? (cmd.form.state?.latest?.values ?? readback.latest?.values ?? baseline) : {};
  const provinceEditable = !draft && (!application || operations?.update) && Object.hasOwn(current, workplaceProvince);
  const editable = editableFields(provinceEditable ? [...formFields, workplaceProvince] : formFields, permission);
  useDraftRefill(cmd.form, editable, form);
  const [error, setError] = useState<unknown>();
  const mayApply = !application || (operations?.update && permissions.can('Employment.Submit'));
  const allowed = operations?.create && permissions.can('Employment.Create') && mayApply;
  useDeniedRefill(refill, !draft && allowed ? editable : []);
  const locked = cmd.disabled || !ready || readback.reading || readback.readError || !allowed;
  const firstBody = application ? applicationBody : regularizeBody;
  // 用户显式提交（含重提）领新票；自动提交第二步沿用第一步的票据，贯穿“创建 → 提交”整条链
  const submit = async (carried?: Located) => {
    if (locked) return;
    const located = carried ?? navigation();
    setError(undefined);
    try {
      const values = projectFields(draft ? form.getFieldsValue(true) : await form.validateFields(), editable);
      if (!draft) validateRegularize(values, editable);
      let created: ApplicationDraft | undefined;
      let destination: ApplicationDestination | undefined;
      // 第二步只发空请求体，但仍将只读字段交内核比较 / 回填，供冲突恢复核对本单最新值。
      const done = await cmd.submit(values, editable, {
        path: regularizePath(employeeId, application, draft),
        body: draft ? () => ({}) : firstBody,
        accept: (raw, sent) => {
          const receipt = acceptBusiness(raw, { employeeId, kind, sent, id: draft?.id });
          if (application && receipt.mode !== 'application') throw new Error(m.invalidReceipt);
          if (draft)
            return submittedReadback(receipt, draft.id, employeeId, (latest) => {
              destination = latest;
            });
          if (application) created = createdDraft(receipt, values);
          return { path: employeePath(employeeId), id: employeeId, revision: Number(receipt.employeeRevision) };
        },
        rejected: readback.rejected,
      });
      if (!done) return;
      if (created) {
        autoSubmit.current = located;
        saved.put(created);
        return;
      }
      if (application) {
        saved.put();
        if (destination) located(destination);
      }
      void message.success(application ? m.success.apply : m.success.regularize);
      onDone();
    } catch (cause) {
      form.setFields(regularizeFieldErrors(cause));
      if (!(cause && typeof cause === 'object' && 'errorFields' in cause)) setError(cause);
    }
  };
  // 创建已确认才自动进入第二步；重开页面只恢复同一草稿，由用户显式重提。
  useEffect(() => {
    const carried = autoSubmit.current;
    if (carried && draft) {
      autoSubmit.current = undefined;
      void submit(carried);
    }
  });
  return { form, baseline, current, permission, editable, cmd, error, locked, submit, draft, readback, retry };
}
type Located = ReturnType<FormProps['navigation']>;

function forgetDraftProvince(draft: ApplicationDraft | undefined, put: (draft: ApplicationDraft) => void) {
  if (!draft) return;
  const { [workplaceProvince]: _province, ...values } = draft.values;
  put({ ...draft, values });
}

function RegularizeEditor(props: EditorProps) {
  const { form, baseline, current, permission, editable, cmd, error, locked, submit, draft, readback, retry } =
    useRegularize(props);
  const probation = Form.useWatch('probation', form) === true;
  const footer = (
    <Space>
      <Button onClick={props.onClose} disabled={cmd.form.busy}>
        {m.cancel}
      </Button>
      <Button type="primary" loading={cmd.form.busy} disabled={locked} onClick={() => void submit()}>
        {props.application ? m.submit : m.save}
      </Button>
    </Space>
  );
  const field = (name: string, control: ReactNode, required = false) => (
    <InternField name={name} editable={editable} permission={permission} required={required}>
      {control}
    </InternField>
  );
  return (
    <Modal
      open
      title={props.application ? m.entries.apply : m.entries.regularize}
      width={800}
      footer={footer}
      onCancel={props.onClose}
      closable={!cmd.form.busy}
      maskClosable={false}
    >
      <CommandStatus submission={cmd.form} labels={{ ...m.labels, [workplaceProvince]: provinceText.place }} />
      {draft && <Alert type="info" message={m.draftCreated} />}
      {readback.readError ? <ReadFailure reread={readback.reread} /> : <ProvinceRecoveryNotice retry={retry} />}
      {props.application && cmd.form.status === 'rejected' && readback.latest && (
        <LatestReadback latest={readback.latest} draft={!!draft} />
      )}
      {!!error && !cmd.form.state?.error && <Alert type="error" showIcon message={rejectionMessage(error)} />}
      <EmployeeSection row={props.row} />
      <FormLock locked={locked || !!draft}>
        <Form
          form={form}
          layout="vertical"
          disabled={locked || !!draft}
          initialValues={baseline}
          onValuesChange={(changed: Values, all: Values) => form.setFieldsValue(probationChanges(changed, all))}
        >
          <h3>{m.sections.employment}</h3>
          <div className="intern-form-grid">
            {field('effectiveDate', <TenantDatePicker />, true)}
            {field('departmentId', <RefSelect path={refPaths.departmentId!} ariaLabel={m.labels.departmentId} />, true)}
            {field('positionId', <RefSelect path={refPaths.positionId!} ariaLabel={m.labels.positionId} />)}
            {permission?.viewableFields.includes(workplaceProvince) && (
              <EmploymentProvince values={current} editable={editable.includes(workplaceProvince)} />
            )}
            {field('probation', <YesNo />, true)}
          </div>
          <h3>{m.sections.probation}</h3>
          {probation && (
            <div className="intern-form-grid">
              {field('probationMonths', <MonthSelect />, true)}
              {field('probationEndDate', <TenantDatePicker />, true)}
            </div>
          )}
          <h3>{m.sections.reporting}</h3>
          <div className="intern-form-grid">
            {field(
              'directManagerId',
              <RefSelect path={refPaths.directManagerId!} ariaLabel={m.labels.directManagerId} />,
            )}
            {field(
              'dottedManagerId',
              <RefSelect path={refPaths.dottedManagerId!} ariaLabel={m.labels.dottedManagerId} />,
            )}
          </div>
          <h3>{m.sections.contract}</h3>
          <Alert type="info" message={m.contractNote} />
        </Form>
      </FormLock>
    </Modal>
  );
}

function regularizePath(employeeId: string, application?: boolean, draft?: ApplicationDraft) {
  if (draft) return `${slotKey(businesses, draft.id)}/submit`;
  if (application) return `${employeePath(employeeId)}/businesses`;
  return `${slotKey(interns, employeeId)}/regularize`;
}

/** 明确拒绝不改原输入；单独展示重读结果。创建前没有本单试用期，不能把默认值称为服务端值。 */
function LatestReadback({ latest, draft }: { latest: Latest; draft: boolean }) {
  const fields = draft
    ? formFields
    : formFields.filter((key) => !controlFields.includes(key) && key !== 'effectiveDate');
  const display = (key: string) => {
    const value = latest.values[key];
    if (value === undefined || value === null) return m.missing;
    if (typeof value === 'boolean') return value ? m.yes : m.no;
    if (refPaths[key]) return <NameOf path={refPaths[key]!} id={String(value)} />;
    return String(value);
  };
  return (
    <section aria-label={m.latestValues}>
      <Descriptions
        title={m.latestValues}
        size="small"
        column={2}
        items={fields.map((key) => ({ key, label: m.labels[key], children: display(key) }))}
      />
    </section>
  );
}

function ReadFailure({ reread }: { reread(): Promise<void> }) {
  return (
    <Alert type="error" message={m.rereadFailed} action={<Button onClick={() => void reread()}>{m.refresh}</Button>} />
  );
}

export function InternField({
  name,
  editable,
  permission,
  required,
  checked,
  children,
}: {
  name: string;
  editable: readonly string[];
  permission: Parameters<typeof editableFields>[1];
  required?: boolean;
  checked?: boolean;
  children: ReactNode;
}) {
  if (!controlFields.includes(name) && !permission?.viewableFields.includes(name)) return null;
  const label = m.labels[name]!;
  return (
    <Form.Item
      name={name}
      label={label}
      valuePropName={checked ? 'checked' : 'value'}
      rules={required ? [{ required: true, message: m.required(label) }] : []}
    >
      <LockedField disabled={!editable.includes(name)}>{children}</LockedField>
    </Form.Item>
  );
}

function YesNo(props: { value?: boolean; onChange?(value: boolean): void; disabled?: boolean }) {
  return (
    <Radio.Group
      {...props}
      aria-label={m.labels.probation}
      onChange={(event) => props.onChange?.(event.target.value as boolean)}
      options={[
        { value: true, label: m.yes },
        { value: false, label: m.no },
      ]}
    />
  );
}
function MonthSelect(props: { value?: number; onChange?(value: number): void; disabled?: boolean }) {
  return (
    <Select
      {...props}
      aria-label={m.labels.probationMonths}
      options={monthOptions.map((value) => ({ value, label: m.months(value) }))}
    />
  );
}

/** 员工信息区只读带出（列表行里可见的字段）。 */
function EmployeeSection({ row }: { row: Row }) {
  return (
    <>
      <h3>{m.sections.employee}</h3>
      <Descriptions
        size="small"
        column={2}
        items={[
          { key: 'name', label: m.fields.name, children: row.name ?? m.missing },
          { key: 'code', label: m.fields.code, children: codeText(row.code ?? null) },
          {
            key: 'departmentId',
            label: m.fields.departmentId,
            children: <NameOf path={refPaths.departmentId!} id={row.departmentId} />,
          },
          { key: 'entryDate', label: m.fields.entryDate, children: row.entryDate ?? m.missing },
        ]}
      />
    </>
  );
}
