import { flushSync } from 'react-dom';
import { useSearchParams } from 'react-router';
import { useLayoutEffect, useMemo, useState } from 'react';
import { ApiError, rejectionMessage, type ApiClient } from '../foundation/client.js';
import { useApiClient } from '../foundation/Session.js';
import { queryCommandResult } from '../foundation/forms/command-result.js';
import { messages } from '../foundation/forms/messages.js';
import { slotKey } from '../foundation/forms/slot.js';
import type { Latest, Submission } from '../foundation/forms/store.js';
import { useCommandForm } from '../foundation/forms/useCommandForm.js';
import { sameValue, type Values } from '../foundation/forms/values.js';
import { useRemote } from '../org/page-support.js';
import { store, useTransferVisible } from './commands.js';
import { text } from './messages.js';
import {
  collection,
  orgReceipt,
  itemValues,
  detailPath,
  isDeactivationTransfer,
  linkageInputs,
  retargetFields,
  type Detail,
  type OrgEntry,
  type OrgItem,
} from './model.js';

// 发送与结果回查共用路径模板，按命令原分区回查。
const partitionOf = (key: unknown) => (key === 'position' || key === 'transfer' ? key : 'org');
export function route(entry: unknown, partition: unknown, id = ':id') {
  const section = partitionOf(partition);
  if (entry === 'rebaseAll') return { method: 'POST', suffix: '/rebase', exact: true } as const;
  if (entry === 'rebase') return { method: 'POST', suffix: `/items/${section}/${id}/rebase`, exact: true } as const;
  if (entry === 'delete') return { method: 'DELETE', suffix: `/${section}-items/${id}`, exact: true } as const;
  if (entry === 'edit')
    return { method: 'PATCH', suffix: `/${section}-items/${id}`, exact: section !== 'org' } as const;
  return { method: 'POST', suffix: `/${section}-items`, exact: section !== 'org' } as const;
}

export interface OrgWrite {
  section?: 'position' | 'transfer';
  entry: OrgEntry | 'position' | 'transfer' | 'edit' | 'delete' | 'rebase' | 'rebaseAll';
  itemId?: string;
  baseline?: Values;
  body(values: Values): Values;
}
interface PreviewRefresh {
  data: unknown;
  refresh(items?: OrgItem[], section?: string, latest?: Detail, keepTree?: boolean): void;
  loading: boolean;
}

const cancelRead = new WeakMap<Detail, (reason: string) => void>();
export function useEditorRow(row: Detail, editor: boolean, refresh: () => void) {
  const { state: raw, clear } = useCommandForm(slotKey(detailPath(row.id) + '/org-items'), store);
  const state = reviewState(raw);
  const [current, confirm] = useState(row);
  useLayoutEffect(() => (editor ? clear : undefined), [editor, row.id]);
  useLayoutEffect(() => {
    if (!editor && current !== row) refresh();
    // 同槽仅用户核对后进入 idle，自动重读仍处于 conflict。
    if (!editor || state?.status !== 'idle' || state.revision <= current.revision) return;
    const effectiveDate = state.baseline.effectiveDate as string | undefined;
    confirm({ ...row, revision: state.revision, effectiveDate });
  }, [editor, state, row, current, refresh]);
  const instance = useMemo(() => (editor ? { ...current } : current), [editor, current]);
  useLayoutEffect(() => () => cancelRead.get(instance)?.(messages.failedRead), [instance]);
  const [params] = useSearchParams();
  const view = params.get('view');
  // 切分区时终止这次调动重读，仍由同一命令槽提供手动重读和核对。
  useLayoutEffect(() => {
    if (!state?.reading || state.context?.section !== 'transfer') return;
    const cancel = cancelRead.get(instance);
    return () => cancel?.(messages.failedRead);
  }, [instance, view, state?.reading, state?.context?.section]);
  const path = !editor && current === row ? detailPath(row.id) + '/items/' : null;
  const orgs = useRemote<{ items: OrgItem[] }>(path && row.sections.org?.count ? path + 'org' : null);
  const positions = useRemote<{ items: OrgItem[] }>(path && row.sections.position?.count ? path + 'position' : null);
  useLayoutEffect(() => (path ? undefined : orgs.refresh()), [path]);
  useLayoutEffect(() => (path ? undefined : positions.refresh()), [path]);
  const showTransfers = useTransferVisible() && (row.sections.transfer?.count ?? 0) > 0;
  const transfers = useRemote<{ items: OrgItem[] }>(path && showTransfers ? path + 'transfer' : null);
  useLayoutEffect(() => (path ? undefined : transfers.refresh()), [path]);
  return { current: instance, orgs, positions, transfers, showTransfers };
}

// DEC-1599：同窗重提时内核沿用 context，清槽再打开则是新对象。仅成功读回才更新披露记录。
const disclosed = new WeakMap<Values, string[]>();
const unexecuted = new WeakMap<NonNullable<Submission['command']>, { status: 'not_executed' }>();
const hiddenDraft = new WeakMap<Values, Values>();

// 重提时不可写的改动不进入新命令。若随后再冲突，内核回填的未改字段不能覆盖这些输入。
function withDraft(state?: Submission) {
  const draft = state?.context && hiddenDraft.get(state.context);
  if (!state || !draft) return state;
  const editedFields = [...state.editedFields, ...Object.keys(draft)];
  return { ...state, editedFields, values: { ...state.values, ...draft } };
}

function keepHidden(state: Submission, editable: string[], generated?: boolean) {
  if (!state.context) return;
  const kept = generated ? state.editedFields : linkageInputs.filter((key) => state.editedFields.includes(key));
  const hidden = kept.filter((key) => !editable.includes(key));
  if (hidden.length) hiddenDraft.set(state.context, Object.fromEntries(hidden.map((key) => [key, state.values[key]])));
  else hiddenDraft.delete(state.context);
  return generated || hidden.length ? state.context : undefined;
}

class VersionChanged extends Error {
  constructor(readonly latest: Latest) {
    super(messages.conflict);
  }
}

// 未执行后，版本变化须等人工核对。保留内核的未知锁，核对后才交回已查明的结论。
function reviewState(state?: Submission): Submission | undefined {
  if (!state?.command || !unexecuted.has(state.command)) return state;
  const { latest, readError } = state;
  if (state.status === 'unknown') return { ...state, status: 'conflict', latest: readError ? undefined : latest };
  if (state.status === 'rejected' && latest && latest.revision !== state.revision)
    return { ...state, status: 'idle', baseline: latest.values, revision: latest.revision, error: undefined };
  return state;
}

function useItemCommand(row: Detail, refresh: () => void, preview: PreviewRefresh) {
  const api = useApiClient();
  const path = detailPath(row.id);
  const url = path + '/org-items';
  const command = useCommandForm(slotKey(url), store);
  const current = useMemo(() => withDraft(reviewState(command.state)), [command.state]);
  const generated = current && isDeactivationTransfer(current.baseline);
  const conflictKeys =
    generated && current.context ? (disclosed.get(current.context) ?? Object.keys(current.baseline)) : undefined;
  const checking = current?.command && unexecuted.has(current.command);
  const reread = () => {
    const active = command.peek();
    if (active?.command && unexecuted.has(active.command)) return queryResult();
    return command.reread(() => latestOf(api, path, active, preview, row));
  };
  function done() {
    command.clear();
    refresh();
  }
  async function queryResult() {
    const lookup = (sent: NonNullable<Submission['command']>, state: Submission) =>
      queryCommandResult(api, sent.id, async (summary) => {
        const { method, suffix, exact } = route(state.context?.entry, state.context?.section);
        const type = `${method} ${collection}/:id${suffix}`;
        if (
          state.businessId !== row.id ||
          ((exact || summary.commandType !== null) && summary.commandType !== type) ||
          (summary.businessId !== null && summary.businessId !== row.id) ||
          summary.revision === null ||
          sent.revision === undefined ||
          (exact ? summary.revision !== sent.revision + 1 : summary.revision <= sent.revision)
        )
          throw new Error(messages.invalidReceipt);
        const latest = await api.request<Detail>(path);
        if (latest.id !== row.id || !Number.isSafeInteger(latest.revision) || latest.revision < summary.revision)
          throw new Error(messages.invalidReceipt);
        return latest.id;
      });
    const result = await command.recoverResult(async (sent, state) => {
      const verdict = unexecuted.get(sent) ?? (await lookup(sent, state));
      if (verdict.status === 'not_executed' && isDeactivationTransfer(state.baseline)) {
        unexecuted.set(sent, verdict);
        const latest = await latestOf(api, path, state, preview, row, true);
        if (latest.revision !== sent.revision) throw new VersionChanged(latest);
      }
      return verdict;
    });
    const error = result?.readError;
    if (error instanceof VersionChanged) await command.reread(async () => error.latest);
    if (result?.status === 'done') done();
  }
  return { api, path, command, current, generated, conflictKeys, checking, reread, done, queryResult };
}

export function useOrgCreate(row: Detail, refresh: () => void, preview: PreviewRefresh, dateVisible: boolean) {
  const { api, path, command, current, generated, conflictKeys, checking, reread, done, queryResult } = useItemCommand(
    row,
    refresh,
    preview,
  );
  async function save(write: OrgWrite, values: Values, editableFields: string[]) {
    const { effectiveDate } = row;
    const { entry, itemId } = write;
    const kept = current && keepHidden(current, editableFields, generated);
    if (checking && current?.status === 'idle') command.clear();
    const result = await command.submit({
      businessId: row.id,
      revision: row.revision,
      baseline: { ...write.baseline, effectiveDate },
      values,
      editableFields,
      patchOnly: entry === 'edit',
      context: kept || {
        entry,
        section: write.section ?? 'org',
        effectiveDate,
        ...(itemId && { itemId }),
      },
      send: async (sent) => {
        const { method, suffix } = route(entry, write.section, itemId && encodeURIComponent(itemId));
        const receipt = await api
          .request(path + suffix, { method, command: { ...sent, body: write.body(sent.body) } })
          .catch((error: unknown) => {
            const transfer = entry === 'transfer' || (entry === 'edit' && write.section === 'transfer');
            if (transfer && error instanceof ApiError && error.status === 412)
              throw new ApiError(409, 'REVISION_CONFLICT', 'refresh', error.message, { message: error.serverMessage });
            if (error instanceof ApiError && error.status === 409 && error.code !== 'REVISION_CONFLICT')
              preview.refresh();
            throw error;
          });
        return orgReceipt(receipt, row.id, sent.revision, itemId, entry);
      },
    });
    if (result.status === 'done') return done();
    if (result.status === 'conflict') await reread();
    if (result.error instanceof ApiError && result.error.status === 409) throw undefined;
    throw result.error;
  }
  const waiting = waitingForConflictRead(current, preview);
  const view = cancelRead.has(row) ? preview : { ...preview, data: undefined };
  const state = waiting ? undefined : conflictView(current, dateVisible, view);
  const confirm = () => {
    if (!state || state.readError) return;
    const verdict = state.command && unexecuted.get(state.command);
    if (!verdict) return command.confirm();
    if (state.latest && command.peek() === command.state) void command.recoverResult(async () => verdict);
  };
  const clear = () => {
    // DEC-1523：关闭调动编辑窗先作废回查，未知命令仍由内核锁定。
    const active = command.peek();
    if (active?.status === 'unknown' && active.context?.section === 'transfer' && active.context.entry === 'edit')
      cancelRead.get(row)?.(messages.failedRead);
    command.clear();
  };
  // 隐藏不等于撤销输入。提交键仍由当前可见且可编辑的字段决定。
  const settle = (fields: readonly string[]) => (generated ? undefined : command.settle([...fields, ...linkageInputs]));
  const status = current?.status ?? command.status;
  const recovery = { status, state, confirm, clear, conflictKeys, settle, checking };
  const form = { ...command, ...recovery, reload: reread, queryResult };
  return { form, save, readItem: (id: string) => readItem(api, path, id), notice: itemNotice(state) };
}

function itemNotice(state?: Submission) {
  const error = state?.error;
  const readError = state?.readError;
  if (state?.context?.section === 'transfer' && readError instanceof Error && readError.message === text.itemGone)
    return text.itemGone;
  const notice =
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    (state?.status === 'conflict' || rejectionMessage(error) !== error.serverMessage)
      ? error.serverMessage
      : undefined;
  return notice;
}

export async function readItem(
  api: ApiClient,
  path: string,
  itemId: string,
  publish?: (rows: OrgItem[], item?: OrgItem) => void,
  section: 'org' | 'position' | 'transfer' = 'org',
  cancelled?: Promise<never>,
) {
  const read = api.request<{ items: OrgItem[] }>(path + '/items/' + section);
  const { items } = await (cancelled ? Promise.race([read, cancelled]) : read);
  const item = items.find((row) => row.id === itemId);
  publish?.(items, item);
  if (!item) throw new Error(text.itemGone);
  return item;
}
// 改已有明细时连同该行最新内容一起重读，核对区按行字段比较；新增行只核对原单生效日。
async function latestOf(
  api: ApiClient,
  path: string,
  current: Submission | undefined,
  preview: PreviewRefresh,
  row: Detail,
  verify = false,
) {
  const context = current?.context;
  const readCommandId = current?.command?.id;
  const itemId = context?.entry === 'edit' && context.itemId;
  const section = partitionOf(context?.section);
  const cancelled = new Promise<never>((_, reject) => cancelRead.set(row, reject));
  const active = <T>(read: Promise<T>) => Promise.race([read, cancelled]);
  const latest = await active(api.request<Detail>(path));
  if (
    verify &&
    (latest.id !== row.id || !Number.isSafeInteger(latest.revision) || !current || latest.revision < current.revision)
  )
    throw new Error(messages.invalidReceipt);
  // 先提交明细加载态，再让命令槽发布可核对的版本。
  const publish = (items?: OrgItem[], item?: OrgItem) =>
    flushSync(() => {
      if (context && isDeactivationTransfer(current?.baseline)) {
        disclosed.set(
          context,
          retargetFields.filter((key) => item && Object.hasOwn(item, key)),
        );
      }
      preview.refresh(items, section, latest, verify && latest.revision === current?.revision);
    });
  const item =
    typeof itemId === 'string'
      ? itemValues(await readItem(api, path, itemId, publish, section, cancelled), section)
      : {};
  // 删除后允许行消失。等详情期间可能已切到别的分区，仍要重读原命令的调动列表。
  if (section === 'transfer' && context?.entry === 'delete' && (latest.sections.transfer?.count ?? 0) > 0) {
    const { items } = await active(api.request<{ items: OrgItem[] }>(path + '/items/transfer'));
    publish(items);
  } else if (typeof itemId !== 'string') publish();
  const values = { ...item, effectiveDate: latest.effectiveDate };
  const source = section === 'transfer' && context?.entry === 'edit' ? { readCommandId } : {};
  return { id: latest.id, revision: latest.revision, values, ...source };
}

// 版本冲突先于 reread 发布。等申请单与当前视图均重读结束，失败也要放出重读入口。
function waitingForConflictRead(state: Submission | undefined, preview: PreviewRefresh) {
  if (state?.status !== 'conflict') return false;
  return preview.loading || state.reading || (!state.latest && !state.readError);
}

// 生效日期属于原单，只补入核对区，不加入新建命令的可编辑字段。
function conflictView(state: Submission | undefined, dateVisible: boolean, preview: PreviewRefresh) {
  // 内核会沿用上次的 latest。旧命令的核对或回查快照不能用于本次展示和回填。
  if (state?.latest && 'readCommandId' in state.latest && state.latest.readCommandId !== state.command?.id)
    return { ...state, latest: undefined };
  if (state?.status !== 'conflict' || !state.latest) return state;
  // 详情和预览由两次请求读回，缺少本轮预览时沿用内核的读取失败提示与重读入口。
  if (!preview.data) return { ...state, readError: messages.failedRead };
  const latest = state.latest.values.effectiveDate;
  if (!dateVisible || !latest) {
    const hidden = { field: 'unverifiableDate', before: undefined, latest: undefined, mine: undefined };
    return { ...state, differences: [...(state.differences ?? []), hidden] };
  }
  const before = state.baseline.effectiveDate;
  if (!before || sameValue(before, latest)) return state;
  const date = { field: 'effectiveDate', before, latest, mine: undefined };
  return { ...state, differences: [...(state.differences ?? []), date] };
}
