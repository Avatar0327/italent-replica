import { flushSync } from 'react-dom';
import { useSearchParams } from 'react-router';
import { useLayoutEffect, useMemo, useState } from 'react';
import { ApiError, rejectionMessage, type ApiClient } from '../foundation/client.js';
import { useApiClient } from '../foundation/Session.js';
import { queryCommandResult } from '../foundation/forms/command-result.js';
import { messages } from '../foundation/forms/messages.js';
import { slotKey } from '../foundation/forms/slot.js';
import type { Submission } from '../foundation/forms/store.js';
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
  refresh(items?: OrgItem[], section?: string, latest?: Detail): void;
  loading: boolean;
}

const cancelRead = new WeakMap<Detail, (reason: string) => void>();
export function useEditorRow(row: Detail, editor: boolean, refresh: () => void) {
  const { state, clear } = useCommandForm(slotKey(detailPath(row.id) + '/org-items'), store);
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

// DEC-1594：只为当前生成行冲突记录读回的键。null 表示已确认行消失，重读失败不能撤销这个结论。
function useRetargetRead(state?: Submission) {
  const [read, setRead] = useState<{ commandId: string; keys: string[] | null }>();
  const disclosed = (row: object) => retargetFields.filter((key) => Object.hasOwn(row, key));
  function begin(current?: Submission) {
    if (current?.status !== 'conflict' || !isDeactivationTransfer(current.baseline) || !current.command) return;
    const commandId = current.command.id;
    setRead((previous) => (previous?.commandId === commandId && previous.keys === null ? previous : undefined));
    return (item?: OrgItem) => setRead({ commandId, keys: item ? disclosed(item) : null });
  }
  // 等待期间表单不展示冲突状态，但字段仍以命令里已确认的基线为准。
  function keys() {
    if (state?.status !== 'conflict' || !isDeactivationTransfer(state.baseline)) return;
    if (read && read.commandId === state.command?.id) return read.keys ?? [];
    return disclosed(state.baseline);
  }
  return { begin, conflictKeys: keys() };
}

export function useOrgCreate(row: Detail, refresh: () => void, preview: PreviewRefresh, dateVisible: boolean) {
  const api = useApiClient();
  const path = detailPath(row.id);
  const url = path + '/org-items';
  const command = useCommandForm(slotKey(url), store);
  const { begin, conflictKeys } = useRetargetRead(command.state);
  const reread = () => {
    const current = command.peek();
    return command.reread(() => latestOf(api, path, current, preview, row, begin(current)));
  };
  function done() {
    command.clear();
    refresh();
  }
  async function queryResult() {
    const result = await command.recoverResult((sent, state) =>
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
      }),
    );
    if (result?.status === 'done') done();
  }
  async function save(write: OrgWrite, values: Values, editableFields: string[]) {
    const { effectiveDate } = row;
    const { entry, itemId } = write;
    const result = await command.submit({
      businessId: row.id,
      revision: row.revision,
      baseline: { ...write.baseline, effectiveDate },
      values,
      editableFields,
      patchOnly: entry === 'edit',
      context: { entry, section: write.section ?? 'org', effectiveDate, ...(itemId && { itemId }) },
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
  const waiting = waitingForConflictRead(command.state, preview);
  const view = cancelRead.has(row) ? preview : { ...preview, data: undefined };
  const state = waiting ? undefined : conflictView(command.state, dateVisible, view);
  const confirm = () => state && !state.readError && command.confirm();
  const clear = () => {
    // DEC-1523：关闭调动编辑窗先作废回查，未知命令仍由内核锁定。
    if (state?.status === 'unknown' && state.context?.section === 'transfer' && state.context.entry === 'edit')
      cancelRead.get(row)?.(messages.failedRead);
    command.clear();
  };
  const form = { ...command, reload: reread, queryResult, state, confirm, clear, conflictKeys };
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
  onConflictItem?: (item?: OrgItem) => void,
) {
  const context = current?.context;
  const readCommandId = current?.command?.id;
  const itemId = context?.entry === 'edit' && context.itemId;
  const section = partitionOf(context?.section);
  const cancelled = new Promise<never>((_, reject) => cancelRead.set(row, reject));
  const active = <T>(read: Promise<T>) => Promise.race([read, cancelled]);
  const latest = await active(api.request<Detail>(path));
  // 先提交明细加载态，再让命令槽发布可核对的版本。
  const publish = (items?: OrgItem[], item?: OrgItem) =>
    flushSync(() => {
      onConflictItem?.(item);
      preview.refresh(items, section, latest);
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
