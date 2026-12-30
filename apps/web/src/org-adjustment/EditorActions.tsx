import { ORG_ADJUSTMENT_DETAIL_OBJECT_CODE } from '@italent/domain';
import { Alert, App, Button, Modal, Radio, Space } from 'antd';
import { useRef, useState, type DragEvent } from 'react';
import { FormOverlay } from '../foundation/FormOverlay.js';
import { usePermissions } from '../foundation/Permissions.js';
import { useApiClient } from '../foundation/Session.js';
import { ApiError, newCommand, rejectionMessage } from '../foundation/client.js';
import { PersonName } from '../org/PersonFields.js';
import { flat, yesNo } from './ChangeActions.js';
import { choices, dateField, useCreateAccess, type Props } from './CreateActions.js';
import { useAdjustmentAccess } from './commands.js';
import { text } from './messages.js';
import { detailPath, display, itemBody, orgBody, type OrgItem, type PreviewNode } from './model.js';
import { useOrgCreate } from './org-create.js';

const entry = 'editor.drag';
export function useDrag({ row, roots, refresh, preview }: Props) {
  const { message } = App.useApp();
  const { allowed, field, dateVisible } = useCreateAccess();
  const { form, save, notice } = useOrgCreate(row, refresh, preview, dateVisible);
  const source = useRef<string | undefined>(undefined);
  const [move, setMove] = useState<{ from: string; to: string }>();
  const access = field('addEmployment');
  const enabled = allowed(entry) && field('parentOrgId').editable && access.editable;
  const nodes = choices(roots);
  const live = new Map(nodes.map((node) => [node.key, node]));
  const from = move && live.get(move.from);
  const to = move && live.get(move.to);
  const cycle = (x: PreviewNode, y: PreviewNode) => flat([x]).some((n) => n.key === y.key);
  const valid = enabled && from?.orgId && to && !cycle(from, to);
  function drag(node: PreviewNode) {
    if (!enabled || form.locked || !live.has(node.key)) return {};
    return {
      draggable: !!node.orgId,
      onDragStart: () => {
        source.current = node.key;
      },
      onDragEnd: () => {
        source.current = undefined;
      },
      onDragOver: (event: DragEvent) => event.preventDefault(),
      onDrop: (event: DragEvent) => {
        event.preventDefault();
        const x = source.current && live.get(source.current);
        source.current = undefined;
        if (!x || !x.orgId) return;
        if (cycle(x, node)) return void message.error(text.cycle);
        preview.editRead.current++;
        form.clear();
        setMove({ from: x.key, to: node.key });
      },
    };
  }
  const employment = {
    name: 'addEmployment',
    label: text.addEmployment,
    access,
    control: <Radio.Group aria-label={text.addEmployment} options={yesNo} />,
    rules: [{ required: true, message: text.employmentRequired }],
  };
  const modal = move && (
    <FormOverlay
      open
      mode="modal"
      recordKey={row.id}
      title={text.drag}
      titleExtra={`${display(from?.name)} → ${display(to?.name)}`}
      groups={[{ title: '', fields: [employment, ...dateField(form, dateVisible)] }]}
      notice={notice ?? (!preview.loading && !valid && text.refGone)}
      submission={{ ...form, locked: form.locked || !valid }}
      onClose={() => {
        preview.editRead.current++;
        form.clear();
        setMove(undefined);
      }}
      onSubmit={async (values) => {
        if (!valid || !from || !to) throw new Error(text.refGone);
        const body = (sent: typeof values) =>
          orgBody(entry, from, itemBody({ ...sent, parentKey: to.key }, nodes, false));
        await save({ entry, itemId: from.itemId ?? undefined, body }, values, ['addEmployment']);
      }}
    />
  );
  return { drag, modal };
}

type ActionProps = Props & { item?: OrgItem; section?: 'position' | 'transfer'; canRemove?: boolean };
export function EditorActions({ row, roots, selected, refresh, preview, item, section, canRemove }: ActionProps) {
  const { edit, field } = useAdjustmentAccess();
  const detail = usePermissions(ORG_ADJUSTMENT_DETAIL_OBJECT_CODE);
  const { form, save, notice } = useOrgCreate(row, refresh, preview, field('effectiveDate').visible);
  const [removing, setRemoving] = useState<string>();
  function remove(id?: string) {
    preview.editRead.current++;
    setRemoving(id);
  }
  const node = item ? undefined : flat(roots).find((n) => n.key === selected);
  const id = item?.id ?? node?.itemId;
  const person = section === 'transfer' && field('transferItems.employeeId').visible && item?.employeeId;
  const label = person ? <PersonName id={person} /> : display(item ? (item.targetOrgName ?? item.name) : node?.name);
  const disabled = form.locked || preview.loading;
  function run(action: 'delete' | 'rebase' | 'rebaseAll', itemId?: string) {
    const previous = form.peek()?.context;
    if (previous?.entry !== action || previous.itemId !== itemId || previous.section !== (section ?? 'org'))
      form.clear();
    // 与新建共用页面上的 CommandStatus，拒绝和未知结果留给内核展示、恢复。
    void save({ section, entry: action, itemId, body: () => ({}) }, {}, []).catch(() => undefined);
  }
  if (!edit) return null;
  const rebase =
    section === 'transfer'
      ? canRemove && item?.generatedByItemId === null && !!item.baseRecordId
      : section === 'position'
        ? item?.baseVersionId && [2, 3, 4].includes(item.adjustType ?? 0)
        : detail.can('EditOrgApprovalDetail', 'list_row');
  return (
    <>
      <Space wrap>
        {id && (section ? canRemove : detail.can('DelteOrgApprovalDetail', 'list_row')) && (
          <>
            <Button danger disabled={disabled} onClick={() => remove(id)}>
              {text.remove}
            </Button>
            <Modal
              key={section === 'transfer' ? removing : undefined}
              open={removing === id}
              destroyOnHidden={section === 'transfer'}
              title={text.removeTitle}
              okText={text.confirmRemove}
              okButtonProps={{ danger: true, disabled }}
              onCancel={() => remove(undefined)}
              onOk={() => {
                remove(undefined);
                run('delete', id);
              }}
            >
              {label}
            </Modal>
          </>
        )}
        {id && rebase && (
          <Button disabled={disabled} onClick={() => run('rebase', id)}>
            {text.rebase}
          </Button>
        )}
        {!item && (
          <Button disabled={disabled} onClick={() => run('rebaseAll')}>
            {text.rebaseAll}
          </Button>
        )}
      </Space>
      {!item && notice && ['delete', 'rebase', 'rebaseAll'].includes(String(form.state?.context?.entry)) && (
        <Alert type="error" message={notice} />
      )}
      {/* 写入后旧校验结果失效，迟到的校验响应也不能覆盖新版本。 */}
      {!item && <Check key={form.state?.command?.id} id={row.id} disabled={disabled} preview={preview} />}
    </>
  );
}

type Issue = { section?: string; itemId?: string; reason: string; message?: string };
type Report = { valid?: boolean; errors?: Issue[]; items?: Issue[]; truncated?: boolean };
function Check({ id, disabled, preview }: { id: string; disabled: boolean; preview: Props['preview'] }) {
  const api = useApiClient();
  const [busy, setBusy] = useState(false);
  const [report, show] = useState<Report>();
  const [error, fail] = useState<string>();
  async function check() {
    show(undefined);
    fail(undefined);
    setBusy(true);
    try {
      const result = await api.request<Report>(detailPath(id) + '/check', { method: 'POST', command: newCommand({}) });
      const items = result.errors ?? result.items;
      if (!Array.isArray(items) || (!items.length && result.valid === false)) fail(text.invalidCheck);
      else show({ items, truncated: result.truncated });
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) preview.refresh();
      fail((cause instanceof ApiError && cause.serverMessage) || rejectionMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Space direction="vertical">
      <Button disabled={disabled} loading={busy} onClick={() => void check()}>
        {text.check}
      </Button>
      {error && !preview.loading && <Alert type="error" message={error} />}
      {report?.items?.length === 0 && <Alert type="success" message={text.passed} />}
      {report?.truncated && <Alert type="warning" message={text.truncated} />}
      {!!report?.items?.length && (
        <ol className="oa-issues">
          {report.items.map(({ section, itemId, reason, message }, index) => (
            <li key={index}>{[section, itemId, reason, message].map(display).join(' / ')}</li>
          ))}
        </ol>
      )}
    </Space>
  );
}
