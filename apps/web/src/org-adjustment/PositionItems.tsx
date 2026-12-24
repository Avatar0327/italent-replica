import { ORG_ADJUSTMENT_ITEM_RESULT_LABELS } from '@italent/domain';
import { Alert, Button, Form, Input, Space, Table, type TableColumnsType } from 'antd';
import { useState } from 'react';
import { FormOverlay, type FormField } from '../foundation/FormOverlay.js';
import { CommandStatus } from '../foundation/forms/CommandStatus.js';
import { ReferenceSelect } from '../job/JobEditor.js';
import { ReferenceName } from '../job/ReferenceName.js';
import { pageText } from '../job/messages.js';
import { RemoteContent, type RemoteState } from '../org/page-support.js';
import { choices, dateField, refField, useCreateAccess, type Props } from './CreateActions.js';
import { EditorActions } from './EditorActions.js';
import { text } from './messages.js';
import { display, missing, positionBody, type Detail, type OrgItem, type PreviewNode } from './model.js';
import { useOrgCreate } from './org-create.js';

const labels = text.positionFields;
const references: Record<string, string> = { orgId: 'org', postId: 'posts' };
type Remote = RemoteState<{ items: OrgItem[] }>;
interface TableProps {
  row: Detail;
  remote: Remote;
  orgs?: OrgItem[];
  editor?: Props;
  form?: ReturnType<typeof useOrgCreate>['form'];
}

export function PositionTable({ row, remote, orgs, editor, form }: TableProps) {
  const { field, peopleDate } = useCreateAccess(true);
  const date = peopleDate(row, form);
  function render(key: string, value?: string | { itemRef: string } | null) {
    if (!value || !field(key).visible) return missing;
    if (typeof value === 'object')
      return orgs?.find((org) => org.id === value.itemRef)?.name ?? pageText.hiddenReference;
    if (key === 'name') return value;
    const kind = references[key] ?? 'positions';
    return date ? <ReferenceName kind={kind} id={value} date={date} /> : missing;
  }
  const columns: TableColumnsType<OrgItem> = [
    {
      title: text.adjustType,
      dataIndex: 'adjustType',
      render: (kind: number) => (field('adjustType').visible ? display(text.positionActions[kind - 1]) : missing),
    },
    ...Object.entries(labels).map(([dataIndex, title]) => ({ title, dataIndex, render: render.bind(null, dataIndex) })),
    {
      title: text.result,
      dataIndex: 'executionResult',
      render: (value?: 1 | 2) => display(value && ORG_ADJUSTMENT_ITEM_RESULT_LABELS[value]),
    },
    { title: text.reason, render: (_, item) => display(item.executionMessage ?? item.executionReason) },
  ];
  if (editor)
    columns.push({
      title: text.action,
      render: (_, { id, name }) => (
        <EditorActions {...editor} position item={{ id, name: field('name').visible ? name : null }} />
      ),
    });
  return (
    <RemoteContent state={remote}>
      <Table
        rowKey="id"
        size="small"
        pagination={false}
        dataSource={remote.data?.items}
        columns={columns}
        scroll={{ x: 'max-content' }}
      />
    </RemoteContent>
  );
}

function Target(props: React.ComponentProps<typeof ReferenceSelect>) {
  const form = Form.useFormInstance();
  function change(next: string | null) {
    if (props.value && props.value !== next) form.resetFields(['orgId', 'name', 'postId', 'parentPositionId']);
    props.onChange?.(next);
  }
  return <ReferenceSelect {...props} onChange={change} />;
}

type Access = ReturnType<typeof useCreateAccess>['field'];
function positionFields(kind: number, nodes: PreviewNode[], date: string, field: Access) {
  const fields: FormField[] = [];
  const add = (name: keyof typeof labels, required: boolean, control: FormField['control']) => {
    const label = labels[name];
    const rules = [{ required, whitespace: true }];
    fields.push({ name, label, access: field(name), control, rules, requiredMark: required });
  };
  if (kind !== 1) {
    const key = kind === 4 ? 'sourcePositionId' : 'targetPositionId';
    add(key, true, date && <Target kind="positions" date={date} placeholder={labels[key]} />);
  }
  if (kind === 3) return fields;
  const required = kind === 1 || kind === 4;
  const org = refField('orgId', labels.orgId, nodes, field('orgId'), required);
  fields.push({ ...org, requiredMark: required });
  add('name', kind === 1, <Input aria-label={labels.name} maxLength={200} />);
  add('postId', kind === 1, date && <ReferenceSelect kind="posts" date={date} placeholder={labels.postId} />);
  const parent = date && <ReferenceSelect kind="positions" date={date} placeholder={labels.parentPositionId} />;
  add('parentPositionId', false, parent);
  return fields;
}

export function PositionEditor(props: Props & { remote: Remote }) {
  const { row, roots, remote, preview, refresh } = props;
  const { field, write, dateVisible, peopleDate } = useCreateAccess(true);
  const { form, save, notice } = useOrgCreate(row, refresh, preview, dateVisible);
  const [kind, setKind] = useState(0);
  const nodes = choices(roots);
  const orgs = nodes.flatMap((n) => (n.itemId && !n.orgId ? [{ id: n.itemId, name: n.name }] : []));
  const date = peopleDate(row, form);
  const fields = positionFields(kind, nodes, date, field);
  const allowed = (type: number) => write(type === 1 || type === 4);
  const denied = !field('adjustType').editable || fields.some((f) => f.requiredMark && !f.access.editable);
  const warning = denied ? text.positionDenied : notice;
  const open = (type: number) => {
    form.clear();
    setKind(type);
  };
  return (
    <section aria-label={text.positionView}>
      <Space wrap className="oa-preview-controls">
        {text.positionActions.map((label, index) =>
          allowed(index + 1) ? (
            <Button key={label} disabled={form.locked || preview.loading} onClick={() => open(index + 1)}>
              {label}
            </Button>
          ) : null,
        )}
      </Space>
      {kind ? (
        <FormOverlay
          open
          mode="modal"
          recordKey={row.id + '/' + kind}
          title={text.positionActions[kind - 1]!}
          groups={[{ title: '', fields: [...fields, ...dateField(form, dateVisible)] }]}
          notice={date ? warning : text.unverifiableDate}
          submission={{ ...form, locked: form.locked || !date || denied || !allowed(kind) }}
          onClose={() => open(0)}
          onSubmit={(values) => {
            const body = (sent: typeof values) => positionBody(sent, nodes, kind);
            const editable = fields.filter((f) => f.access.editable).map((f) => f.name);
            return save({ section: 'position', entry: 'position', body }, values, editable);
          }}
        />
      ) : (
        <>
          <CommandStatus submission={form} />
          {notice && <Alert type="error" message={notice} />}
        </>
      )}
      <PositionTable row={row} remote={remote} orgs={orgs} editor={props} form={form} />
    </section>
  );
}
