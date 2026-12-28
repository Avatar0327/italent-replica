import { MODULE_OBJECTS } from '@italent/domain';
import { ORG_ADJUSTMENT_DETAIL_OBJECT_CODE, ORG_ADJUSTMENT_OBJECT_CODE, ORG_ITEM_ENTRY_BUTTONS } from '@italent/domain';
import { Alert, Button, Input, Space } from 'antd';
import { useState, type ChangeEventHandler } from 'react';
import { FormOverlay, type FormField } from '../foundation/FormOverlay.js';
import type { FieldAccess } from '../foundation/permission-model.js';
import { usePermissions } from '../foundation/Permissions.js';
import { CommandStatus } from '../foundation/forms/CommandStatus.js';
import { orgObject } from '../org/page-model.js';
import { useHeadFields } from './HeadFields.js';
import { labels, text } from './messages.js';
import {
  display,
  itemBody,
  orgBody,
  type Entry,
  type Detail,
  type OrgEntry,
  type OrgItem,
  type PreviewNode,
} from './model.js';
import { useOrgCreate } from './org-create.js';

export function choices(roots: PreviewNode[]): PreviewNode[] {
  return roots
    .flatMap((node) => (node.mark === 'deactivated' ? [] : [node, ...choices(node.children)]))
    .filter((n) => n.orgId || n.itemId);
}

type RefProps = {
  label: string;
  nodes: PreviewNode[];
  value?: string;
  disabled?: boolean;
  fallback?: string;
  onChange?: ChangeEventHandler<HTMLSelectElement>;
};
export function RefSelect({ label, nodes, value, disabled, onChange, fallback }: RefProps) {
  return (
    <select aria-label={label} value={value ?? ''} disabled={disabled} onChange={onChange}>
      <option value="" />
      {!!value && !nodes.some((n) => n.key === value) && (
        <option value={value} disabled>
          {fallback ?? text.refGoneOption}
        </option>
      )}
      {nodes.map((n) => (
        <option key={n.key} value={n.key}>
          {display(n.name)}
        </option>
      ))}
    </select>
  );
}
/**
 * 上级 / 转移组织：本次选的值已不在候选（如 409 重读后被停用）时列为失效项，须重新选择或清空才能保存，不静默丢弃；
 * 明细原值（kept）未改动时不提交（只发改动字段），不拦。
 */
export function refField(
  name: string,
  label: string,
  nodes: PreviewNode[],
  access: FieldAccess,
  required = false,
  kept?: unknown,
  onChange?: RefProps['onChange'],
  fallback?: string,
) {
  const validator = async (_: unknown, value: unknown) => {
    if (value && value !== kept && !nodes.some((n) => n.key === value)) throw new Error(text.refGone);
  };
  const control = <RefSelect label={label} nodes={nodes} onChange={onChange} fallback={fallback} />;
  return { name, label, access, control, rules: [{ required }, { validator }] } satisfies FormField;
}

// 同时受组织对象字段权的明细字段（与服务端 authorizeOrgFields 同表）；其余只看 `orgItems.*`。
const ORG_FIELDS = ['name', 'code', 'shortName', 'displayOrder', 'parentOrgId', 'personInChargeId', 'hrbpId'];
export function useCreateAccess(position = false) {
  const main = usePermissions(ORG_ADJUSTMENT_OBJECT_CODE);
  const detail = usePermissions(ORG_ADJUSTMENT_DETAIL_OBJECT_CODE);
  const object = position ? MODULE_OBJECTS.jobPosition.code : orgObject;
  const org = usePermissions(object);
  const field = (key: string) => {
    const a = main.field((position ? 'positionItems.' : 'orgItems.') + key);
    const shared = position ? ['name', 'postId', 'orgId', 'parentPositionId'] : ORG_FIELDS;
    const b = shared.includes(key) ? org.field(key.startsWith('parent') ? 'parents' : key) : a;
    return { visible: a.visible && b.visible, editable: a.editable && b.editable };
  };
  const write = (create: boolean) =>
    !!main.snapshot.objects[ORG_ADJUSTMENT_OBJECT_CODE]?.dataOperations.update &&
    !!org.snapshot.objects[object]?.dataOperations[create ? 'create' : 'update'];
  function positionAllowed(type?: number) {
    if (type === undefined || type === null) return true; // 行类型被裁剪时交给服务端判断。
    const create = type === 1 || type === 4;
    if (!write(create) || !org.field(create ? 'startDate' : 'effectiveDate').editable) return false;
    return type !== 3 || org.field('enabled').editable;
  }
  const allowed = (entry: OrgEntry) => {
    const { objectCode, code, level, adjustType } = ORG_ITEM_ENTRY_BUTTONS[entry];
    const create = adjustType === 1;
    return (
      (objectCode === ORG_ADJUSTMENT_DETAIL_OBJECT_CODE ? detail : main).can(code, level) &&
      write(create) &&
      main.field('orgItems.adjustType').editable &&
      (create ? field('name').editable && field('parentOrgId').editable : main.field('orgItems.targetOrgId').editable)
    );
  };
  const dateVisible = main.field('effectiveDate').visible;
  function peopleDate(row: Detail, form: CreateForm) {
    const date = form.state?.latest && !form.state.latest.values.effectiveDate ? '' : row.effectiveDate;
    return dateVisible && typeof date === 'string' ? date : '';
  }
  return { field, allowed, write, positionAllowed, dateVisible, peopleDate };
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
  if (pick) fields.push(refField('parentKey', text.parent, nodes, field('parentOrgId'), true));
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
  preview: { editRead: { current: number }; refresh(): void; loading: boolean; data: unknown; error?: unknown };
  list?: OrgItem[];
  hideStatus?: boolean; // 变更 / 停用弹窗打开时由弹窗显示命令状态
}
export function CreateActions({ row, roots, selected, refresh, preview, hideStatus, list }: Props) {
  const nodes = choices(roots);
  const [entry, open] = useState<Entry>();
  const { field, allowed, dateVisible, peopleDate } = useCreateAccess();
  const { form, save, notice } = useOrgCreate(row, refresh, preview, dateVisible);
  const pick = entry === 'editor.create' || entry === 'detail.create';
  const entries: Entry[] = list ? ['detail.create'] : (Object.keys(text.createOrg) as Entry[]);
  const label = (key: Entry) => text.createOrg[key === 'detail.create' ? 'editor.create' : key];
  const roles = useHeadFields(field, peopleDate(row, form));
  const fields = [...createFields(nodes, pick, field), ...roles.fields, ...dateField(form, dateVisible)];
  const find = (key: unknown) => nodes.find((n) => n.key === key);
  const close = () => {
    preview.editRead.current++;
    form.clear();
    open(undefined);
  };
  return (
    <Space wrap>
      {entries.map(
        (key) =>
          allowed(key) && (
            <Button
              key={key}
              disabled={form.locked || !nodes.length || (!list && key !== 'editor.create' && !find(selected))}
              onClick={() => {
                preview.editRead.current++;
                form.clear();
                open(key);
              }}
            >
              {label(key)}
            </Button>
          ),
      )}
      {!entry && !hideStatus && (
        <CommandStatus
          submission={form}
          labels={Object.fromEntries(dateField(form, dateVisible).map((f) => [f.name, f.label]))}
        />
      )}
      {list && !entry && !hideStatus && notice && <Alert type="error" message={notice} />}
      {entry && (
        <FormOverlay
          open
          mode="modal"
          recordKey={row.id}
          title={label(entry)}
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
