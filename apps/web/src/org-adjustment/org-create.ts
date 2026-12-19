import { ApiError, rejectionMessage } from '../foundation/client.js';
import { useApiClient } from '../foundation/Session.js';
import { queryCommandResult } from '../foundation/forms/command-result.js';
import { messages } from '../foundation/forms/messages.js';
import { slotKey } from '../foundation/forms/slot.js';
import type { Submission } from '../foundation/forms/store.js';
import { useCommandForm } from '../foundation/forms/useCommandForm.js';
import { sameValue, type Values } from '../foundation/forms/values.js';
import { store } from './commands.js';
import { collection, orgBody, orgReceipt, type Entry, detailPath, type Detail, type PreviewNode } from './model.js';

interface PreviewRefresh {
  refresh(): void;
  loading: boolean;
}

export function useOrgCreate(row: Detail, refresh: () => void, preview: PreviewRefresh, dateVisible: boolean) {
  const api = useApiClient();
  const path = detailPath(row.id);
  const url = path + '/org-items';
  const command = useCommandForm(slotKey(url), store);
  const read = () => api.request<Detail>(path);
  const reread = () =>
    command.reread(async () => {
      const latest = await read();
      return { id: latest.id, revision: latest.revision, values: { effectiveDate: latest.effectiveDate } };
    });
  function reload() {
    preview.refresh();
    return reread();
  }
  function done() {
    command.clear();
    refresh();
  }
  async function queryResult() {
    const result = await command.recoverResult((sent, state) =>
      queryCommandResult(api, sent.id, async (summary) => {
        // 路由 4 返回 adjustmentId，通用摘要只提取 id，因此按原命令和原单版本核对。
        if (
          state.businessId !== row.id ||
          (summary.commandType !== null && summary.commandType !== `POST ${collection}/:id/org-items`) ||
          (summary.businessId !== null && summary.businessId !== row.id) ||
          summary.revision === null ||
          sent.revision === undefined ||
          summary.revision <= sent.revision
        )
          throw new Error(messages.invalidReceipt);
        const latest = await read();
        if (latest.id !== row.id || !Number.isSafeInteger(latest.revision) || latest.revision < summary.revision)
          throw new Error(messages.invalidReceipt);
        return latest.id;
      }),
    );
    if (result?.status === 'done') done();
  }
  async function save(entry: Entry, node: PreviewNode, values: Values, editableFields: string[]) {
    const effectiveDate = command.state?.latest?.values.effectiveDate ?? row.effectiveDate;
    const result = await command.submit({
      businessId: row.id,
      revision: row.revision,
      baseline: { effectiveDate },
      values,
      editableFields,
      context: { entry, effectiveDate },
      send: async (sent) => {
        const { parentKey: _, ...fields } = sent.body;
        const body = orgBody(entry, node, fields);
        const receipt = await api
          .request(url, { method: 'POST', command: { ...sent, body } })
          .catch((error: unknown) => {
            if (error instanceof ApiError && error.status === 409) preview.refresh();
            throw error;
          });
        return orgReceipt(receipt, row.id, sent.revision);
      },
    });
    if (result.status === 'done') return done();
    if (result.status === 'conflict') await reread();
    if (result.error instanceof ApiError && result.error.status === 409) throw undefined;
    throw result.error;
  }
  const error = command.state?.error;
  // 409 等范围树重读结束，再由内核状态区展示冲突并允许核对。
  const waiting = preview.loading && error instanceof ApiError && error.status === 409;
  const state = waiting ? undefined : withDateDiff(command.state, dateVisible);
  const form = { ...command, reload, queryResult, state };
  const notice =
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    (command.status === 'conflict' || rejectionMessage(error) !== error.serverMessage)
      ? error.serverMessage
      : undefined;
  return { form, save, notice: waiting ? undefined : notice };
}

// 生效日期属于原单，只补入核对区，不加入新建命令的可编辑字段。
function withDateDiff(state: Submission | undefined, dateVisible: boolean) {
  if (state?.status !== 'conflict' || !state.latest) return state;
  if (!dateVisible) {
    const hidden = { field: 'unverifiableDate', before: undefined, latest: undefined, mine: undefined };
    return { ...state, differences: [...(state.differences ?? []), hidden] };
  }
  const before = state.baseline.effectiveDate;
  const latest = state.latest.values.effectiveDate;
  if (!before || !latest || sameValue(before, latest)) return state;
  const date = { field: 'effectiveDate', before, latest, mine: undefined };
  return { ...state, differences: [...(state.differences ?? []), date] };
}
