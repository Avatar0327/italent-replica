// F-651C：未发起员工的单个发起（POST /plans）与批量发起（POST /plans/start-batch）。
// 按钮只看服务端行动作 availableActions（start / startBatch），前端不自判权限。两种发起都走 F-147 批量内核，
// 恢复槽按任职周期钉在集合路径下：同一员工的单个与批量互锁，结果未知时关闭重开仍只读，不换命令 ID 重发。
import { Button, Modal, Table, Tooltip, type TableColumnType } from 'antd';
import { useRef, useState, type Key } from 'react';
import { ApiError, type Command } from '../foundation/client.js';
import { CommandStatus } from '../foundation/forms/CommandStatus.js';
import { queryCommandResult } from '../foundation/forms/command-result.js';
import { messages as kernel } from '../foundation/forms/messages.js';
import { createFormStore, type Values } from '../foundation/forms/store.js';
import { useBatchCommand } from '../foundation/forms/useCommandForm.js';
import { useApiClient } from '../foundation/Session.js';
import { m } from './messages.js';

const plans = '/api/tenant/onboarding/integration/plans';
const s = m.start;
const START_LIMIT = 100;
// 模块级：切走视图再回来，结果未知的发起仍锁定。
const store = createFormStore();

/** GET /views/not-started 的行（NOT_STARTED_ROW 投影）；revision 是员工版本，只在可批量发起时返回。 */
export interface NotStarted {
  cycleId?: string;
  employeeName?: string;
  employeeCode?: string | null;
  startOn?: string;
  availableActions?: string[];
  revision?: number;
}
export type Startable = NotStarted & { cycleId: string };
export const canStart = (row: NotStarted): row is Startable =>
  !!row.cycleId && !!row.availableActions?.includes('start');
export const canBatch = (row: NotStarted): row is Startable =>
  !!row.cycleId && Number.isSafeInteger(row.revision) && !!row.availableActions?.includes('startBatch');
/** 勾选不能批量发起的原因；可以发起时返回 undefined（后端上限 100 条）。 */
function batchBlock(rows: readonly NotStarted[]) {
  if (rows.length > START_LIMIT) return s.tooMany(START_LIMIT);
  if (!rows.every(canBatch)) return s.notBatchable;
}

interface Receipt {
  id: string;
  status: string;
  revision?: number;
  code?: string;
}
const revised = (value: unknown, after: number) => Number.isSafeInteger(value) && (value as number) > after;
const text = (value: unknown) => value === undefined || typeof value === 'string';
/** 单个发起回执 { id: 计划, revision, status, code? }：计划是新建的，版本须大于提交时的 0。 */
function single(raw: unknown, command: Command<Values>, cycleId: string): Receipt[] {
  const receipt = raw as Partial<Receipt> | null;
  if (typeof receipt?.id !== 'string' || typeof receipt.status !== 'string' || !text(receipt.code))
    throw new Error(kernel.invalidReceipt);
  if (!revised(receipt.revision, command.revision ?? 0)) throw new Error(kernel.invalidReceipt);
  return [{ ...(receipt as Receipt), id: cycleId }];
}
/** 批量回执 { items: [{ id: 周期, status, revision?, code? }] }：无权 / 不可发起的目标由后端滤掉，不在 items 里。 */
function batch(raw: unknown, ids: readonly string[]): Receipt[] {
  const items = (raw as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw new Error(kernel.invalidReceipt);
  const seen = new Set<string>();
  for (const item of items as Partial<Receipt>[]) {
    const known = typeof item?.id === 'string' && ids.includes(item.id) && !seen.has(item.id);
    const failed = item?.status === 'failed';
    const valid = failed ? typeof item.code === 'string' : revised(item?.revision, 0) && text(item?.code);
    if (!known || typeof item.status !== 'string' || !valid) throw new Error(kernel.invalidReceipt);
    seen.add(item.id!);
  }
  return items as Receipt[];
}
function outcome(receipt: Receipt | undefined) {
  if (!receipt) return s.missing;
  if (receipt.status !== 'failed') return receipt.code ? s.mentorUnavailable : s.started;
  return s.codes[receipt.code!] ?? s.failed(receipt.code!);
}

function StartDialog(props: { rows: readonly Startable[]; batch: boolean; close(): void; done(): void }) {
  const { rows, done } = props;
  const api = useApiClient();
  const ids = rows.map((row) => row.cycleId);
  const form = useBatchCommand(plans, ids, store);
  const [receipts, setReceipts] = useState<Receipt[]>();
  // 只看本弹窗里落定的结果：上次关窗后才到的旧结果不挡这次发起（提交前由内核清掉）。
  const [ended, setEnded] = useState<'done' | 'gone'>();
  const sending = useRef(false);
  const close = () => {
    if (!form.locked) form.clear();
    props.close();
  };
  // 无权 / 对象已不存在（gone）：弹窗留着拒绝提示，不静默关窗，但清掉所选人员、不能再提交；
  // 完成或 gone 都按当前授权重读列表与计数（DEC-1278 撤权清屏）。
  const settle = () => {
    const state = form.peek();
    const error = state?.status === 'rejected' ? state.error : undefined;
    const gone = error instanceof ApiError && [403, 404].includes(error.status);
    if (gone || state?.status === 'done') {
      setEnded(gone ? 'gone' : 'done');
      done();
    }
  };
  const send = async (command: Command<Values>) => {
    const path = props.batch ? `${plans}/start-batch` : plans;
    const raw = await api.request<unknown>(path, { method: 'POST', command });
    setReceipts(props.batch ? batch(raw, ids) : single(raw, command, ids[0]!));
    return { id: command.id };
  };
  const submit = async () => {
    if (sending.current || form.locked) return;
    sending.current = true;
    try {
      if (form.status === 'rejected' || form.status === 'done') form.clear();
      const targets = rows.map((row) => ({ id: row.cycleId, revision: row.revision! }));
      const values: Values = props.batch ? { targets } : { staffId: ids[0]! };
      await form.submit({ values, baseline: {}, editableFields: Object.keys(values), revision: 0, send });
      settle();
    } finally {
      sending.current = false;
    }
  };
  const queryResult = async () => {
    await form.recoverResult((sent) => queryCommandResult(api, sent.id, async () => undefined));
    settle();
  };
  const footer = [
    <Button key="close" onClick={close}>
      {s.close}
    </Button>,
    !ended && (
      <Button key="confirm" type="primary" disabled={form.locked} onClick={() => void submit()}>
        {s.confirm}
      </Button>
    ),
  ];
  return (
    <Modal open title={s.title} onCancel={close} maskClosable={false} footer={footer}>
      {ended !== 'gone' && (
        <p>
          {s.selected(rows.length)}
          {rows.map((row) => row.employeeName ?? row.employeeCode).join('、')}
        </p>
      )}
      <CommandStatus submission={{ ...form, queryResult }} />
      {ended === 'done' && !receipts && <p role="status">{s.confirmed}</p>}
      {receipts && <Receipts rows={rows} receipts={receipts} />}
    </Modal>
  );
}

/** 逐条回执按所选人员排列：后端滤掉的目标（无权、已不可发起）也列出来，不静默丢掉。 */
function Receipts({ rows, receipts }: { rows: readonly Startable[]; receipts: readonly Receipt[] }) {
  return (
    <Table<Startable>
      size="small"
      rowKey="cycleId"
      pagination={false}
      dataSource={[...rows]}
      columns={[
        { key: 'person', title: s.person, render: (_, row) => row.employeeName ?? row.employeeCode },
        {
          key: 'result',
          title: s.result,
          render: (_, row) => outcome(receipts.find((item) => item.id === row.cycleId)),
        },
      ]}
    />
  );
}

const none = { keys: [] as Key[], rows: [] as NotStarted[] };
/**
 * 未发起视图的发起入口：行内“发起融入计划”看 start，勾选批量看 startBatch（都取服务端 availableActions）。
 * done 由页面重读列表与计数；换视图时页面调 reset 清掉勾选。
 */
export function useStart(done: () => void) {
  const [selected, setSelected] = useState(none);
  const [starting, setStarting] = useState<{ rows: Startable[]; batch: boolean }>();
  const blocked = batchBlock(selected.rows);
  const column: TableColumnType<NotStarted> = {
    title: s.operation,
    dataIndex: 'availableActions',
    render: (_, row) =>
      canStart(row) && (
        <Button type="link" onClick={() => setStarting({ rows: [row], batch: false })}>
          {s.action}
        </Button>
      ),
  };
  const actions = (
    <Tooltip title={blocked}>
      <Button disabled={!!blocked} onClick={() => setStarting({ rows: selected.rows.filter(canBatch), batch: true })}>
        {s.batch}
      </Button>
    </Tooltip>
  );
  const started = () => {
    setSelected(none);
    done();
  };
  return {
    column,
    selection: {
      keys: selected.keys,
      onChange: (keys: Key[], rows: NotStarted[]) => setSelected({ keys, rows }),
      actions,
    },
    dialog: starting && <StartDialog {...starting} close={() => setStarting(undefined)} done={started} />,
    reset: () => setSelected(none),
  };
}
