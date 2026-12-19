// F-651C：未发起员工的单个发起（POST /plans）与批量发起（POST /plans/start-batch）。
// 按钮只看服务端行动作 availableActions（start / startBatch），前端不自判权限。两种发起都走 F-147 批量内核，
// 恢复槽按任职周期钉在集合路径下：同一员工的单个与批量互锁，结果未知时关闭重开仍只读，不换命令 ID 重发。
import { Button, Modal, Table, Tooltip, type TableColumnType } from 'antd';
import { useEffect, useRef, useState, useSyncExternalStore, type Key } from 'react';
import { ApiError, rejectionMessage, type ApiClient, type Command } from '../foundation/client.js';
import { CommandStatus } from '../foundation/forms/CommandStatus.js';
import { queryCommandResult } from '../foundation/forms/command-result.js';
import { messages as kernel } from '../foundation/forms/messages.js';
import { sharedRecovery } from '../foundation/forms/recovery.js';
import { createFormStore, isLocked, type Submission, type Values } from '../foundation/forms/store.js';
import { useBatchCommand } from '../foundation/forms/useCommandForm.js';
import { ui } from '../foundation/messages.js';
import { useApiClient, useSession } from '../foundation/Session.js';
import { m } from './messages.js';

const plans = '/api/tenant/onboarding/integration/plans';
const s = m.start;
const START_LIMIT = 100;
// 模块级：切走视图再回来，结果未知的发起仍锁定。F-737：接共用恢复记录，整页刷新后仍按原命令 ID 查询结果；
// DEC-955 只禁调动 / 审批，浏览器没有 Web Locks 时与组织调整一样退回无锁读写。
const recovery = sharedRecovery('integration-start', { requireLocks: false });
const store = createFormStore({ recovery });
// 迟到落定的认领者（useLanding）：返回是否接手。
const late = new Set<(state: Submission, receipts?: Receipt[]) => boolean>();
// 本页已落定的命令（r2 P2-1b）：共用记录的删除可能在 Web Lock 后排队，关窗清掉内存条目后也不再算待确认。
// 按“租户 + 身份 + 命令 ID”记（r3 P2-1b）：同页换租户或换身份后，别的会话里同 ID 的待确认记录照常计入。
const landed = new Set<string>();
/** 本租户、本身份的共用恢复记录条目键前缀（键以 [租户, 身份] 开头），也作落定记录的会话前缀。 */
const ownOf = ({ tenantId, identityKey }: { tenantId: string; identityKey: string }) =>
  `${JSON.stringify([tenantId, identityKey]).slice(0, -1)},`;
/** 命令的请求值：提交时另存一份在上下文里（随恢复记录保存），刷新后载入的命令没有请求体，取上下文（F-737）。 */
const asked = (state: Submission): Values => state.context ?? state.values;
/** 命令类型取它自己的请求值：批量带 targets，单个带 staffId；别页恢复来的没有请求值，类型不明。 */
function kind(values: Values) {
  if (Array.isArray(values.targets)) return 'batch';
  if ('staffId' in values) return 'single';
}
/** 命令涉及的周期：批量取 targets，单个取 staffId（即所选周期）。 */
function targetsOf(values: Values): string[] {
  if (Array.isArray(values.targets)) return (values.targets as { id: string }[]).map((target) => target.id);
  return typeof values.staffId === 'string' ? [values.staffId] : [];
}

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
    const active = item?.status === 'active' && revised(item.revision, 0) && text(item.code);
    const valid = failed ? typeof item.code === 'string' : active;
    if (!known || typeof item.status !== 'string' || !valid) throw new Error(kernel.invalidReceipt);
    seen.add(item.id!);
  }
  return items as Receipt[];
}
function outcome(receipt: Receipt) {
  if (receipt.status !== 'failed') return receipt.code ? s.mentorUnavailable : s.started;
  return s.codes[receipt.code!] ?? s.failed(receipt.code!);
}

/**
 * F-734：批量发起的成功摘要带逐条 items（与直接响应同形状，已按当前权限重滤），命令目标与本弹窗所选一致时逐条显示；
 * 没有 items（单个发起）只给摘要文案。items 不合形状、目标集合与所选不一致按无效回执处理，命令锁照旧。
 */
async function query(api: ApiClient, form: ReturnType<typeof useBatchCommand>, ids: readonly string[]) {
  let handed: Receipt[] | undefined;
  const state = await form.recoverResult((sent, held) =>
    queryCommandResult(api, sent.id, async (summary) => {
      if (!('items' in summary)) return undefined;
      const targets = targetsOf(asked(held));
      const items = batch(summary, targets);
      // r1 P2-2：原命令目标与本弹窗所选不一致（部分重叠、批量转单个）不能确认，锁与记录留给待确认入口按原批次查。
      if (targets.length !== ids.length || !targets.every((id) => ids.includes(id)))
        throw new Error(kernel.invalidReceipt);
      handed = items;
      return undefined;
    }),
  );
  return [state, handed] as const;
}

type DialogProps = { rows: readonly Startable[]; batch: boolean; pending?: boolean; close(): void; done(): void };
function StartDialog(props: DialogProps) {
  const { rows, done } = props;
  const api = useApiClient();
  const ids = rows.map((row) => row.cycleId);
  const form = useBatchCommand(plans, ids, store);
  const [receipts, setReceipts] = useState<Receipt[]>();
  const parsed = useRef<Receipt[]>(undefined);
  // 只看本弹窗里落定的结果：上次关窗后才到的旧结果不挡这次发起（提交前由内核清掉）。
  // settled 记落定的命令（回查时可能是锁着这些槽的另一条命令）；gone 一经出现就不再显示人员、不能再提交。
  // 提交被拒由 Settled 提示，回查被拒（unknown）才出无权限提示（r5 P2-9）；gone.denied 记本弹窗出现过回查被拒，
  // 之后再落定的拒绝由 Settled 另外显示、不收起它，先后顺序不同结果一致（F-732）；无权限提示只看 gone.denied，
  // 不随占槽命令在途或落定成功收起（r1 P2-2）。
  const [settled, setSettled] = useState<Submission>();
  const [gone, setGone] = useState<{ denied: boolean }>();
  // 提交或结果查询在途不让关窗：回执与结局都只落在发出它的这个弹窗里，关了重开不会对不上（r1 P2-4、r2 P2-3a）。
  const [sending, setSending] = useState(false);
  const sendingNow = useRef(false);
  const busy = sending || form.busy || !!form.state?.reading;
  const close = () => {
    if (busy) return;
    if (!form.locked) form.clear();
    props.close();
  };
  // 按命令实际落定的状态（submit / recoverResult 的返回值）判断，不读本入口的空条目（r1 P2-3）。
  // 发起或回查被拒 403 / 404：弹窗留着提示，不静默关窗，但清掉人员、不能再提交；回查被拒时命令锁照旧（F-120）。
  // 完成或被拒都按当前授权重读列表与计数并清空勾选（DEC-1278 撤权清屏）；返回值即要不要清屏重读。
  const end = (state?: Submission, handed?: Receipt[]) => {
    if (handed) setReceipts(handed);
    const error = state?.status === 'rejected' ? state.error : state?.readError;
    const refused = error instanceof ApiError && [403, 404].includes(error.status);
    // 回查确认的是另一条命令（未执行 / 失败）：提示照原命令的终态给出，旧选择作废，须重新核对后显式发起（r2 P2-3b）。
    // 单个甲与批量 [甲] 共用条目，还要核对原命令与本入口的类型（r3 P2-3b）。本入口自己的被拒照旧保留输入，可改正重提。
    const here = props.batch ? 'batch' : 'single';
    const foreign = state?.status === 'rejected' && (form.peek() !== state || kind(asked(state)) !== here);
    if (state?.status === 'done' || foreign) setSettled(state);
    if (refused) setGone((was) => ({ denied: !!was?.denied || state?.status === 'unknown' }));
    return state?.status === 'done' || foreign || refused;
  };
  const settle = useLanding(form, ids, end, done);
  const send = async (command: Command<Values>) => {
    const path = props.batch ? `${plans}/start-batch` : plans;
    const raw = await api.request<unknown>(path, { method: 'POST', command });
    parsed.current = props.batch ? batch(raw, ids) : single(raw, command, ids[0]!);
    setReceipts(parsed.current);
    return { id: command.id };
  };
  const submit = async () => {
    if (sendingNow.current || form.locked) return;
    sendingNow.current = true;
    setSending(true);
    try {
      if (form.status === 'rejected' || form.status === 'done') form.clear();
      const targets = rows.map((row) => ({ id: row.cycleId, revision: row.revision! }));
      const values: Values = props.batch ? { targets } : { staffId: ids[0]! };
      parsed.current = undefined;
      // 恢复记录只存命令类型与目标周期 ID（r1 P3-2），不存员工版本等请求字段。
      const context = props.batch ? { targets: ids.map((id) => ({ id })) } : values;
      const input = { values, baseline: {}, editableFields: Object.keys(values), revision: 0, context };
      const state = await form.submit({ ...input, send });
      settle(state, parsed.current);
    } finally {
      sendingNow.current = false;
      setSending(false);
    }
  };
  const queryResult = async () => settle(...(await query(api, form, ids)));
  const footer = [
    <Button key="close" disabled={busy} onClick={close}>
      {s.close}
    </Button>,
    !gone && !settled && !props.pending && (
      <Button key="confirm" type="primary" disabled={form.locked} onClick={() => void submit()}>
        {s.confirm}
      </Button>
    ),
  ];
  return (
    <Modal open title={s.title} onCancel={close} closable={!busy} maskClosable={false} footer={footer}>
      {/* 回执、落定提示出来后不再列所选人员：后端滤掉的人不留姓名（r1 P2-1），回查落定的也可能是别的命令。 */}
      {!gone && !settled && !receipts && (
        <p>
          {s.selected(rows.length)}
          {rows.flatMap((row) => row.employeeName ?? row.employeeCode ?? []).join('、')}
        </p>
      )}
      <CommandStatus submission={{ ...form, queryResult }} />
      {gone?.denied && <p role="alert">{ui.denied}</p>}
      {settled && (!receipts || gone) && <Settled state={settled} shown={form.state} rows={gone ? undefined : rows} />}
      {receipts && !gone && <Receipts rows={rows} receipts={receipts} />}
    </Modal>
  );
}

/**
 * 迟到落定（r3 P2-7）：发出命令的弹窗随换视图卸载后，结果交给重开后锁在同一条命令上、或勾选里含该命令人员的弹窗，
 * 由它显示终态并清屏；没有这样的弹窗时只按落定状态清屏重读。end 处理本弹窗的显示，返回要不要清屏重读。
 */
function useLanding(
  form: ReturnType<typeof useBatchCommand>,
  ids: readonly string[],
  end: (state?: Submission, receipts?: Receipt[]) => boolean,
  done: () => void,
) {
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  const own = ownOf(useSession());
  // 本弹窗打开期间看到在途（提交或查询）的占槽命令就记下，迟到落定时由发出它的已卸载弹窗转交过来。
  const inflight = form.busy || form.state?.reading ? form.state?.command?.id : undefined;
  const [held, setHeld] = useState<string>();
  if (inflight && inflight !== held) setHeld(inflight);
  // 不写依赖：end、done 每次渲染都是新的，认领者随渲染换成最新的那份（卸载时清掉）。
  useEffect(() => {
    const take = (state: Submission, receipts?: Receipt[]) => {
      const targets = targetsOf(asked(state));
      const mine = !!held && state.command?.id === held;
      // 内核只认重开勾选里第一条占槽命令：落定命令涉及本弹窗的人员，同样作废这次选择（r4 P2-7a）。
      if (!mine && !targets.some((id) => ids.includes(id))) return false;
      // 同一命令、同一目标集合才转交直接响应的逐条回执（r4 P2-7b）；只取得查询摘要时仍用摘要文案。
      const same = mine && targets.length === ids.length && targets.every((id) => ids.includes(id));
      if (end(state, same ? receipts : undefined)) done();
      return true;
    };
    late.add(take);
    return () => void late.delete(take);
  });
  return (state?: Submission, receipts?: Receipt[]) => {
    if (state?.command && !isLocked(state)) landed.add(own + state.command.id);
    const taken = !live.current && !!state && [...late].some((take) => take(state, receipts));
    if (!taken && end(state, receipts)) done();
  };
}

/** 回查落定的结局；命令类型取它自己的请求值（批量带 targets），不看本弹窗是单个还是批量。
 * 不给 rows（已清屏）时成功只出匿名提示，不从开窗时的人员里重新点名（r1 P2-1）。 */
function Settled({ state, shown, rows }: { state: Submission; shown?: Submission; rows?: readonly Startable[] }) {
  // 落定的拒绝正是内核当前状态时（单个甲与批量 [甲] 共用条目），CommandStatus 已提示，不重复出（r4 P2-8）。
  if (state.status === 'rejected' && shown?.status === 'rejected' && shown.command?.id === state.command?.id)
    return null;
  if (state.status === 'rejected') return <p role="alert">{rejectionMessage(state.error)}</p>;
  if (Array.isArray(asked(state).targets)) return <p role="status">{s.batchSettled}</p>;
  return <p role="status">{rows ? confirmedText(asked(state), rows) : s.confirmed([], 0)}</p>;
}
/**
 * 单个命令落定成功（F-733）：点名本弹窗人员里属于该命令目标的人，姓名或工号同 Receipts；不在本弹窗所选里的目标
 * 只给匿名人数，不为取姓名另发请求。现有入口认领时目标总与勾选重叠，匿名分支是防御，按函数验。
 */
export function confirmedText(values: Values, rows: readonly NotStarted[]) {
  const targets = targetsOf(values);
  const named = rows.filter((row) => !!row.cycleId && targets.includes(row.cycleId));
  const names = named.map((row) => row.employeeName ?? row.employeeCode).filter((name): name is string => !!name);
  return s.confirmed(names, targets.length - named.length);
}

/** 逐条回执按所选人员排列；后端滤掉的目标（无权、已不可发起）只给匿名人数，不显示其姓名、工号。 */
function Receipts({ rows, receipts }: { rows: readonly Startable[]; receipts: readonly Receipt[] }) {
  const returned = rows.filter((row) => receipts.some((item) => item.id === row.cycleId));
  const missing = rows.length - returned.length;
  if (!rows.some((row) => row.employeeName ?? row.employeeCode)) return <Tally receipts={receipts} missing={missing} />;
  return (
    <>
      <Table<Startable>
        size="small"
        rowKey="cycleId"
        pagination={false}
        dataSource={returned}
        columns={[
          { key: 'person', title: s.person, render: (_, row) => row.employeeName ?? row.employeeCode },
          {
            key: 'result',
            title: s.result,
            render: (_, row) => outcome(receipts.find((item) => item.id === row.cycleId)!),
          },
        ]}
      />
      {missing > 0 && <p role="status">{s.missing(missing)}</p>}
    </>
  );
}

/** 待确认入口打开的弹窗没有人员（r1 P2-1）：逐条结果按结局文案计人数，不出姓名、工号。 */
function Tally({ receipts, missing }: { receipts: readonly Receipt[]; missing: number }) {
  const counts = new Map<string, number>();
  for (const item of receipts) counts.set(outcome(item), (counts.get(outcome(item)) ?? 0) + 1);
  const tally = [...counts].map(([label, count]) => s.tally(label, count)).join('；');
  return <p role="status">{missing > 0 ? `${tally}；${s.missing(missing)}` : tally}</p>;
}

/**
 * r1 P2-1：本租户、本身份下未确认的发起命令（共用恢复记录的条目键以 [租户, 身份] 开头）。发起全部成功后未发起列表
 * 已排除这些人，刷新后靠它找回原命令；只有周期 ID，没有人员。已在本页落定、记录尚未删完的不算。
 */
function usePending(): { rows: Startable[]; batch: boolean }[] {
  const own = ownOf(useSession());
  const open = (key: string) => key.startsWith(own) && (!store.get(key) || isLocked(store.get(key)));
  const live = (it: { key: string; commandId: string }) => open(it.key) && !landed.has(own + it.commandId);
  const read = () => JSON.stringify((recovery.load() ?? []).filter(live).map((it) => it.context ?? {}));
  const pending = JSON.parse(useSyncExternalStore(store.subscribe, read)) as Values[];
  const rows = (values: Values) => targetsOf(values).map((cycleId) => ({ cycleId }));
  return pending.map((values) => ({ rows: rows(values), batch: kind(values) === 'batch' }));
}

const none = { keys: [] as Key[], rows: [] as NotStarted[] };
/**
 * 未发起视图的发起入口：行内“发起融入计划”看 start，勾选批量看 startBatch（都取服务端 availableActions）。
 * done 由页面重读列表与计数；换视图时页面调 reset 清掉勾选与弹窗。
 */
export function useStart(done: () => void) {
  const [selected, setSelected] = useState(none);
  const [starting, setStarting] = useState<Omit<DialogProps, 'close' | 'done'>>();
  const blocked = batchBlock(selected.rows);
  const pending = usePending();
  // 页面级（任何视图）的待确认入口，不依赖未发起列表的候选行：复刻增强，原站无此入口（DEC-1345）。
  // 只查原命令的结果，不能发起：原命令被拒后弹窗也不出“确定”，不对没列出的人员另起命令。
  // 每条待确认命令各有入口、各按原命令回查（r2 P2-1a）：某条一直查不到，不挡其他条；多于一条时按序号区分。
  const banner = pending[0] && (
    <p role="status">
      {s.pending(pending.length)}
      {pending.map((each, i) => (
        <Button key={i} type="link" onClick={() => setStarting({ ...each, pending: true })}>
          {s.open}
          {pending.length > 1 && i + 1}
        </Button>
      ))}
    </p>
  );
  // 操作列只在本页有可单个发起的行时出（列表按 when 判断），勾选另按 canBatch，二者互不带出（r1 P2-6）。
  const column: TableColumnType<NotStarted> = {
    title: s.operation,
    key: 'start',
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
  const reset = () => {
    setSelected(none);
    setStarting(undefined);
  };
  return {
    action: { column, when: canStart },
    selection: {
      keys: selected.keys,
      onChange: (keys: Key[], rows: NotStarted[]) => setSelected({ keys, rows }),
      actions,
    },
    dialog: (
      <>
        {banner}
        {starting && <StartDialog {...starting} close={() => setStarting(undefined)} done={started} />}
      </>
    ),
    /** 换视图（含浏览器后退）：勾选与发起弹窗一起收起，未确认命令仍锁在模块级存储里（r2 P2-5b）。 */
    reset,
    /** 列表被拒 403：整页清屏，连同弹窗与其中的人员、回执一起收起（DEC-1278）。 */
    deny: reset,
  };
}
