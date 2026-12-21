import { ORG_ADJUSTMENT_OBJECT_CODE, ORG_ITEM_ENTRY_BUTTONS } from '@italent/domain';
import { Button, Input, Space } from 'antd';
import { useState } from 'react';
import { FormOverlay, type FormField } from '../foundation/FormOverlay.js';
import { usePermissions } from '../foundation/Permissions.js';
import { CommandStatus } from '../foundation/forms/CommandStatus.js';
import { orgObject } from '../org/page-model.js';
import { labels, text } from './messages.js';
import { display, itemBody, orgBody, type Entry, type Detail, type OrgEntry, type PreviewNode } from './model.js';
import { useOrgCreate } from './org-create.js';

export function choices(roots: PreviewNode[]): PreviewNode[] {
  return roots
    .flatMap((node) => (node.mark === 'deactivated' ? [] : [node, ...choices(node.children)]))
    .filter((n) => n.orgId || n.itemId);
}

// 同时受组织对象字段权的明细字段（与服务端 authorizeOrgFields 同表）；其余只看 `orgItems.*`。
const ORG_FIELDS = ['name', 'code', 'shortName', 'displayOrder', 'parentOrgId'];
export function useCreateAccess() {
  const main = usePermissions(ORG_ADJUSTMENT_OBJECT_CODE);
  const org = usePermissions(orgObject);
  const field = (key: string) => {
    const a = main.field('orgItems.' + key);
    const b = ORG_FIELDS.includes(key) ? org.field(key === 'parentOrgId' ? 'parents' : key) : a;
    return { visible: a.visible && b.visible, editable: a.editable && b.editable };
  };
  const write = (create: boolean) =>
    !!main.snapshot.objects[ORG_ADJUSTMENT_OBJECT_CODE]?.dataOperations.update &&
    !!org.snapshot.objects[orgObject]?.dataOperations[create ? 'create' : 'update'];
  const allowed = (entry: OrgEntry) => {
    const { code, level, adjustType } = ORG_ITEM_ENTRY_BUTTONS[entry];
    const create = adjustType === 1;
    return (
      main.can(code, level) &&
      write(create) &&
      main.field('orgItems.adjustType').editable &&
      (create ? field('name').editable && field('parentOrgId').editable : main.field('orgItems.targetOrgId').editable)
    );
  };
  return { field, allowed, write, dateVisible: main.field('effectiveDate').visible };
}

type CreateForm = ReturnType<typeof useOrgCreate>['form'];
/** 409 核对区的生效日期行：生效日期属于原单，只作只读核对项。 */
export function dateField(form: CreateForm, dateVisible: boolean): FormField[] {
  const date = form.state?.differences?.find((d) => d.field === 'effectiveDate' || d.field === 'unverifiableDate');
  if (form.status !== 'conflict' || !date) return [];
  const hidden = date.field === 'unverifiableDate';
  const label = hidden ? text.unverifiableDate : labels.effectiveDate;
  return [{ name: date.field, label, access: { visible: hidden || dateVisible, editable: false }, control: null }];
}

function createFields(nodes: PreviewNode[], pick: boolean, field: ReturnType<typeof useCreateAccess>['field']) {
  const fields: FormField[] = [];
  if (pick)
    fields.push({
      name: 'parentKey',
      label: text.parent,
      access: field('parentOrgId'),
      rules: [{ required: true }],
      control: (
        <select aria-label={text.parent}>
          <option value="" />
          {nodes.map((n) => (
            <option key={n.key} value={n.key}>
              {display(n.name)}
            </option>
          ))}
        </select>
      ),
    });
  const input = (name: string, label: string, maxLength: number, required = false) =>
    fields.push({
      name,
      label,
      access: field(name),
      control: <Input aria-label={label} maxLength={maxLength} />,
      rules: [{ required, whitespace: true, max: maxLength }],
    });
  input('name', text.name, 200, true);
  input('code', text.itemCode, 64);
  input('shortName', text.shortName, 100);
  return fields;
}

export interface Props {
  row: Detail;
  roots: PreviewNode[];
  selected?: string;
  refresh(): void;
  preview: { refresh(): void; loading: boolean; error?: unknown };
  hideStatus?: boolean; // 变更 / 停用弹窗打开时由弹窗显示命令状态
}
export function CreateActions({ row, roots, selected, refresh, preview, hideStatus }: Props) {
  const nodes = choices(roots);
  const [entry, open] = useState<Entry>();
  const { field, allowed, dateVisible } = useCreateAccess();
  const { form, save, notice } = useOrgCreate(row, refresh, preview, dateVisible);
  const pick = entry === 'editor.create';
  const fields = [...createFields(nodes, pick, field), ...dateField(form, dateVisible)];
  const find = (key: unknown) => nodes.find((n) => n.key === key);
  const close = () => {
    form.clear();
    open(undefined);
  };
  return (
    <Space wrap>
      {(Object.keys(text.createOrg) as Entry[]).map(
        (key) =>
          allowed(key) && (
            <Button
              key={key}
              disabled={form.locked || !nodes.length || (key !== 'editor.create' && !find(selected))}
              onClick={() => {
                form.clear();
                open(key);
              }}
            >
              {text.createOrg[key]}
            </Button>
          ),
      )}
      {!entry && !hideStatus && <CommandStatus submission={form} />}
      {entry && (
        <FormOverlay
          open
          mode="modal"
          recordKey={row.id}
          title={text.createOrg[entry]}
          titleExtra={pick ? undefined : find(selected)?.name}
          groups={[{ title: '', fields }]}
          notice={notice}
          footerExtra={
            form.status === 'rejected' &&
            !!preview.error && <Button onClick={preview.refresh}>{text.reloadPreview}</Button>
          }
          submission={{ ...form, locked: form.locked || !allowed(entry) || !(pick ? nodes.length : find(selected)) }}
          onClose={close}
          onSubmit={async (values) => {
            const node = find(pick ? values.parentKey : selected);
            if (!node || !allowed(entry)) throw new Error(text.orgError);
            if (!values.code) delete values.code;
            await save(
              { entry, body: (sent) => orgBody(entry, node, itemBody(sent, nodes, false)) },
              values,
              fields.filter((f) => f.access.editable).map((f) => f.name),
            );
          }}
        />
      )}
    </Space>
  );
}
