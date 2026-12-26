import { OFFER_FIELDS } from '@italent/domain';
import { Input, InputNumber, Radio, message } from 'antd';
import { useRef, useState, type ReactNode } from 'react';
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
const lostKinds = ['forbidden', 'not-found'];
const path = (id: string) => apiRoot + '/' + encodeURIComponent(id);
// 编辑读现值：已办审批人兼有编辑权时，普通详情是冻结快照（无 revision / rowActions），编辑必须读这条。
const editPath = (id: string) => path(id) + '/editing';
const labels: Record<string, string> = {
  ...Object.fromEntries(detailSections.flatMap((s) => s.fields.map((l) => [fieldOf(l), l]))),
  ...editLabels,
};
export const offerRefPaths: Record<string, string> = {
  ...refPaths,
  hrbpId: refs.employeeId,
  contractCompanyId: refs.companyId,
};

export function useOfferAccess() {
  const p = usePermissions(object);
  const editable = OFFER_FIELDS.filter((name) => p.field(name).editable);
  const update = p.snapshot.objects[object]?.dataOperations.update && p.can('update') && editable.length > 0;
  return { update, editable, ensure: p.ensure };
}

/** deny：候选读取 403 时的整页拒权出口（a1 编辑传入，对齐新建的 CandidateSelect，F-735）。 */
export function offerField(name: string, deny?: () => void) {
  return { name, label: labels[name]!, control: control(name, deny), access: { visible: true, editable: true } };
}

function control(name: string, deny?: () => void) {
  if (name === 'hasProbation' || name === 'syncPendingEntry') {
    const options = Object.entries(readEnums.hasProbation!).map(([key, label]) => ({ value: key === 'true', label }));
    return <Radio.Group options={options} />;
  }
  const denied = deny && ((failure: string) => failure === 'forbidden' && deny());
  if (offerRefPaths[name]) return <RefSelect path={offerRefPaths[name]} ariaLabel={labels[name]} onFailure={denied} />;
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

/**
 * 列表待确认记录（r5）：Offer ID → 该单最新的命令 ID。同单产生新命令时换成新命令，旧命令的结果随之淘汰。
 * 列表回查确认的失败 / 未执行结果按原命令 ID 保存（发起查询的状态条可能已随同单重开卸载，r4），
 * 读取时按记录里的命令 ID 精确匹配，不按 Offer ID 找。
 */
function usePending() {
  const [pending, setPending] = useState<Record<string, string | undefined>>({});
  const [settled, setSettled] = useState<Record<string, { id: string; state: Settled }>>({});
  const latest = useRef(pending);
  latest.current = pending;
  const forget = (id: string) =>
    setSettled((all) => Object.fromEntries(Object.entries(all).filter(([, each]) => each.id !== id)));
  return {
    forget,
    drop: (id: string) => setPending((all) => without(all, id)),
    // 关闭时带上本次打开里最后一条命令：与记录里的不同即同单产生了新命令，旧命令的结果作废。
    track(id: string, unknown?: boolean, command?: string) {
      const renewed = !!command && latest.current[id] !== command;
      if (renewed) forget(id);
      if (unknown) setPending((all) => ({ ...all, [id]: command ?? all[id] }));
      else if (renewed) setPending((all) => without(all, id));
    },
    // 同单已有新命令时，旧命令的迟到结果不再写回。
    store(id: string, command: string | undefined, state: Settled) {
      if (command && latest.current[id] === command) setSettled((all) => ({ ...all, [command]: { id, state } }));
    },
    entries: (skip?: string) =>
      Object.entries(pending)
        .filter(([id]) => id !== skip)
        .map(([id, command]) => ({ id, settled: command ? settled[command]?.state : undefined })),
  };
}

export function useOfferEditor(refresh: () => void, notice?: ReactNode) {
  const [target, setTarget] = useState<Target>();
  const [denied, deny] = useState(false);
  const pending = usePending();
  // 迟到拒权后已失权的 Offer：只隔离它的列表行与详情，不刷新整个列表（刷新会卸掉 B 的表单）。重新读列表时清空。
  const [lost, setLost] = useState<string[]>([]);
  const current = useRef(target);
  current.current = target;
  // 当前打开实例最后一条命令：发出即记（invalid 整页无权不经拒权回调，DEC-1311），拒权回调也带上（DEC-1308）。
  const refused = useRef<string>(undefined);
  // 实例令牌：每次打开抽屉、每次从列表发起查询各发一个。异步回调落地前核对令牌，
  // 不属于当前实例的结果只处理它自己的命令，不关闭、刷新或清掉后开的表单。
  const live = useRef<object>(undefined);
  const detail = useRead<OfferRow>(target ? editPath(target.id) : null);
  const reload = () => {
    setLost([]);
    refresh();
  };
  const open = (next: Target) => {
    const instance = (live.current = { ...next });
    refused.current = undefined;
    // 重开即在表单里看到该单当前命令的状态，旧的列表结果不再显示（之后的新命令有自己的结果）。
    pending.forget(next.id);
    setTarget(instance);
  };
  // 同一 ID 重开时不能让上一份详情成为初始值；列表明确拒权 / 登录失效时只作废表单、不刷新列表（r4 P2-7①），
  // 但同整页无权一样按最新命令留列表查询入口：单子可能已进审批、行上没有编辑按钮（DEC-1308，r5 P2-7③）。
  const dismiss = (kept?: boolean) => {
    if (kept && current.current) pending.track(current.current.id, true, refused.current);
    live.current = undefined;
    setTarget(undefined);
    detail.refresh();
  };
  const reset = (kept?: boolean) => {
    dismiss(kept);
    deny(false);
    reload();
  };
  const bind = (instance?: Target) => ({
    close(unknown?: boolean, command?: string) {
      if (live.current !== instance) return;
      if (instance) pending.track(instance.id, unknown, command);
      reset();
    },
    deny(command?: string) {
      if (live.current !== instance) return;
      refused.current = command;
      // 作废本实例：迟到的回查成功不得经 close→reset 自行解除整页拒权（F-735 r1 P2-1），只能由用户刷新。
      live.current = {};
      deny(true);
    },
    issue(command: string) {
      if (live.current === instance) refused.current = command;
    },
    notice,
  });
  // 回查确认时有表单开着就不刷新列表，免得卸掉正在编辑的表单；关闭它时 reset 会刷新。
  // 失权后移出 A 的列表待确认条：读回 404 时内核仍钉着该命令（不能 clear），但用户已无权回查这张单。
  // 拒权分两种对象判断：当前实例（或同单重开的表单）整屏清掉；开着别的单时只隔离 A 的行，B 的草稿不动。
  const claim = (id: string, commandId?: string) => {
    const token = {};
    if (!current.current) live.current = token;
    return {
      deny() {
        const opened = current.current;
        // 整页拒权不移出待确认记录（DEC-1308），恢复权限刷新后仍按最新命令回查；只隔离 A 的行时才移出。
        if (live.current === token || opened?.id === id) return deny(true);
        pending.drop(id);
        if (opened) setLost((ids) => [...ids, id]);
        else reload();
      },
      done: () => void (current.current || reload()),
      settle: (state: Settled) => pending.store(id, commandId, state),
    };
  };
  const { update } = useOfferAccess();
  const row = detail.data;
  // 恢复时重取权限被明确拒绝（失去对象编辑权）同样清屏，不只收起表单。
  const invalid = target && row && (!matches(row, target) || !update);
  // 整页无权刷新（DEC-1308）：淘汰同单旧结果，列表按最新命令保留查询入口，不看编辑操作；内核锁定不动。
  const leave = () => reset(true);
  const blocked = (denied || invalid || !!detail.error) && (
    <PageState kind={detail.error ? errorKind(detail.error) : 'forbidden'} refresh={leave} retry={() => reset()} />
  );
  const form =
    target &&
    (row ? <OfferEditor key={target.id} target={target} row={row} {...bind(target)} /> : <PageState kind="loading" />);
  // 同一 Offer 重开时，表单里已经有这条命令的状态条，列表上不再重复显示。
  const results = pending
    .entries(target?.id)
    .map(({ id, settled }) => <PendingResult key={id} id={id} claim={claim} settled={settled} />);
  // 列表上打开新建抽屉也是另开一个实例（F-650a2 P2-4，由 useOfferCreator 调用）。
  const handOff = () => (live.current = {});
  return { open, blocked, form, pending: results, lost, handOff, dismiss: () => dismiss(true) };
}

const without = <T,>(all: Record<string, T>, id: string) =>
  Object.fromEntries(Object.entries(all).filter(([key]) => key !== id));
type Outcome = { deny(): void; done(): void; settle(state: Settled): void };
type Settled = NonNullable<Awaited<ReturnType<typeof recover>>>;
type PendingProps = { id: string; claim(id: string, commandId?: string): Outcome; settled?: Settled };
// 关闭后原单可能进入审批或失效，行上不再有编辑入口；挂起命令的只读回查不能跟着消失。
function PendingResult({ id, claim, settled }: PendingProps) {
  const api = useApiClient();
  const slot = slotKey(apiRoot, id);
  const form = usePinnedCommand([slot], slot);
  const queryResult = async () => {
    const outcome = claim(id, form.peek()?.command?.id);
    const result = await recover(form, api, id, outcome.deny);
    if (result?.status === 'done') outcome.done();
    if (result?.status === 'rejected') outcome.settle(result);
  };
  // 当前未确认的命令优先给查询入口。回查确认失败或未执行：内核落定后放开恢复槽，结果由 useOfferEditor 留住显示，
  // 和成功（提示后消失）区分；不给重提入口。
  if (form.status === 'unknown') return <CommandStatus submission={{ ...form, queryResult }} />;
  return settled ? <CommandStatus submission={{ ...form, state: settled }} /> : null;
}

type Props = {
  target: Target;
  row: OfferRow;
  close(unknown?: boolean, command?: string): void;
  deny(command?: string): void;
  issue(command: string): void;
  notice?: ReactNode;
};
function OfferEditor({ target, row, close, deny, issue, notice }: Props) {
  const { action, id } = target;
  const { editable, update, ensure } = useOfferAccess();
  const api = useApiClient();
  // 本次打开里最后一条命令（落定后内核放开槽也记得），关闭和拒权时交给列表判断同单是否产生了新命令。
  const sent = useRef<string>(undefined);
  const refuse = () => deny(sent.current);
  // 业务详情重读（重读最新版本 / 回查原单）的 403 与撤范围后的 404 走同一个清屏出口；写请求只认 403。
  const guard =
    (kinds: readonly string[]) =>
    (e: unknown): never => {
      if (kinds.includes(errorKind(e))) refuse();
      throw e;
    };
  const snapshot = (values: OfferRow) => ({ id, revision: values.revision as number, values });
  const read = async () => {
    const latest = await api.request<OfferRow>(editPath(id)).catch(guard(lostKinds));
    // 409 后只读字段可能仍在详情里，重新取得编辑权才能决定哪些草稿可以重提。
    const fresh = await ensure(object, new AbortController().signal, 'recovery');
    if (!fresh) throw new Error(ui.failed);
    if (!matches(latest, target)) {
      refuse();
      throw new Error(ui.denied);
    }
    return snapshot(latest);
  };
  const cmd = useConflictCommand(apiRoot, snapshot(row), read, { action });
  sent.current = cmd.form.state?.command?.id ?? sent.current;
  const sync = action === 'editSync';
  const names: string[] = editable.filter((name) => Object.hasOwn(row, name) && Object.hasOwn(cmd.full, name));
  // 局部无权页刷新与关闭抽屉同一出口：带上最后一条命令，同单旧结果淘汰，未确认的命令仍可在列表回查。
  const leave = () => close(cmd.form.status === 'unknown', sent.current);
  if (!update || cmd.invalid || !names.length) return <PageState kind="forbidden" refresh={leave} />;
  if (sync) names.push('syncPendingEntry');
  const fields = names.map((name) => offerField(name, refuse));
  const send = async ({ command }: Sending) => {
    sent.current = command.id;
    issue(command.id);
    const result = await api
      .request<OfferRow>(path(id), { method: 'PUT', command })
      .catch(concurrent)
      .catch(guard(['forbidden']));
    checkReceipt(result, id, command.revision!);
    return { id };
  };
  async function queryResult() {
    if ((await recover(cmd.form, api, id, refuse))?.status === 'done') close(false, sent.current);
  }
  const title = sync ? actions.sync : actions.edit;
  return (
    <FormOverlay
      open
      recordKey={id}
      title={title}
      groups={[{ title, fields }]}
      submission={{ ...cmd.form, queryResult }}
      notice={notice}
      initialValues={{ ...row, syncPendingEntry: false }}
      onClose={() => close(cmd.form.status === 'unknown', sent.current)}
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
        lost = lostKinds.includes(errorKind(e));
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
