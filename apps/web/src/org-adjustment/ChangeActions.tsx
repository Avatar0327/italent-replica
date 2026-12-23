import { ORG_ADJUSTMENT_DETAIL_OBJECT_CODE } from '@italent/domain';
import { App, Button, Form, Input, InputNumber, Radio, Space, type RadioChangeEvent } from 'antd';
import { useRef, useState } from 'react';
import { FormOverlay, type FormField } from '../foundation/FormOverlay.js';
import { usePermissions } from '../foundation/Permissions.js';
import { rejectionMessage } from '../foundation/client.js';
import { choices, dateField, refField, useCreateAccess, type Props as CreateProps } from './CreateActions.js';
import { text } from './messages.js';
import { display, itemBody, itemValues, orgBody, type OrgItem, type PreviewNode } from './model.js';
import { useOrgCreate } from './org-create.js';

type Kind = 1 | 2 | 3;
type Mode = { entry: 'editor.change' | 'editor.stop'; item?: undefined } | { entry: 'edit'; item: OrgItem };
// 预览节点的标记即本单该行的调整类型，决定“编辑明细”可改的字段（item-validation ALLOWED）。
const KIND = { added: 1, changed: 2, deactivated: 3 } as const;
export const yesNo = [true, false].map((value) => ({ value, label: value ? text.yes : text.no }));
const halfLevels = text.halfLevels.map((label, index) => ({ value: index + 1, label }));
export const flat = (nodes: readonly PreviewNode[]): PreviewNode[] => nodes.flatMap((n) => [n, ...flat(n.children)]);

type Access = ReturnType<typeof useCreateAccess>['field'];
function itemFields(kind: Kind, options: PreviewNode[], field: Access, baseline: Record<string, unknown> = {}) {
  const access = (name: string) =>
    field(name === 'parentKey' ? 'parentOrgId' : name === 'transferKey' ? 'transferToOrgId' : name);
  const item = (name: string, label: string, control: FormField['control']) => ({
    name,
    label,
    access: access(name),
    control,
  });
  const select = (name: string, label: string) => refField(name, label, options, access(name), false, baseline[name]);
  const radio = (name: string, label: string, list: { value: unknown; label: string }[] = yesNo) =>
    item(name, label, <Radio.Group aria-label={label} options={list} />);
  if (kind === 3) return [select('transferKey', text.transferTo), radio('batchTransfer', text.batch)];
  const input = (name: string, label: string, max: number) => ({
    ...item(name, label, <Input aria-label={label} maxLength={max} />),
    rules: [{ whitespace: true, max }],
  });
  const fields = [
    input('name', text.name, 200),
    input('code', text.itemCode, 64),
    input('shortName', text.shortName, 100),
    select('parentKey', text.parent),
    item('displayOrder', text.displayOrder, <InputNumber aria-label={text.displayOrder} precision={0} />),
    item('level', text.level, <InputNumber aria-label={text.level} precision={0} min={1} max={10} />),
    radio('halfLevel', text.halfLevel, halfLevels),
  ];
  if (kind === 1) return fields;
  // OA-R3：改名或改上级须选是否新增任职，服务端 400 兜底。
  const required = ({ getFieldValue }: { getFieldValue(name: string): unknown }) => ({
    required: linked(getFieldValue),
    message: text.employmentRequired,
  });
  const employment = { ...item('addEmployment', text.addEmployment, <Employment />), rules: [required] };
  return [...fields, radio('updateDescendantLevels', text.updateDescendantLevels), employment];
}

// 服务端只在改名或改行政上级时接受是否新增任职（employment-linkage.ts），两样都不改时不可选、提交发 null 清空。
const linked = (get: (name: string) => unknown) => !!get('name') || !!get('parentKey');
function Employment(props: { value?: boolean; onChange?(event: RadioChangeEvent): void }) {
  const on = Form.useWatch((values: Record<string, unknown>) => linked((key) => values[key]), { preserve: true });
  const off = on === false;
  return (
    <Radio.Group
      aria-label={text.addEmployment}
      options={yesNo}
      {...props}
      {...(off && { value: undefined, disabled: true })}
    />
  );
}

type Props = Omit<CreateProps, 'hideStatus'> & { onOpen(open: boolean): void };
/** 编辑器变更 / 停用既有组织（路由 4），以及改本单已有明细（路由 5），与新建共用同一命令槽。 */
export function ChangeActions({ row, roots, selected, refresh, preview, onOpen }: Props) {
  const { message } = App.useApp();
  const { field, allowed, write, dateVisible } = useCreateAccess();
  const detail = usePermissions(ORG_ADJUSTMENT_DETAIL_OBJECT_CODE);
  const { form, save, readItem, notice } = useOrgCreate(row, refresh, preview, dateVisible);
  const [mode, setMode] = useState<Mode>();
  const node = flat(roots).find((n) => n.key === selected);
  const latest = useRef(node);
  latest.current = node;
  // 上级与转移组织的候选不含本组织整支（停用连带整支，改上级不能成环）。
  const branch = new Set(node ? flat([node]).map((n) => n.key) : []);
  const options = choices(roots).filter((n) => !branch.has(n.key));
  const fresh = !!node?.orgId && !node.itemId;
  const editKind = node?.itemId && node.mark ? KIND[node.mark] : undefined;
  // 与路由 5 同口径：主对象 update + 明细对象按钮 + 组织对象按行类型 create / update。
  const canEdit = (kind = 2) => detail.can('EditOrgApprovalDetail', 'list_row') && write(kind === 1);
  const permitted = mode?.item ? !!editKind && canEdit(editKind) : !!mode && fresh && allowed(mode.entry);
  const kind = mode?.item ? (editKind ?? 2) : mode?.entry === 'editor.stop' ? 3 : 2;
  // 409 确认后内核以重读值为基线：未改原值、PATCH 差异与只读字段都按它判断，不再用打开时的明细。
  const base = mode?.item && { ...itemValues(mode.item), ...form.state?.baseline };
  const fields = [...itemFields(kind, options, field, base), ...dateField(form, dateVisible)];
  const open = (next?: Mode) => {
    form.clear();
    setMode(next);
    onOpen(!!next);
  };
  async function edit(itemId: string) {
    try {
      const item = await readItem(itemId);
      // 读取期间已改选别的节点时丢弃过期响应（成功与失败都丢弃），弹窗标题与提交目标始终是同一节点。
      if (latest.current?.itemId === itemId) open({ entry: 'edit', item });
    } catch (error) {
      if (latest.current?.itemId === itemId) void message.error(rejectionMessage(error));
    }
  }
  async function submit(values: Record<string, unknown>) {
    if (!node || !mode || !permitted) throw new Error(text.orgError);
    const { entry, item } = mode;
    const editable = fields.filter((f) => f.access.editable).map((f) => f.name);
    const all = { ...base, ...values };
    if ('addEmployment' in values && !linked((key) => all[key])) values.addEmployment = null;
    const body = (sent: Record<string, unknown>) =>
      entry === 'edit' ? itemBody(sent, options, true) : orgBody(entry, node, itemBody(sent, options, false));
    await save({ entry, itemId: item?.id, baseline: item && itemValues(item), body }, values, editable);
  }
  return (
    <Space wrap>
      {(['editor.change', 'editor.stop'] as const).map(
        (entry) =>
          allowed(entry) && (
            <Button key={entry} disabled={form.locked || !fresh} onClick={() => open({ entry })}>
              {text.orgAction[entry]}
            </Button>
          ),
      )}
      {canEdit(editKind) && (
        <Button disabled={form.locked || !editKind} onClick={() => void edit(node!.itemId!)}>
          {text.editItem}
        </Button>
      )}
      {mode && (
        <FormOverlay
          open
          mode="modal"
          recordKey={row.id}
          title={mode.item ? text.editItem : text.orgAction[mode.entry]}
          titleExtra={display(node?.name)}
          groups={[{ title: '', fields }]}
          initialValues={mode.item && itemValues(mode.item)}
          notice={notice}
          submission={{ ...form, locked: form.locked || !permitted }}
          onClose={() => open()}
          onSubmit={submit}
        />
      )}
    </Space>
  );
}
