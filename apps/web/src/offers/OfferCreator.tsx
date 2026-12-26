import { OFFER_FIELDS, OFFER_SOURCES, offerRequiredFields } from '@italent/domain';
import { Radio, message } from 'antd';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { FormOverlay } from '../foundation/FormOverlay.js';
import { PageState } from '../foundation/PageState.js';
import { usePermissions } from '../foundation/Permissions.js';
import { useApiClient } from '../foundation/Session.js';
import { useConflictCommand, type Sending } from '../foundation/forms/ConflictCommands.js';
import { queryCommandResult, type CommandResult } from '../foundation/forms/command-result.js';
import { messages } from '../foundation/forms/messages.js';
import { offerField, offerRefPaths } from './OfferEditor.js';
import { m as refText } from '../contracts/messages.js';
import { CampusSelect } from './campus-select.js';
import { CandidateSelect, readCandidates } from './candidates.js';
import { m, offerForm as t, readEnums } from './messages.js';
import { apiRoot, errorKind, object, type OfferRow } from './model.js';

/** 三个新建入口（DEC-527③）；校招生提前实习的校招 Offer 候选来自 F-728 接口（F-729）。 */
export type Entry = 'offer' | 'intern' | 'campus_early_intern';
const CREATE = `POST ${apiRoot}`;
// 原站两个实习入口的表单标题都是“新建实习Offer”（R2e3 截图 21、23）。
const titles: Record<Entry, string> = { offer: m.newOffer, intern: m.newIntern, campus_early_intern: m.newIntern };

/**
 * 新建门槛：对象新建操作 + 列表新建按钮 + 入口字段（后端按载荷键逐个判字段编辑权，entry 恒在载荷里）；
 * 每个入口还须能编辑本类型全部必填字段（后端按类型判必填，缺一项必然 400），两个入口各判各的。
 */
export function useCreateAccess(): Record<Entry, boolean> {
  const p = usePermissions(object);
  const base = !!p.snapshot.objects[object]?.dataOperations.create && p.can('create', 'list');
  const ready = (type: 'intern' | null) =>
    base && ['entry', ...offerRequiredFields(type)].every((name) => p.field(name).editable);
  // 校招生提前实习与新建实习生同一准入（F-729）；候选接口另判 campusOfferId 等，拒绝时下拉处提示入口不可用。
  return { offer: ready(null), intern: ready('intern'), campus_early_intern: ready('intern') };
}

/** handOff：打开新建前让编辑实例让位，之后编辑的迟到回查拒权只隔离原单，不整页清掉新建草稿（P2-4）。 */
export function useOfferCreator(refresh: () => void, handOff: () => void, notice?: ReactNode) {
  const [entry, setEntry] = useState<Entry>();
  const [denied, deny] = useState(false);
  // 实例令牌：每次打开发一个，关闭即作废。关闭后迟到的回查只处理它自己的命令，不关闭、不拒权后开的表单（P2-4）。
  const live = useRef(0);
  // 当前打开实例锁定的命令：同一命令关闭重开后，原查询的迟到成功 / 拒权由重开的抽屉接住（r3a P2-4）。
  const held = useRef<string>(undefined);
  // 回查确认失败 / 未执行的命令：草稿来自它们时保存前核部门，跟命令走，抽屉关了又开也不丢（r3a P2-3(c)）。
  const failed = useRef(new Set<string>()).current;
  const open = (next: Entry) => {
    handOff();
    live.current++;
    setEntry(next);
  };
  const bind = (instance: number) => {
    const mine = (command?: string) => live.current === instance || (!!command && held.current === command);
    return {
      close(saved?: boolean, command?: string) {
        if (mine(command)) {
          live.current++;
          held.current = undefined;
          setEntry(undefined);
        }
        if (saved) refresh();
      },
      deny: (command?: string) => mine(command) && deny(true),
      hold: (command?: string) => void (live.current === instance && (held.current = command)),
      failed,
      notice,
    };
  };
  const reset = () => {
    deny(false);
    setEntry(undefined);
    refresh();
  };
  // 403 不留半截表单：整页拒权，回执与草稿都不再显示（与 a1 编辑同一出口）。
  const blocked = denied && <PageState kind="forbidden" refresh={reset} retry={reset} />;
  const form = entry && !denied && <OfferCreator key={live.current} entry={entry} {...bind(live.current)} />;
  // 列表明确拒权 / 登录失效时作废本实例（r4 P2-7①）：之后的重试不再挂回旧表单；未确认命令仍由内核锁着。
  return { open, form, blocked, dismiss: () => bind(live.current).close() };
}

type Pass = (command?: string) => void;
type Props = { entry: Entry; close(saved?: boolean, c?: string): void; deny: Pass; hold: Pass; failed: Set<string> };
function OfferCreator({ entry, close, deny, hold, failed, notice }: Props & { notice?: ReactNode }) {
  const api = useApiClient();
  const p = usePermissions(object);
  const saved = useRef(false);
  // 取消即作废：部门核验在途时关闭抽屉，核验返回后不再提交（r3a P2-6）。
  const open = useRef(true);
  useEffect(() => ((open.current = true), () => void (open.current = false)), []);
  // 两个入口共用集合恢复槽与同一 action：结果未知时换入口重开仍锁定，只给查询入口。
  const cmd = useConflictCommand(apiRoot, { revision: 0, values: {} }, undefined, { action: 'create' });
  const command = cmd.form.state?.command?.id;
  useEffect(() => hold(command), [command]);
  // 类型与来源只在普通入口：实习入口类型固定为实习，来源按后端默认“新增人员”。
  const radios = (['offerType', 'source'] as const).filter((name) => entry === 'offer' && p.field(name).editable);
  const names = [...campusOf(entry), ...radios, ...OFFER_FIELDS.filter((name) => p.field(name).editable)];
  // 社招与校招同一必填集合（OF-R1），普通入口未选类型时后端按社招判，前端同口径取严。
  const required: readonly string[] = [...campusOf(entry), ...offerRequiredFields(entry === 'offer' ? null : 'intern')];
  // 草稿来自回查确认失败 / 未执行的命令时才核部门（按命令判断，P2-3(c)）；读取结果按命令缓存（F-736）。
  const [inScope, picker] = useDepartmentCheck(deny, failed, () => cmd.form.peek()?.command?.id ?? '');
  const fields = names.map((name) => {
    const base = specialField(name) ?? offerField(name);
    const path = offerRefPaths[name];
    const control = path ? <CandidateSelect path={path} {...picker(name, base.label)} /> : base.control;
    const rules = [
      ...(required.includes(name) ? [{ required: true, message: t.required }] : []),
      ...(name === 'departmentId' ? [inScope] : []),
    ];
    return { ...base, control, rules };
  });
  const send = async ({ command }: Sending) => {
    const result = await api.request<OfferRow>(apiRoot, { method: 'POST', command }).catch((e: unknown) => {
      if (errorKind(e) === 'forbidden') deny();
      throw e;
    });
    // 回执可能被字段权限裁剪：拿不到新单 id 与版本就保持结果未知，按原命令查询。
    if (typeof result.id !== 'string' || !result.id || !(Number(result.revision) >= 1))
      throw new Error(messages.invalidReceipt);
    void message.success(t.created);
    return { id: result.id };
  };
  async function queryResult() {
    let lost = false;
    let sentId: string | undefined;
    const result = await cmd.form.recoverResult(async (sent) => {
      sentId = sent.id;
      const verdict = await queryCommandResult(api, sent.id, confirmCreated).catch((e: unknown) => {
        lost = errorKind(e) === 'forbidden';
        throw e;
      });
      lost = verdict.status === 'failed' && verdict.httpStatus === 403;
      if (verdict.status === 'failed' || verdict.status === 'not_executed') failed.add(sent.id);
      return verdict;
    });
    // 结果交给持有这条命令的实例（原实例或同命令重开的抽屉），再放开恢复槽。
    if (lost) deny(sentId);
    else if (result?.status === 'done') close(true, sentId);
    if (result?.status === 'done' || lost) cmd.form.clear();
  }
  return (
    <FormOverlay
      open
      recordKey={`create:${entry}`}
      title={titles[entry]}
      groups={[{ title: titles[entry], fields }]}
      submission={{ ...cmd.form, queryResult }}
      notice={notice}
      onClose={() => {
        // 已确认失败（400 等）并取消的草稿不再被下一个入口回填；结果未知时内核仍锁定、clear 不动它。
        open.current = false;
        cmd.form.clear();
        close(saved.current);
      }}
      onSubmit={async (values) => {
        if (!open.current) return;
        // 草稿来自要核部门的命令时，这次的新命令也要核：连续纠错时直接被拒仍不放松，直到取消或保存成功（r4）。
        const carry = failed.has(cmd.form.peek()?.command?.id ?? '');
        const mark = (sending: Sending) => {
          if (carry) failed.add(sending.command.id);
          return send(sending);
        };
        const run = { values: { ...blankDates(values), entry }, editableFields: [...names, 'entry'], send: mark };
        await cmd.run(run).catch((error: unknown) => {
          if (errorKind(error) === 'forbidden') cmd.form.clear();
          throw error;
        });
        saved.current = true;
      }}
    />
  );
}

type Row = Awaited<ReturnType<typeof readCandidates>>[number];
type Read = (id: string) => Promise<Row[]>;
/** 部门核验的读取只留最近一份，键为“命令 + 部门”（F-736）；实例级，抽屉关了重开必然重读。 */
function useDepartmentCheck(deny: () => void, failed: Set<string>, command: () => string) {
  const api = useApiClient();
  const checked = useRef<{ key: string; rows: Promise<Row[]> }>(undefined);
  const read = (id: string) => {
    const key = `${command()}\n${id}`;
    if (checked.current?.key !== key) checked.current = { key, rows: readCandidates(api, offerRefPaths.departmentId!) };
    const mine = checked.current;
    // 读取失败不缓存：503 / 读不全 / 403 下次照常重读，结果与改前一致。
    return mine.rows.catch((e: unknown) => {
      if (checked.current === mine) checked.current = undefined;
      throw e;
    });
  };
  // 清空或再次点选当前部门都作废（F-736 r1）：之后的核验重读，不借重选前的结果。
  const forget = () => void (checked.current = undefined);
  // 候选下拉的公共属性；只有部门下拉接“再次点选当前项”通知。
  const picker = (name: string, ariaLabel: string) => ({
    ariaLabel,
    deny,
    onReselect: name === 'departmentId' ? forget : undefined,
  });
  return [departmentCheck(deny, () => failed.has(command()), read, forget), picker] as const;
}
/**
 * 下拉会把已移出候选的旧部门补成可选项，保存前按与下拉同一读法核对它仍在候选里；
 * 五页全满按读不全拦下（同 RefSelect），读取 403 走统一拒权出口。
 * read 按“命令 + 部门”只留最近一份：同一命令重复核验不重读；换命令、重选部门（含清空、改回原部门、再点当前部门）必然重读（F-736）。
 */
function departmentCheck(deny: () => void, recheck: () => boolean, read: Read, forget: () => void) {
  return {
    validator: async (_: unknown, id?: string) => {
      // 清空部门也作废缓存：清空后再选回原部门同样重读。
      if (!id) forget();
      if (!id || !recheck()) return;
      const rows = await read(id).catch((e: unknown) => {
        if (errorKind(e) === 'forbidden') deny();
        throw new Error(e instanceof Error && e.message === refText.optionsLimit ? e.message : refText.optionsError);
      });
      if (!rows.some((row) => String(row.id) === id)) throw new Error(t.departmentGone);
    },
  };
}

// 校招生提前实习在表单顶部多一项必填“校招Offer”（R2e3 截图 23）。
const campusOf = (entry: Entry) => (entry === 'campus_early_intern' ? ['campusOfferId'] : []);
const campusField = {
  name: 'campusOfferId',
  label: t.campusOffer,
  control: <CampusSelect />,
  access: { visible: true, editable: true },
};
function specialField(name: string) {
  if (name === 'campusOfferId') return campusField;
  return name === 'offerType' || name === 'source' ? radioField(name) : undefined;
}

function radioField(name: 'offerType' | 'source') {
  const values = name === 'offerType' ? ['social', 'campus'] : OFFER_SOURCES;
  const options = values.map((value) => ({ value, label: readEnums[name]![value] }));
  const access = { visible: true, editable: true };
  return { name, label: t[name], control: <Radio.Group options={options} />, access };
}

// 后端可空日期只收 null；与编辑表单同一提交边界规则。
const blankDates = (values: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(values).map(([k, v]) => [k, k.endsWith('Date') && v === '' ? null : v]));

async function confirmCreated(r: CommandResult) {
  if (r.commandType !== CREATE || !r.businessId || !r.revision || r.revision < 1)
    throw new Error(messages.invalidReceipt);
  void message.success(t.created);
  return r.businessId;
}
