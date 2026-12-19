import { ORG_ADJUSTMENT_OBJECT_CODE, ORG_ITEM_ENTRY_BUTTONS } from '@italent/domain';
import { Button, Input, Space } from 'antd';
import { useState } from 'react';
import { FormOverlay, type FormField } from '../foundation/FormOverlay.js';
import { usePermissions } from '../foundation/Permissions.js';
import { CommandStatus } from '../foundation/forms/CommandStatus.js';
import { orgObject } from '../org/page-model.js';
import { labels, text } from './messages.js';
import { display, type Entry, type Detail, type PreviewNode } from './model.js';
import { useOrgCreate } from './org-create.js';

function choices(roots: PreviewNode[]): PreviewNode[] {
  return roots
    .flatMap((node) => (node.mark === 'deactivated' ? [] : [node, ...choices(node.children)]))
    .filter((n) => n.orgId || n.itemId);
}

function useCreateAccess() {
  const main = usePermissions(ORG_ADJUSTMENT_OBJECT_CODE);
  const org = usePermissions(orgObject);
  const field = (key: string) => {
    const a = main.field('orgItems.' + key);
    const b = org.field(key === 'parentOrgId' ? 'parents' : key);
    return { visible: a.visible && b.visible, editable: a.editable && b.editable };
  };
  const allowed = (entry: Entry) => {
    const { code, level } = ORG_ITEM_ENTRY_BUTTONS[entry];
    return (
      main.can(code, level) &&
      main.snapshot.objects[ORG_ADJUSTMENT_OBJECT_CODE]?.dataOperations.update &&
      org.snapshot.objects[orgObject]?.dataOperations.create &&
      main.field('orgItems.adjustType').editable &&
      field('name').editable &&
      field('parentOrgId').editable
    );
  };
  return { field, allowed, dateVisible: main.field('effectiveDate').visible };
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

interface Props {
  row: Detail;
  roots: PreviewNode[];
  selected?: string;
  refresh(): void;
  preview: { refresh(): void; loading: boolean; error?: unknown };
}
export function CreateActions({ row, roots, selected, refresh, preview }: Props) {
  const nodes = choices(roots);
  const [entry, open] = useState<Entry>();
  const { field, allowed, dateVisible } = useCreateAccess();
  const { form, save, notice } = useOrgCreate(row, refresh, preview, dateVisible);
  const pick = entry === 'editor.create';
  const fields = createFields(nodes, pick, field);
  const date = form.state?.differences?.find((d) => d.field === 'effectiveDate' || d.field === 'unverifiableDate');
  if (form.status === 'conflict' && date)
    fields.push({
      name: date.field,
      label: date.field === 'unverifiableDate' ? text.unverifiableDate : labels.effectiveDate,
      access: { visible: date.field === 'unverifiableDate' || dateVisible, editable: false },
      control: null,
    });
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
      {!entry && <CommandStatus submission={form} />}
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
              entry,
              node,
              values,
              fields.filter((f) => f.access.editable).map((f) => f.name),
            );
          }}
        />
      )}
    </Space>
  );
}
