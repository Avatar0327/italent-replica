import { OFFER_FIELDS } from '@italent/domain';
import { Input, InputNumber, Radio, message } from 'antd';
import { useRef, useState } from 'react';
import { RefSelect, refPaths as refs } from '../contracts/references.js';
import { FormOverlay } from '../foundation/FormOverlay.js';
import { ApiError, type ApiClient } from '../foundation/client.js';
import { PageState } from '../foundation/PageState.js';
import { usePermissions } from '../foundation/Permissions.js';
import { useApiClient } from '../foundation/Session.js';
import { useConflictCommand, type Sending } from '../foundation/forms/ConflictCommands.js';
import { queryCommandResult, type CommandResult } from '../foundation/forms/command-result.js';
import { messages } from '../foundation/forms/messages.js';
import { CommandStatus } from '../foundation/forms/CommandStatus.js';
import { slotKey } from '../foundation/forms/slot.js';
import { usePinnedCommand, type CommandForm } from '../foundation/forms/useCommandForm.js';
import { ui } from '../foundation/messages.js';
import { refPaths } from '../part-time/references.js';
import { useRead } from '../part-time/useRead.js';
import { actions, detailSections, editLabels, offerForm as t, readEnums } from './messages.js';
import { apiRoot, errorKind, fieldOf, object, type OfferRow } from './model.js';

type Target = { action: 'edit' | 'editSync'; id: string };
const path = (id: string) => apiRoot + '/' + encodeURIComponent(id);
// 编辑读现值：已办审批人兼有编辑权时，普通详情是冻结快照（无 revision / rowActions），编辑必须读这条。
const editPath = (id: string) => path(id) + '/editing';
const labels: Record<string, string> = {
  ...Object.fromEntries(detailSections.flatMap((s) => s.fields.map((l) => [fieldOf(l), l]))),
  ...editLabels,
};
const paths: Record<string, string> = { ...refPaths, hrbpId: refs.employeeId, contractCompanyId: refs.companyId };

export function useOfferAccess() {
  const p = usePermissions(object);
  const editable = OFFER_FIELDS.filter((name) => p.field(name).editable);
  const update = p.snapshot.objects[object]?.dataOperations.update && p.can('update') && editable.length > 0;
  return { update, editable, ensure: p.ensure };
}

export function offerField(name: string) {
  return { name, label: labels[name]!, control: control(name), access: { visible: true, editable: true } };
}

function control(name: string) {
  if (name === 'hasProbation' || name === 'syncPendingEntry') {
    const options = Object.entries(readEnums.hasProbation!).map(([key, label]) => ({ value: key === 'true', label }));
    return <Radio.Group options={options} />;
  }
  if (paths[name]) return <RefSelect path={paths[name]} ariaLabel={labels[name]} />;
  if (/Months$|^salary|Base$/.test(name)) return <InputNumber min={0} />;
  return <Input type={name.endsWith('Date') ? 'date' : 'text'} />;
}

// 后端可空日期只收 null；清空日期控件得到的空串在提交边界转成 null。
const blankDates = (values: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(values).map(([k, v]) => [k, k.endsWith('Date') && v === '' ? null : v]));

function matches(row: OfferRow, { id, action }: Target) {
  const ops = row.rowActions;
  return (
    row.id === id && Number.isSafeInteger(row.revision) && (ops?.primary.includes(action) || ops?.menu.includes(action))
  );
}

export function useOfferEditor(refresh: () => void) {
  const [target, open] = useState<Target>();
  const [denied, deny] = useState(false);
  const [pending, setPending] = useState<string[]>([]);
  const current = useRef(target);
  current.current = target;
  const detail = useRead<OfferRow>(target ? editPath(target.id) : null);
  // 回调绑定到每次打开（target 对象）：迟到的查询结果只落到它自己的命令，不关闭、刷新或清掉后开的表单。
  const bind = (instance?: Target) => ({
    close(unknown?: boolean) {
      if (current.current !== instance) return;
      if (unknown && instance) setPending((ids) => (ids.includes(instance.id) ? ids : [...ids, instance.id]));
      open(undefined);
      deny(false);
      // 同一 ID 重开时，不能让上一份详情成为新表单的初始值。
      detail.refresh();
      refresh();
    },
    deny() {
      if (current.current === instance) deny(true);
    },
  });
  const { close, deny: denyOpen } = bind(target);
  const { update } = useOfferAccess();
  const row = detail.data;
  // 恢复时重取权限被明确拒绝（失去对象编辑权）同样清屏，不只收起表单。
  const invalid = target && row && (!matches(row, target) || !update);
  const blocked = (denied || invalid || !!detail.error) && (
    <PageState
      kind={detail.error ? errorKind(detail.error) : 'forbidden'}
      refresh={() => close()}
      retry={() => close()}
    />
  );
  const form =
    target &&
    (row ? (
      <OfferEditor key={target.id} target={target} row={row} close={close} deny={denyOpen} />
    ) : (
      <PageState kind="loading" />
    ));
  // 回查确认时有表单开着就不刷新列表，免得卸掉正在编辑的表单。
  const done = () => {
    if (!current.current) refresh();
  };
  // 同一 Offer 重开时，表单里已经有这条命令的状态条，列表上不再重复显示。
  const results = pending
    .filter((id) => id !== target?.id)
    .map((id) => <PendingResult key={id} id={id} deny={() => deny(true)} done={done} />);
  return { open, blocked, form, pending: results };
}

// 关闭后原单可能进入审批或失效，行上不再有编辑入口；挂起命令的只读回查不能跟着消失。
function PendingResult({ id, deny, done }: { id: string; deny(): void; done(): void }) {
  const api = useApiClient();
  const slot = slotKey(apiRoot, id);
  const form = usePinnedCommand([slot], slot);
  if (form.status !== 'unknown') return null;
  const queryResult = async () => {
    if ((await recover(form, api, id, deny))?.status === 'done') done();
  };
  return <CommandStatus submission={{ ...form, queryResult }} />;
}

type Props = { target: Target; row: OfferRow; close(unknown?: boolean): void; deny(): void };
function OfferEditor({ target, row, close, deny }: Props) {
  const { action, id } = target;
  const { editable, update, ensure } = useOfferAccess();
  const api = useApiClient();
  const guard = (e: unknown): never => {
    if (errorKind(e) === 'forbidden') deny();
    throw e;
  };
  const snapshot = (values: OfferRow) => ({ id, revision: values.revision as number, values });
  const read = async () => {
    const latest = await api.request<OfferRow>(editPath(id)).catch(guard);
    // 409 后只读字段可能仍在详情里，重新取得编辑权才能决定哪些草稿可以重提。
    const fresh = await ensure(object, new AbortController().signal, 'recovery');
    if (!fresh) throw new Error(ui.failed);
    if (!matches(latest, target)) {
      deny();
      throw new Error(ui.denied);
    }
    return snapshot(latest);
  };
  const cmd = useConflictCommand(apiRoot, snapshot(row), read, { action });
  const sync = action === 'editSync';
  const names: string[] = editable.filter((name) => Object.hasOwn(row, name) && Object.hasOwn(cmd.full, name));
  if (!update || cmd.invalid || !names.length) return <PageState kind="forbidden" refresh={() => close()} />;
  if (sync) names.push('syncPendingEntry');
  const fields = names.map(offerField);
  const send = async ({ command }: Sending) => {
    const result = await api.request<OfferRow>(path(id), { method: 'PUT', command }).catch(concurrent).catch(guard);
    checkReceipt(result, id, command.revision!);
    return { id };
  };
  async function queryResult() {
    if ((await recover(cmd.form, api, id, deny))?.status === 'done') close();
  }
  const title = sync ? actions.sync : actions.edit;
  return (
    <FormOverlay
      open
      recordKey={id}
      title={title}
      groups={[{ title, fields }]}
      submission={{ ...cmd.form, queryResult }}
      initialValues={{ ...row, syncPendingEntry: false }}
      onClose={() => close(cmd.form.status === 'unknown')}
      onSubmit={(values) =>
        cmd.run({ values: blankDates(values), editableFields: names, send }).catch((error) => {
          if (errorKind(error) === 'forbidden') cmd.form.clear();
          throw error;
        })
      }
    />
  );
}

/**
 * 按原命令查询结果。回查确认 403、读回时已无权或已出范围（403 / 404）都清屏；
 * 命令摘要 404 由 queryCommandResult 判为待确认，不在此列。
 */
async function recover(form: CommandForm, api: ApiClient, id: string, deny: () => void) {
  let lost = false;
  const result = await form.recoverResult(async (sent) => {
    const verdict = await queryCommandResult(api, sent.id, (r) => confirmSaved(api, id, sent.revision!, r)).catch(
      (e: unknown) => {
        lost = ['forbidden', 'not-found'].includes(errorKind(e));
        throw e;
      },
    );
    lost = verdict.status === 'failed' && verdict.httpStatus === 403;
    return verdict;
  });
  if (result?.status === 'done' || lost) form.clear();
  if (lost) deny();
  return result;
}

// 命令摘要里的权威关联（P2-6）：新单靠 replacedOfferId 认定“原单 → 新单”，不依赖可能被字段权限裁掉的来源字段。
type Summary = CommandResult & { replacedOfferId?: unknown; entrySync?: unknown };
async function confirmSaved(api: ApiClient, id: string, revision: number, r: Summary) {
  const key = r.businessId;
  if (
    !key ||
    r.commandType !== 'PUT /api/tenant/offers/:id' ||
    !r.revision ||
    r.revision < 1 ||
    (key === id ? r.revision <= revision : r.replacedOfferId !== id)
  )
    throw new Error(messages.invalidReceipt);
  const saved = await api.request<OfferRow>(editPath(key));
  if (saved.id !== key || !Number.isSafeInteger(saved.revision) || Number(saved.revision) < r.revision)
    throw new Error(messages.invalidReceipt);
  notifySaved(key !== id, r.entrySync);
  return key;
}

function notifySaved(replaced: boolean, entrySync: unknown) {
  if (entrySync === 'failed') void message.warning(t.failed);
  else if (entrySync === 'skipped') void message.warning(t.skipped);
  else void message.success(replaced ? t.replaced : t.saved);
}

// 编辑时并入在途批量审批的并发 409 同版本冲突：先重读详情和权限再人工重提，不能沿旧版本直接重提。
function concurrent(e: unknown): never {
  if (e instanceof ApiError && e.status === 409 && e.reason === 'OFFER_CONCURRENT_CONFLICT')
    throw new ApiError(409, 'REVISION_CONFLICT', 'refresh', ui.refresh);
  throw e;
}

// 写回执的 id / revision 可能被裁剪。没有可核对的版本就保持未知，走本人命令查询。
function checkReceipt(result: OfferRow, id: string, revision: number) {
  const replaced = result.replacedOfferId === id;
  if (
    typeof result.id !== 'string' ||
    !result.id ||
    !Number.isSafeInteger(result.revision) ||
    Number(result.revision) < 1 ||
    (replaced ? result.id === id : result.id !== id || Number(result.revision) <= revision)
  )
    throw new Error(messages.invalidReceipt);
  notifySaved(replaced, result.entrySync);
}
