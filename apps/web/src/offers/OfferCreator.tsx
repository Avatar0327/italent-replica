import { OFFER_FIELDS, OFFER_SOURCES, offerRequiredFields } from '@italent/domain';
import { Radio, message } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { FormOverlay } from '../foundation/FormOverlay.js';
import { PageState } from '../foundation/PageState.js';
import { usePermissions } from '../foundation/Permissions.js';
import { useApiClient } from '../foundation/Session.js';
import { useConflictCommand, type Sending } from '../foundation/forms/ConflictCommands.js';
import { queryCommandResult, type CommandResult } from '../foundation/forms/command-result.js';
import { messages } from '../foundation/forms/messages.js';
import { offerField, offerRefPaths } from './OfferEditor.js';
import { m, offerForm as t, readEnums } from './messages.js';
import { apiRoot, errorKind, object, type OfferRow } from './model.js';

/** 两个已接线的新建入口（DEC-527③）；校招生提前实习缺校招候选来源，入口暂禁用（见 F-650a2 结果【等决定】）。 */
export type Entry = 'offer' | 'intern';
const CREATE = `POST ${apiRoot}`;
const titles: Record<Entry, string> = { offer: m.newOffer, intern: m.newIntern };

/**
 * 新建门槛：对象新建操作 + 列表新建按钮 + 入口字段（后端按载荷键逐个判字段编辑权，entry 恒在载荷里）；
 * 每个入口还须能编辑本类型全部必填字段（后端按类型判必填，缺一项必然 400），两个入口各判各的。
 */
export function useCreateAccess(): Record<Entry, boolean> {
  const p = usePermissions(object);
  const base = !!p.snapshot.objects[object]?.dataOperations.create && p.can('create', 'list');
  const ready = (type: 'intern' | null) =>
    base && ['entry', ...offerRequiredFields(type)].every((name) => p.field(name).editable);
  return { offer: ready(null), intern: ready('intern') };
}

/** handOff：打开新建前让编辑实例让位，之后编辑的迟到回查拒权只隔离原单，不整页清掉新建草稿（P2-4）。 */
export function useOfferCreator(refresh: () => void, handOff: () => void) {
  const [entry, setEntry] = useState<Entry>();
  const [denied, deny] = useState(false);
  // 实例令牌：每次打开发一个，关闭即作废。关闭后迟到的回查只处理它自己的命令，不关闭、不拒权后开的表单（P2-4）。
  const live = useRef(0);
  const open = (next: Entry) => {
    handOff();
    live.current++;
    setEntry(next);
  };
  const bind = (instance: number) => ({
    close(saved?: boolean) {
      if (live.current === instance) {
        live.current++;
        setEntry(undefined);
      }
      if (saved) refresh();
    },
    deny: () => live.current === instance && deny(true),
  });
  const reset = () => {
    deny(false);
    setEntry(undefined);
    refresh();
  };
  // 403 不留半截表单：整页拒权，回执与草稿都不再显示（与 a1 编辑同一出口）。
  const blocked = denied && <PageState kind="forbidden" refresh={reset} retry={reset} />;
  const form = entry && !denied && <OfferCreator key={live.current} entry={entry} {...bind(live.current)} />;
  return { open, form, blocked };
}

type Props = { entry: Entry; close(saved?: boolean): void; deny(): void };
function OfferCreator({ entry, close, deny }: Props) {
  const api = useApiClient();
  const p = usePermissions(object);
  const saved = useRef(false);
  // 回查确认失败 / 未执行后才核部门：此时 RefSelect 会把已移出候选的旧部门补成可选项（P2-3(c)）。
  const recheck = useRef(false);
  // 两个入口共用集合恢复槽与同一 action：结果未知时换入口重开仍锁定，只给查询入口。
  const cmd = useConflictCommand(apiRoot, { revision: 0, values: {} }, undefined, { action: 'create' });
  // 类型与来源只在普通入口：实习入口类型固定为实习，来源按后端默认“新增人员”。
  const radios = (['offerType', 'source'] as const).filter((name) => entry === 'offer' && p.field(name).editable);
  const names = [...radios, ...OFFER_FIELDS.filter((name) => p.field(name).editable)];
  useCandidateDenial(names, deny);
  // 社招与校招同一必填集合（OF-R1），普通入口未选类型时后端按社招判，前端同口径取严。
  const required: readonly string[] = offerRequiredFields(entry === 'offer' ? null : 'intern');
  const inScope = {
    validator: async (_: unknown, id?: string) => {
      if (recheck.current && id && !(await departmentListed(api, id))) throw new Error(t.departmentGone);
    },
  };
  const fields = names.map((name) => ({
    ...(name === 'offerType' || name === 'source' ? radioField(name) : offerField(name)),
    rules: [
      ...(required.includes(name) ? [{ required: true, message: t.required }] : []),
      ...(name === 'departmentId' ? [inScope] : []),
    ],
  }));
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
    const result = await cmd.form.recoverResult(async (sent) => {
      const verdict = await queryCommandResult(api, sent.id, confirmCreated).catch((e: unknown) => {
        lost = errorKind(e) === 'forbidden';
        throw e;
      });
      lost = verdict.status === 'failed' && verdict.httpStatus === 403;
      recheck.current ||= verdict.status === 'failed' || verdict.status === 'not_executed';
      return verdict;
    });
    if (result?.status === 'done' || lost) cmd.form.clear();
    if (lost) deny();
    else if (result?.status === 'done') close(true);
  }
  return (
    <FormOverlay
      open
      recordKey={`create:${entry}`}
      title={titles[entry]}
      groups={[{ title: titles[entry], fields }]}
      submission={{ ...cmd.form, queryResult }}
      onClose={() => {
        // 已确认失败（400 等）并取消的草稿不再被下一个入口回填；结果未知时内核仍锁定、clear 不动它。
        cmd.form.clear();
        close(saved.current);
      }}
      onSubmit={async (values) => {
        const run = { values: { ...blankDates(values), entry }, editableFields: [...names, 'entry'], send };
        await cmd.run(run).catch((error: unknown) => {
          if (errorKind(error) === 'forbidden') cmd.form.clear();
          throw error;
        });
        saved.current = true;
      }}
    />
  );
}

/**
 * 候选读口被拒（403）走统一拒权出口：RefSelect 只给出“读取失败”，分不出拒权，这里对同一读口首页单独探一次（P2-3(a)）。
 * 只认 403；其余失败仍由 RefSelect 局部报错。
 */
function useCandidateDenial(names: readonly string[], deny: () => void) {
  const api = useApiClient();
  const refused = useRef(deny);
  refused.current = deny;
  const key = [...new Set(names.flatMap((name) => offerRefPaths[name] ?? []))].join('\n');
  useEffect(() => {
    const controller = new AbortController();
    for (const path of key ? key.split('\n') : [])
      api.request(`${path}?page=1&pageSize=1`, { signal: controller.signal }).catch((e: unknown) => {
        if (!controller.signal.aborted && errorKind(e) === 'forbidden') refused.current();
      });
    return () => controller.abort();
  }, [api, key]);
}

/** 按真实部门读口逐页（与 RefSelect 同一有界页数）核对已选部门仍在当前候选里；读不到按不在处理，要求重选。 */
async function departmentListed(api: ReturnType<typeof useApiClient>, id: string) {
  for (let page = 1; page <= 5; page++) {
    const path = `${offerRefPaths.departmentId}?page=${page}&pageSize=200`;
    const { items } = await api.request<{ items: { id?: unknown }[] }>(path);
    if (items.some((row) => row.id === id)) return true;
    if (items.length < 200) return false;
  }
  return false;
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
