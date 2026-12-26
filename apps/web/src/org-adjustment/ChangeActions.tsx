import { ORG_ADJUSTMENT_DETAIL_OBJECT_CODE } from '@italent/domain';
import { App, Button, Form, Input, InputNumber, Radio, Space, type RadioChangeEvent } from 'antd';
import { useLayoutEffect, useRef, useState } from 'react';
import { FormOverlay, type FormField } from '../foundation/FormOverlay.js';
import { isLocked } from '../foundation/forms/store.js';
import { usePermissions } from '../foundation/Permissions.js';
import { rejectionMessage } from '../foundation/client.js';
import { choices, dateField, refField, useCreateAccess, type Props as CreateProps } from './CreateActions.js';
import { useHeadFields, yesNo } from './HeadFields.js';
import { text } from './messages.js';
import { display, itemBody, itemValues, orgBody, type OrgItem, type PreviewNode } from './model.js';
import { useOrgCreate } from './org-create.js';

type Kind = 1 | 2 | 3;
const editorEntries = ['editor.change', 'editor.stop'] as const;
const listEntries = ['detail.change', 'detail.stop'] as const;
type Action = (typeof editorEntries | typeof listEntries)[number];
const actionLabel = (entry: Action) => text.orgAction[entry.endsWith('.stop') ? 'editor.stop' : 'editor.change'];
type Mode = { entry: Action; item?: undefined } | { entry: 'edit'; item: OrgItem };
// 预览节点的标记即本单该行的调整类型，决定“编辑明细”可改的字段（item-validation ALLOWED）。
const KIND = { added: 1, changed: 2, deactivated: 3 } as const;
export { yesNo };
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
function useTarget({ roots, selected, list }: Props, item: OrgItem | undefined, field: Access) {
  const [target, select] = useState<string>();
  // 暂存明细不叠加到预览，仍须从可选目标里排除。
  const used = new Set(list?.map((i) => i.targetOrgId));
  const nodes = flat(roots);
  const targets = nodes.filter((n) => n.orgId && !n.itemId && !used.has(n.orgId));
  const node =
    list && item
      ? nodes.find((n) => n.itemId === item.id || (n.orgId === item.targetOrgId && !!n.orgId))
      : nodes.find((n) => n.key === (list ? target : selected));
  const branch = new Set(node ? flat([node]).map((n) => n.key) : []);
  const options = choices(roots).filter((n) => !branch.has(n.key));
  const fresh = list ? targets.length > 0 : !!node?.orgId && !node.itemId;
  const type = list?.find((i) => i.id === item?.id)?.adjustType;
  const listKind = type === 1 || type === 2 || type === 3 ? type : undefined;
  const previewKind = node?.itemId && node.mark ? KIND[node.mark] : undefined;
  const editKind = list ? listKind : previewKind;
  const picker = refField('targetOrgId', text.target, targets, field('targetOrgId'), true, undefined, (event) =>
    select(event.target.value),
  );
  return { node, options, fresh, editKind, picker, select, targetId: item?.targetOrgId ?? (list ? target : selected) };
}

function useItemReader(
  node: PreviewNode | undefined,
  readItem: ReturnType<typeof useOrgCreate>['readItem'],
  epoch: Props['preview']['editRead'],
  mode: Mode | undefined,
  peek: ReturnType<typeof useOrgCreate>['form']['peek'],
  open: (mode: Mode) => void,
) {
  const { message } = App.useApp();
  const latest = useRef(node);
  useLayoutEffect(() => {
    latest.current = node;
    return () => {
      epoch.current++;
      latest.current = undefined;
    };
  }, [node?.itemId, epoch, mode]);
  return async function edit(itemId: string) {
    const request = ++epoch.current;
    const current = () => request === epoch.current && latest.current?.itemId === itemId && !isLocked(peek());
    try {
      const item = await readItem(itemId);
      // 读取期间已改选别的节点时丢弃过期响应（成功与失败都丢弃），弹窗标题与提交目标始终是同一节点。
      // DEC-1507：取消冲突弹窗后槽仍锁定，迟到的读取不能重新挂载已取消的草稿。
      if (current()) open({ entry: 'edit', item });
    } catch (error) {
      if (current()) void message.error(rejectionMessage(error));
    }
  };
}

/** 编辑器变更 / 停用既有组织（路由 4），以及改本单已有明细（路由 5），与新建共用同一命令槽。 */
export function useChangeActions(props: Props) {
  const { row, refresh, preview, onOpen, list } = props;
  const { field, allowed, write, dateVisible, peopleDate } = useCreateAccess();
  const detail = usePermissions(ORG_ADJUSTMENT_DETAIL_OBJECT_CODE);
  const { form, save, readItem, notice } = useOrgCreate(row, refresh, preview, dateVisible);
  const [mode, setMode] = useState<Mode>();
  const { node, options, fresh, editKind, picker, select, targetId } = useTarget(props, mode?.item, field);
  // 与路由 5 同口径：主对象 update + 明细对象按钮 + 组织对象按行类型 create / update。
  const canEdit = (kind = 2) => detail.can('EditOrgApprovalDetail', 'list_row') && write(kind === 1);
  const permitted = mode?.item ? !!editKind && canEdit(editKind) : !!mode && fresh && allowed(mode.entry);
  const newKind = mode?.entry.endsWith('.stop') ? 3 : 2;
  const kind = mode?.item ? (editKind ?? 2) : newKind;
  // 409 确认后内核以重读值为基线：未改原值、PATCH 差异与只读字段都按它判断，不再用打开时的明细。
  const base = mode?.item && (form.state?.baseline ?? itemValues(mode.item));
  const target = mode && kind === 2 && form.status !== 'conflict' ? targetId : null;
  const roles = useHeadFields(field, peopleDate(row, form), target, base, form.state);
  const fields: FormField[] = itemFields(kind, options, field, base);
  if (kind !== 3) fields.push(...roles.fields);
  fields.push(...dateField(form, dateVisible));
  if (list && !mode?.item) fields.unshift(picker);
  const open = (next?: Mode) => {
    select(undefined);
    form.clear();
    setMode(next);
    onOpen(!!next);
  };
  const edit = useItemReader(node, readItem, preview.editRead, mode, form.peek, open);
  async function submit(values: Record<string, unknown>) {
    if (!mode || !permitted || (!mode.item && (!node || (list && values.targetOrgId !== node.key))))
      throw new Error(text.orgError);
    const { entry, item } = mode;
    const editable = fields.filter((f) => f.access.editable).map((f) => f.name);
    const all = { ...base, ...values };
    // ExpiryNotice 随表单值显示和撤销提示，不再让浮层留下一份过期错误。
    if (roles.blocksSave(all)) throw undefined;
    if ('addEmployment' in values && !linked((key) => all[key])) values.addEmployment = null;
    const body = (sent: Record<string, unknown>) =>
      entry === 'edit'
        ? itemBody(sent, options, true, roles.writable)
        : orgBody(entry, node!, itemBody(sent, options, false));
    await save({ entry, itemId: item?.id, baseline: item && itemValues(item), body }, values, editable);
  }
  const editButton = (item: OrgItem) =>
    item.adjustType &&
    canEdit(item.adjustType) && (
      <Button disabled={form.locked || preview.loading} onClick={() => open({ entry: 'edit', item })}>
        {text.editItem}
      </Button>
    );
  const buttons = (
    <Space wrap>
      {(list ? listEntries : editorEntries).map(
        (entry) =>
          allowed(entry) && (
            <Button key={entry} disabled={form.locked || !fresh} onClick={() => open({ entry })}>
              {actionLabel(entry)}
            </Button>
          ),
      )}
      {!list && canEdit(editKind) && (
        <Button disabled={form.locked || !editKind} onClick={() => void edit(node!.itemId!)}>
          {text.editItem}
        </Button>
      )}
      {mode && (
        <FormOverlay
          open
          mode="modal"
          recordKey={row.id}
          title={mode.item ? text.editItem : actionLabel(mode.entry)}
          titleExtra={list ? (mode.item?.targetOrgName ?? mode.item?.name) : display(node?.name)}
          groups={[{ title: '', fields }]}
          initialValues={mode.item && itemValues(mode.item)}
          notice={notice}
          submission={{ ...form, locked: form.locked || !permitted || roles.loading }}
          onClose={() => open()}
          onSubmit={submit}
        />
      )}
    </Space>
  );
  return { buttons, editButton };
}

export function ChangeActions(props: Props) {
  return useChangeActions(props).buttons;
}
