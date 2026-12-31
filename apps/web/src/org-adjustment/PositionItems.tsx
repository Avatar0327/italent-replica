import { ORG_ADJUSTMENT_ITEM_RESULT_LABELS } from '@italent/domain';
import { Alert, Button, Form, Input, Space, Table, type TableColumnsType } from 'antd';
import { useState } from 'react';
import { FormOverlay, type FormField } from '../foundation/FormOverlay.js';
import { CommandStatus } from '../foundation/forms/CommandStatus.js';
import { changedFields, isBlank, type Values } from '../foundation/forms/values.js';
import { ReferenceSelect } from '../job/JobEditor.js';
import { ReferenceName } from '../job/ReferenceName.js';
import { pageText } from '../job/messages.js';
import { referencePath, type JobRow } from '../job/page-model.js';
import type { Submission } from '../foundation/forms/store.js';
import { RemoteContent, useRemote, type RemoteState } from '../org/page-support.js';
import { choices, dateField, refField, useCreateAccess, type Props } from './CreateActions.js';
import { EditorActions } from './EditorActions.js';
import { text } from './messages.js';
import { display, itemValues, missing, noParent, positionBody, type OrgItem } from './model.js';
import { useTransferFields, type TransferOptions } from './TransferFields.js';
import { useOrgCreate } from './org-create.js';

const tableLayout = { rowKey: 'id', size: 'small', pagination: false, scroll: { x: 'max-content' } } as const;
const labels = text.positionFields;
const references: Record<string, string> = { orgId: 'org', postId: 'posts' };
export type Items = { items: OrgItem[] };
type TableProps = {
  date?: string;
  remote: RemoteState<Items>;
  orgs?: Items;
  editor?: Props;
  editButton?(item: OrgItem): React.ReactNode;
};

export function PositionTable({ date, remote, orgs, editor, editButton }: TableProps) {
  const { field, dateVisible, positionAllowed } = useCreateAccess(true);
  function render(key: string, value?: string | number | { itemRef: string } | null) {
    if (key === 'executionResult')
      return value === 1 || value === 2 ? ORG_ADJUSTMENT_ITEM_RESULT_LABELS[value] : missing;
    if (!value || !field(key).visible) return missing;
    if (typeof value === 'number') return display(text.positionActions[value - 1]);
    if (typeof value === 'object')
      return orgs?.items.find((org) => org.id === value.itemRef)?.name ?? pageText.hiddenReference;
    if (key === 'name') return value;
    const kind = references[key] ?? 'positions';
    return dateVisible && date ? <ReferenceName kind={kind} id={value} date={date} /> : missing;
  }
  const headers = { adjustType: text.adjustType, ...labels, executionResult: text.result };
  const column = ([dataIndex, title]: [string, string]) => ({ title, dataIndex, render: render.bind(null, dataIndex) });
  const columns: TableColumnsType<OrgItem> = Object.entries(headers).map(column);
  columns.push({ title: text.reason, render: (_, item) => display(item.executionMessage ?? item.executionReason) });
  function actions(item: OrgItem) {
    if (!editor || !positionAllowed(item.adjustType)) return null;
    let canRemove = true;
    for (const [key, value] of Object.entries(item)) {
      if (value === null || value === undefined || !(key in labels || key === 'adjustType')) continue;
      if (field(key).visible && !field(key).editable) canRemove = false;
    }
    const name = field('name').visible ? item.name : null;
    return (
      <Space wrap>
        {editButton?.(item)}
        <EditorActions {...editor} section="position" item={{ ...item, name }} canRemove={canRemove} />
      </Space>
    );
  }
  if (editor) columns.push({ title: text.action, render: (_, item) => actions(item) });
  return itemsTable(remote, columns, editor ? undefined : text.positionItems);
}

export function itemsTable(remote: RemoteState<Items>, columns: TableColumnsType<OrgItem>, title?: string) {
  return (
    <section aria-label={title}>
      {title && <h2>{title}</h2>}
      <RemoteContent state={remote}>
        <Table {...tableLayout} dataSource={remote.data?.items} columns={columns} />
      </RemoteContent>
    </section>
  );
}

type StatusProps = Pick<ReturnType<typeof useOrgCreate>, 'form' | 'notice'> & { dates: FormField[] };

export function ItemStatus({ form, notice, dates }: StatusProps) {
  return (
    <>
      <CommandStatus submission={form} labels={Object.fromEntries(dates.map((f) => [f.name, f.label]))} />
      {notice && <Alert type="error" message={notice} />}
    </>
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

// 读回 null 不能推断是否指定过上级。清除下拉选择只撤销改动，显式选择无上级才生成 null。
function Parent({
  initial,
  value,
  onChange,
  ...props
}: React.ComponentProps<typeof ReferenceSelect> & {
  initial: string | null;
}) {
  const clear = value === noParent;
  return (
    <Space>
      <ReferenceSelect {...props} value={clear ? null : value} onChange={(next) => onChange?.(next ?? initial)} />
      <Button
        aria-pressed={clear}
        type={clear ? 'primary' : 'default'}
        onClick={() => onChange?.(clear ? initial : noParent)}
      >
        {text.clearParent}
      </Button>
    </Space>
  );
}

function usePositionFields(
  kind: number,
  field: ReturnType<typeof useCreateAccess>['field'],
  date: string,
  nodes: ReturnType<typeof choices>,
  base?: Record<string, unknown>,
  state?: Submission,
) {
  const fields: FormField[] = [];
  const add = (name: keyof typeof labels, required: boolean, control: FormField['control']) => {
    const rules = [{ required, whitespace: true }];
    fields.push({ name, label: labels[name], access: field(name), control, rules, requiredMark: required });
  };
  if (!base && kind !== 1) {
    const key = kind === 4 ? 'sourcePositionId' : 'targetPositionId';
    add(key, true, date && <Target kind="positions" date={date} placeholder={labels[key]} />);
  }
  if (kind !== 3) {
    const required = kind === 1 || kind === 4 || !isBlank(base?.orgId);
    const fallback = base ? pageText.hiddenReference : undefined;
    const options = nodes.map((node) => ({ ...node, name: node.name ?? fallback ?? null }));
    const org = refField('orgId', labels.orgId, options, field('orgId'), required, base?.orgId, undefined, fallback);
    fields.push({ ...org, requiredMark: required });
    add('name', kind === 1 || !isBlank(base?.name), <Input aria-label={labels.name} maxLength={200} />);
    add(
      'postId',
      kind === 1 || !isBlank(base?.postId),
      date && <ReferenceSelect resolveName={!!base} kind="posts" date={date} placeholder={labels.postId} />,
    );
    const parent = { kind: 'positions', date, placeholder: labels.parentPositionId, resolveName: !!base };
    const initial = typeof base?.parentPositionId === 'string' ? base.parentPositionId : null;
    add(
      'parentPositionId',
      false,
      date && (base ? <Parent {...parent} initial={initial} /> : <ReferenceSelect {...parent} />),
    );
  }
  // 仅投影只读值和差异表，命令槽、回填和 PATCH 对比始终保留原始引用。
  const changes = base && state?.status === 'conflict' ? state.differences : undefined;
  function useReference(key: string, kind: string) {
    const input = fields.find((f) => f.name === key && f.access.visible);
    const diff = changes?.find((d) => d.field === key);
    function useName(value: unknown) {
      const id = input && typeof value === 'string' && value;
      const lookup = id && date && kind !== 'org' && id !== noParent;
      const { data } = useRemote<JobRow>(lookup ? `${referencePath(kind)}/${id}?asOf=${date}` : null);
      if (!id) return missing;
      if (id === noParent) return text.clearParent;
      const name = kind === 'org' ? nodes.find((n) => n.key === id)?.name : data?.name;
      return name ?? pageText.hiddenReference;
    }
    const current = state?.latest?.values ?? base;
    const label = useName(input?.access.editable ? undefined : current?.[key]);
    if (input && base) input.display = label;
    return { field: key, before: useName(diff?.before), latest: useName(diff?.latest), mine: useName(diff?.mine) };
  }
  const refs = [
    useReference('orgId', 'org'),
    useReference('postId', 'posts'),
    useReference('parentPositionId', 'positions'),
  ];
  const differences = changes?.map((d) => refs.find((ref) => ref.field === d.field) ?? d);
  return { fields, state: state && differences ? { ...state, differences } : state };
}

function hasChanges(base: Values | undefined, values: Values, editable: string[], keepDraft = false) {
  if (!base || changedFields(values, base, editable).length) return true;
  // DEC-1599：未执行后无可提交的改动，阻止 FormOverlay 按成功关窗。
  if (keepDraft) throw undefined;
  return false;
}

export function PositionEditor(props: Props & { remote: RemoteState<Items>; transfer?: TransferOptions }) {
  const { transfer } = props;
  const section = transfer ? 'transfer' : 'position';
  const actions = transfer ? [text.addTransfer] : text.positionActions;
  const { row, roots, remote, preview, refresh } = props;
  const { field, positionAllowed, dateVisible, peopleDate } = useCreateAccess(true);
  const { form, save, notice } = useOrgCreate(row, refresh, preview, dateVisible);
  const [kind, setKind] = useState(0);
  const [item, setItem] = useState<OrgItem>();
  const base = item && (form.state?.baseline ?? itemValues(item, section));
  const nodes = choices(roots);
  const orgs = nodes.flatMap((n) => (n.itemId && !n.orgId ? [{ id: n.itemId, name: n.name }] : []));
  const date = peopleDate(row, form);
  const position = usePositionFields(kind, field, date, nodes, transfer ? undefined : base, form.state);
  const create = useTransferFields(transfer, kind ? date : '', nodes, base, form.state, form.conflictKeys);
  const fields = create?.fields ?? position.fields;
  const state = transfer ? create?.state : position.state;
  const dates = dateField(form, dateVisible);
  const positionDenied =
    !positionAllowed(kind) ||
    (!item && !field('adjustType').editable) ||
    fields.some((f) => f.requiredMark && !f.access.editable && isBlank(base?.[f.name]));
  const denied = create?.denied ?? positionDenied;
  const warning = !transfer && denied ? text.positionDenied : (notice ?? create?.warning);
  const open = (type: number, next?: OrgItem) => {
    if (transfer) preview.editRead.current++;
    if (!type) create?.resetSources();
    form.clear();
    setItem(next);
    setKind(type);
  };
  function editButton(target: OrgItem) {
    const type = transfer ? 1 : target.adjustType;
    if (type !== 1 && type !== 2 && type !== 4) return null;
    return (
      <Button
        aria-label={transfer ? pageText.edit : undefined}
        disabled={form.locked || preview.loading}
        onClick={() => open(type, target)}
      >
        {text.editItem}
      </Button>
    );
  }
  return (
    <section aria-label={transfer ? text.transferView : text.positionView}>
      <Space wrap className="oa-preview-controls">
        {actions.map((label, index) =>
          (transfer ? transfer.allowed : positionAllowed(index + 1)) ? (
            <Button key={label} disabled={form.locked || preview.loading} onClick={() => open(index + 1)}>
              {label}
            </Button>
          ) : null,
        )}
      </Space>
      <FormOverlay
        open={!!kind}
        mode="modal"
        recordKey={row.id + '/' + (item?.id ?? kind)}
        initialValues={base}
        title={item ? text.editItem : (actions[kind - 1] ?? '')}
        groups={[{ title: '', fields: [...fields, ...dates] }]}
        notice={date ? warning : text.unverifiableDate}
        submission={{ ...form, state, locked: form.locked || !date || denied }}
        onClose={() => open(0)}
        onSubmit={async (values) => {
          const body = create?.body ?? ((sent: typeof values) => positionBody(sent, nodes, item ? undefined : kind));
          const editable = fields.filter((f) => f.access.visible && f.access.editable).map((f) => f.name);
          if (!hasChanges(base, values, editable, form.checking || create?.withheld)) return;
          const entry = item ? 'edit' : section;
          await save({ section, entry, itemId: item?.id, baseline: base, body }, values, editable);
        }}
      />
      {!kind && <ItemStatus form={form} notice={notice} dates={dates} />}
      {transfer?.table(editButton) ?? (
        <PositionTable date={date} remote={remote} orgs={{ items: orgs }} editor={props} editButton={editButton} />
      )}
    </section>
  );
}
