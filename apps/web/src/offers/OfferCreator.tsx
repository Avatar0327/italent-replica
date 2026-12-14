import { OFFER_FIELDS, OFFER_SOURCES, offerRequiredFields } from '@italent/domain';
import { Radio, message } from 'antd';
import { useRef, useState } from 'react';
import { FormOverlay } from '../foundation/FormOverlay.js';
import { PageState } from '../foundation/PageState.js';
import { usePermissions } from '../foundation/Permissions.js';
import { useApiClient } from '../foundation/Session.js';
import { useConflictCommand, type Sending } from '../foundation/forms/ConflictCommands.js';
import { queryCommandResult, type CommandResult } from '../foundation/forms/command-result.js';
import { messages } from '../foundation/forms/messages.js';
import { offerField } from './OfferEditor.js';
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

export function useOfferCreator(refresh: () => void) {
  const [entry, setEntry] = useState<Entry>();
  const [denied, deny] = useState(false);
  const close = (saved?: boolean) => {
    setEntry(undefined);
    if (saved) refresh();
  };
  const reset = () => {
    deny(false);
    close(true);
  };
  // 403 不留半截表单：整页拒权，回执与草稿都不再显示（与 a1 编辑同一出口）。
  const blocked = denied && <PageState kind="forbidden" refresh={reset} retry={reset} />;
  const form = entry && !denied && <OfferCreator key={entry} entry={entry} close={close} deny={() => deny(true)} />;
  return { open: setEntry, form, blocked };
}

type Props = { entry: Entry; close(saved?: boolean): void; deny(): void };
function OfferCreator({ entry, close, deny }: Props) {
  const api = useApiClient();
  const p = usePermissions(object);
  const saved = useRef(false);
  // 两个入口共用集合恢复槽与同一 action：结果未知时换入口重开仍锁定，只给查询入口。
  const cmd = useConflictCommand(apiRoot, { revision: 0, values: {} }, undefined, { action: 'create' });
  // 类型与来源只在普通入口：实习入口类型固定为实习，来源按后端默认“新增人员”。
  const radios = (['offerType', 'source'] as const).filter((name) => entry === 'offer' && p.field(name).editable);
  const names = [...radios, ...OFFER_FIELDS.filter((name) => p.field(name).editable)];
  // 社招与校招同一必填集合（OF-R1），普通入口未选类型时后端按社招判，前端同口径取严。
  const required: readonly string[] = offerRequiredFields(entry === 'offer' ? null : 'intern');
  const fields = names.map((name) => ({
    ...(name === 'offerType' || name === 'source' ? radioField(name) : offerField(name)),
    rules: required.includes(name) ? [{ required: true, message: t.required }] : [],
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
