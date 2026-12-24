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
  date?: string;
}

export function PositionTable({ row, remote, orgs, editor, date = row.effectiveDate }: TableProps) {
  const { field, dateVisible, positionAllowed } = useCreateAccess(true);
  function render(key: string, value?: string | number | { itemRef: string } | null) {
    if (key === 'executionResult')
      return value === 1 || value === 2 ? ORG_ADJUSTMENT_ITEM_RESULT_LABELS[value] : missing;
    if (!value || !field(key).visible) return missing;
    if (typeof value === 'number') return display(text.positionActions[value - 1]);
    if (typeof value === 'object')
      return orgs?.find((org) => org.id === value.itemRef)?.name ?? pageText.hiddenReference;
    if (key === 'name') return value;
    const kind = references[key] ?? 'positions';
    return dateVisible && date ? <ReferenceName kind={kind} id={value} date={date} /> : missing;
  }
  const headers = { adjustType: text.adjustType, ...labels, executionResult: text.result };
  const columns: TableColumnsType<OrgItem> = Object.entries(headers).map(([dataIndex, title]) => ({
    title,
    dataIndex,
    render: render.bind(null, dataIndex),
  }));
  columns.push({ title: text.reason, render: (_, item) => display(item.executionMessage ?? item.executionReason) });
  function remove(item: OrgItem) {
    if (!editor || !positionAllowed(item.adjustType)) return null;
    for (const [key, value] of Object.entries(item)) {
      if (value === null || value === undefined || !(key in labels || key === 'adjustType')) continue;
      if (field(key).visible && !field(key).editable) return null;
    }
    const name = field('name').visible ? item.name : null;
    return <EditorActions {...editor} section="position" item={{ id: item.id, name }} />;
  }
  if (editor) columns.push({ title: text.action, render: (_, item) => remove(item) });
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
  const { field, positionAllowed, dateVisible, peopleDate } = useCreateAccess(true);
  const { form, save, notice } = useOrgCreate(row, refresh, preview, dateVisible);
  const [kind, setKind] = useState(0);
  const nodes = choices(roots);
  const orgs = nodes.flatMap((n) => (n.itemId && !n.orgId ? [{ id: n.itemId, name: n.name }] : []));
  const date = peopleDate(row, form);
  const fields = positionFields(kind, nodes, date, field);
  const dates = dateField(form, dateVisible);
  const denied =
    !positionAllowed(kind) || !field('adjustType').editable || fields.some((f) => f.requiredMark && !f.access.editable);
  const warning = denied ? text.positionDenied : notice;
  const open = (type: number) => {
    form.clear();
    setKind(type);
  };
  return (
    <section aria-label={text.positionView}>
      <Space wrap className="oa-preview-controls">
        {text.positionActions.map((label, index) =>
          positionAllowed(index + 1) ? (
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
          groups={[{ title: '', fields: [...fields, ...dates] }]}
          notice={date ? warning : text.unverifiableDate}
          submission={{ ...form, locked: form.locked || !date || denied }}
          onClose={() => open(0)}
          onSubmit={(values) => {
            const body = (sent: typeof values) => positionBody(sent, nodes, kind);
            const editable = fields.filter((f) => f.access.editable).map((f) => f.name);
            return save({ section: 'position', entry: 'position', body }, values, editable);
          }}
        />
      ) : (
        <>
          <CommandStatus submission={form} labels={Object.fromEntries(dates.map((f) => [f.name, f.label]))} />
          {notice && <Alert type="error" message={notice} />}
        </>
      )}
      <PositionTable row={row} remote={remote} orgs={orgs} editor={props} date={date} />
    </section>
  );
}
