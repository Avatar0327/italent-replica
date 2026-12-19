import { Alert, Button, Drawer, Flex, Form, Modal, Space, type FormInstance, type FormItemProps } from 'antd';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, rejectionMessage } from './client.js';
import { ui } from './messages.js';
import { PermissionField } from './Permissions.js';
import type { FieldAccess } from './permission-model.js';
import { FormLock, LockedField } from './forms/FormLock.js';
import { CommandStatus } from './forms/CommandStatus.js';
import { useDraftRefill, type CommandForm } from './forms/useCommandForm.js';
import { useSession } from './Session.js';

export interface FormField {
  name: string;
  label: string;
  control: ReactNode;
  access: FieldAccess;
  rules?: FormItemProps['rules'];
  /** 取证的呈现标记，与保存校验独立；未指定时沿用 rules 推导。 */
  requiredMark?: boolean;
  display?: ReactNode;
}
export interface FormGroup {
  title: string;
  fields: FormField[];
}
export interface FormOverlayProps {
  /** 旧入口使用 id:revision；接入内核时只用稳定业务 ID，由内核保留草稿并核对冲突。 */
  recordKey: string;
  submission?: CommandForm;
  /** 接入层按当前命令状态给出的提示（如锁到别页命令的原因，F-570），紧随状态区显示；不传则不显示。 */
  notice?: ReactNode;
  title: string;
  titleExtra?: ReactNode;
  footerExtra?: ReactNode;
  extraSubmit?: { label: string; onSubmit: FormOverlayProps['onSubmit'] };
  className?: string;
  open: boolean;
  mode?: 'drawer' | 'modal';
  groups: FormGroup[];
  initialValues?: Record<string, unknown>;
  onSubmit(values: Record<string, unknown>): Promise<void>;
  onClose(): void;
  onRefresh?: () => void;
}
export function FormOverlay(props: FormOverlayProps) {
  const session = useSession();
  return props.open ? (
    <OpenForm key={`${session.tenantId}/${session.identityKey}/${props.recordKey}`} {...props} />
  ) : null;
}
/** 当前可提交的字段：可见且可编辑。提交只带这些字段，重读回填也以它判断哪些字段保留草稿。 */
const submittableOf = (groups: FormGroup[]) =>
  groups
    .flatMap((group) => group.fields)
    .filter((field) => field.access.visible && field.access.editable)
    .map((field) => field.name);
function useSubmission(props: FormOverlayProps, form: FormInstance) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const alive = useRef(true);
  const submitting = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const submit = async (values: Record<string, unknown>, save = props.onSubmit) => {
    if (submitting.current || props.submission?.locked) return;
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    try {
      // 只提交当前可编辑字段；只读初始值不作为用户输入偷偷带回。
      const editable = submittableOf(props.groups);
      await save(Object.fromEntries(Object.entries(values).filter(([name]) => editable.includes(name))));
      if (alive.current) props.onClose();
    } catch (cause) {
      if (!alive.current) return;
      setError(cause);
      if (cause instanceof ApiError) form.setFields(cause.fieldErrors);
    } finally {
      submitting.current = false;
      if (alive.current) setBusy(false);
    }
  };
  const extra = props.extraSubmit;
  const footerExtra = extra ? (
    <Button
      disabled={busy || props.submission?.locked}
      onClick={() =>
        void form.validateFields().then(
          (values) => submit(values, extra.onSubmit),
          () => undefined,
        )
      }
    >
      {extra.label}
    </Button>
  ) : (
    props.footerExtra
  );
  return { busy, error, submit, footerExtra };
}
function OpenForm(props: FormOverlayProps) {
  const [form] = Form.useForm();
  const { busy, error, submit, footerExtra } = useSubmission(props, form);
  const submission = props.submission;
  const locked = busy || !!submission?.locked;
  // 重读后按内核 refillDraft 回填（F-142，claude_fe_rules b）：只有改过且当前可提交的字段保留草稿。
  useDraftRefill(submission, submittableOf(props.groups), form);
  const title = formTitle(props);
  const footer = (
    <Space>
      <Button onClick={props.onClose} disabled={busy}>
        {ui.cancel}
      </Button>
      {footerExtra}
      <Button type="primary" disabled={locked} loading={busy} onClick={() => form.submit()}>
        {ui.save}
      </Button>
    </Space>
  );
  const content = (
    <>
      <FormStatus submission={submission} notice={props.notice} groups={props.groups} />
      {!!error && (!submission || !submission.state?.error) && (
        <Alert
          type="error"
          showIcon
          message={error instanceof ApiError ? rejectionMessage(error) : ui.uncertain}
          action={
            error instanceof ApiError && error.kind === 'refresh' && props.onRefresh ? (
              <Button onClick={props.onRefresh}>{ui.refreshAction}</Button>
            ) : undefined
          }
        />
      )}
      <FormLock locked={locked}>
        <Form
          form={form}
          layout="vertical"
          initialValues={props.initialValues}
          onFinish={submit}
          disabled={locked || undefined}
        >
          <FormGroups
            groups={props.groups}
            values={submission?.state?.latest?.values ?? props.initialValues}
            mode={props.mode}
          />
        </Form>
      </FormLock>
    </>
  );
  return props.mode === 'modal' ? (
    <Modal
      open
      width={800}
      rootClassName={props.className}
      title={title}
      onCancel={props.onClose}
      closable={!busy}
      maskClosable={!busy}
      keyboard={!busy}
      footer={footer}
    >
      {content}
    </Modal>
  ) : (
    <Drawer
      open
      rootClassName={props.className ? `form-overlay ${props.className}` : 'form-overlay'}
      title={title}
      width={560}
      onClose={props.onClose}
      closable={busy ? false : { placement: 'end' }}
      maskClosable={!busy}
      keyboard={!busy}
      footer={footer}
    >
      {content}
    </Drawer>
  );
}

function FormStatus({ submission, notice, groups }: Pick<FormOverlayProps, 'submission' | 'notice' | 'groups'>) {
  return (
    <>
      {submission && <CommandStatus submission={submission} labels={formLabels(groups)} />}
      {notice && <Alert type="error" showIcon message={notice} />}
    </>
  );
}

function formTitle({ title, titleExtra }: Pick<FormOverlayProps, 'title' | 'titleExtra'>) {
  if (titleExtra === undefined || titleExtra === null) return title;
  return (
    <Flex align="center" justify="space-between" gap={16}>
      <span>{title}</span>
      <Flex flex="none">{titleExtra}</Flex>
    </Flex>
  );
}

function FormGroups(props: Pick<FormOverlayProps, 'groups' | 'mode'> & { values?: Record<string, unknown> }) {
  return (
    <>
      {props.groups.map((group) => (
        <section key={group.title}>
          <h2 className="form-group-title">{group.title}</h2>
          <div className={props.mode === 'modal' ? 'form-fields-modal' : undefined}>
            {group.fields
              .filter((field) => field.access.visible)
              .map((field) =>
                field.access.editable ? (
                  <Form.Item
                    key={field.name}
                    name={field.name}
                    label={field.label}
                    rules={field.rules}
                    required={field.requiredMark}
                  >
                    <LockedField>{field.control}</LockedField>
                  </Form.Item>
                ) : (
                  <Form.Item key={field.name} label={field.label} required={field.requiredMark}>
                    <PermissionField
                      access={field.access}
                      value={field.display ?? String(props.values?.[field.name] ?? '—')}
                    >
                      {field.control}
                    </PermissionField>
                  </Form.Item>
                ),
              )}
          </div>
        </section>
      ))}
    </>
  );
}

function formLabels(groups: FormGroup[]) {
  return Object.fromEntries(
    groups
      .flatMap((g) => g.fields)
      .filter((f) => f.access.visible)
      .map((f) => [f.name, f.label]),
  );
}
