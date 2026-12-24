import { DUTY_TRANSFER_SET_RECEIVER_BUTTON, dutyConfirmMessage } from '@italent/domain';
import { Alert, Button, Form, Modal, Pagination, Radio, Space, message } from 'antd';
import { useEffect, useState } from 'react';
import { DutyReceivers, forbidden, useDuties } from '../exit/Duties.js';
import { newCommand, rejectionMessage } from '../foundation/client.js';
import { CommandStatus } from '../foundation/forms/CommandStatus.js';
import { useConflictCommand } from '../foundation/forms/ConflictCommands.js';
import { FormLock } from '../foundation/forms/FormLock.js';
import { queryCommandResult } from '../foundation/forms/command-result.js';
import { messages } from '../foundation/forms/messages.js';
import { refillDraft, sameValue, type Values } from '../foundation/forms/values.js';
import { ui } from '../foundation/messages.js';
import { PageState } from '../foundation/PageState.js';
import { canButton, fieldAccess, type ObjectPermission } from '../foundation/permission-model.js';
import { PersonSelect, TenantDatePicker, type Choice } from '../foundation/selectors.js';
import { useApiClient } from '../foundation/Session.js';
import { useNames } from '../idp/useNames.js';
import { useRead } from '../part-time/useRead.js';
import { m } from './messages.js';

const base = '/api/tenant/duty-transfers';
const pageSize = 20;
type Departed = { employeeId: string; name: string; kind: keyof typeof m.kinds; date: string; dutyCount: number };
type Duties = ReturnType<typeof useDuties>;
type Rows = NonNullable<Duties['rows']>;
type Actions = { deny(): void; refresh(): void };
export const canDesignate = (p: ObjectPermission) =>
  !!p.dataOperations.create &&
  canButton(p, DUTY_TRANSFER_SET_RECEIVER_BUTTON, 'list') &&
  ['receiverId', 'transferDate'].every((f) => fieldAccess(p, f).editable);

export function Designate({ deny, refresh }: Actions) {
  const [feedback, holder] = message.useMessage();
  const [person, choose] = useState<Choice>();
  const [open, edit] = useState(false);
  const [page, turn] = useState(0);
  const list = useRead<{ items: Departed[]; total: number }>(
    page ? `${base}/departed?page=${page}&pageSize=${pageSize}` : null,
  );
  const total = list.data?.total;
  const lastPage = total === undefined || total === 0 ? page : Math.ceil(total / pageSize);
  const correcting = page > lastPage;
  useEffect(() => {
    if (correcting) turn(lastPage);
  }, [correcting, lastPage]);
  const duties = useDuties(person?.value);
  useEffect(() => {
    if (forbidden(list.error) || forbidden(duties.error)) deny();
  }, [list.error, duties.error, deny]);
  const select = (next: Choice | undefined, show = false) => {
    choose(next);
    edit(show);
    turn(0);
  };
  const done = () => {
    void feedback.success(m.success);
    choose((active) => (active?.value === person?.value ? undefined : active));
    turn(0);
    refresh();
  };
  const rows = duties.rows;
  return (
    <section>
      {holder}
      <h2>{m.designate}</h2>
      <Space wrap>
        <PersonSelect label={m.columns.employeeId} load={duties.load} value={person} onChange={select} />
        <Button disabled={!rows} onClick={() => edit(true)}>
          {m.set}
        </Button>
        <Button onClick={() => turn(page ? 0 : 1)}>{m.departed}</Button>
      </Space>
      {(list.loading || correcting) && ui.loading}
      {total === 0 && ui.empty}
      {!!list.error && <PageState kind="error" error={list.error} />}
      {list.data?.items.map(({ employeeId: value, name: label, kind, date, dutyCount }) => (
        <p key={value}>
          {label} · {date} {m.kinds[kind]} · {m.count(dutyCount)}
          <Button type="link" onClick={() => select({ value, label }, true)}>
            {m.supplement}
          </Button>
        </p>
      ))}
      {list.data && !correcting && (
        <Pagination
          current={page}
          pageSize={pageSize}
          showSizeChanger={false}
          hideOnSinglePage
          total={list.data.total}
          onChange={turn}
        />
      )}
      {!!duties.error && <PageState kind="error" error={duties.error} retry={duties.refresh} />}
      {person && !rows && !duties.error ? ui.loading : null}
      {rows?.length === 0 && m.empty}
      {person && rows && open && (
        <Editor key={duties.scope} id={person.value} rows={rows} duties={duties} deny={deny} refresh={done} />
      )}
    </section>
  );
}

// 每项接收人按职责键独立比较。重读后由内核回填未改项，目标、版本始终取最新清单。
function snapshot(id: string, rows: Rows) {
  const dates = new Set(rows.flatMap((r) => r.pending?.transferDate ?? []));
  const transferDate = dates.size > 1 ? '' : ([...dates][0] ?? null);
  const receivers = Object.fromEntries(rows.map((r) => [r.key, r.pending?.receiverId]));
  return { id, revision: 0, values: { rows, ...receivers, transferDate } };
}

function payload(rows: Rows, values: Values) {
  const transferDate = values.transferDate;
  const originalPlans = values.originalPlans as Values;
  // DT-R2 的日期作用于整批，重提时不能把未改的异日计划一起改期。
  const included = rows.filter(
    ({ key, pending }) =>
      !pending ||
      sameValue(originalPlans[key], pending) ||
      pending.transferDate === transferDate ||
      !sameValue(values[key], pending.receiverId),
  );
  const items = included.map((r) => {
    const receiverId = values[r.key] ?? null;
    const revision = r.pending?.revision ?? r.cleared?.revision;
    const dutyType = r.dutyType;
    return dutyType === 1
      ? { dutyType, orgId: r.orgId, orgRole: r.orgRole, receiverId, revision }
      : { dutyType, subordinateId: r.subordinateId, relation: r.relation, receiverId, revision };
  });
  return transferDate ? { timing: 'scheduled', transferDate, items } : { timing: 'immediate', items };
}

type EditorProps = Actions & { id: string; rows: Rows; duties: Duties };
type Check = {
  count: number;
  receivers: { receiverId: string; name: string }[];
  warnings: { receiverId: string; reason: string }[];
};
type Receipt = { batchId: string; count: number; records: { id: string; employeeId?: string }[] };

function receipt({ batchId, count, records }: Receipt, id: string, revision?: number) {
  const validId = (value: string) => typeof value === 'string' && !!value;
  const valid =
    validId(batchId) &&
    count > 0 &&
    records.length === count &&
    records.every((r) => validId(r.id) && (r.employeeId === undefined || r.employeeId === id));
  if (revision !== 0 || !valid) throw new Error(messages.invalidReceipt);
  return { id };
}

function useDutyDraft({ id, rows, duties }: EditorProps) {
  const api = useApiClient();
  const resource = base + '/people';
  const path = resource + '/' + encodeURIComponent(id);
  // Editor 随 duties.scope 重建，只有 useDuties 发 GET，切人或刷新即废弃旧请求。
  const [current] = useState(() => snapshot(id, rows));
  const { form, run } = useConflictCommand(resource, current);
  const { state } = form;
  const [opening] = useState(state);
  // F-762：按职责键保留改期前的计划。核对 409 会推进内核基线，切走重开仍须识别他人新增或改过的计划。
  const [latest] = useState(() => ({
    ...current.values,
    originalPlans: opening?.values.originalPlans ?? Object.fromEntries(rows.map((r) => [r.key, r.pending])),
  }));
  const [editable, set] = useState<Values>(() => {
    if (!opening) return latest;
    const { values, editedFields: edited } = opening;
    return refillDraft({ values, edited, latest, submittable: Object.keys(latest) });
  });
  // 在途命令保留原值。查单拒绝与解锁在同一次渲染切到本次 GET 合成的草稿。
  const pending = state?.status === 'submitting' || state?.status === 'unknown';
  const draft = pending ? state.values : editable;
  const [applied, apply] = useState(false);
  const conflict = state?.status === 'conflict';
  const newConflict = conflict && (opening?.status !== 'conflict' || opening.command !== state.command);
  useEffect(() => {
    if (newConflict) return duties.refresh();
    if (applied || !state || state.reading || state.command !== opening?.command) return;
    if (conflict || state.status === 'unknown') {
      apply(true);
      void form.reread(async () => ({ ...current, values: latest }));
    }
  }, [state, applied, newConflict]);
  const ready = !conflict || (applied && !newConflict);
  const reload = async () => duties.refresh();
  return { api, path, form: { ...form, reload }, run, draft, set, ready };
}

function useTransfer(props: EditorProps) {
  const { id, deny, refresh } = props;
  const { api, path, form, run, draft, set, ready } = useDutyDraft(props);
  const [preview, show] = useState<Check & { body: ReturnType<typeof payload> }>();
  const [checking, wait] = useState(false);
  const [error, report] = useState<string>();
  const { state } = form;
  useEffect(() => {
    if (forbidden(state?.readError)) deny();
  }, [state, deny]);
  const rows = draft.rows as Rows;
  const titles = rows.map((r) => [r.key, r.description]);
  const labels = { ...Object.fromEntries(titles), transferDate: m.columns.transferDate };
  const body = payload(rows, draft);
  async function check() {
    wait(true);
    report(undefined);
    try {
      const result = await api.request<Check>(path + '/check', { method: 'POST', command: newCommand(body) });
      if (
        !Array.isArray(result.receivers) ||
        !Array.isArray(result.warnings) ||
        result.count !== body.items.filter((i) => i.receiverId).length
      )
        throw new Error(messages.invalidReceipt);
      show({ ...result, body });
    } catch (e) {
      if (forbidden(e)) deny();
      else report(rejectionMessage(e));
    } finally {
      wait(false);
    }
  }
  async function submit() {
    if (!preview) return;
    show(undefined);
    try {
      // 外层版本固定为 0，显式重提时让内核以本次读取为基线。
      if (state && !form.locked && !sameValue(state.baseline.rows, rows)) form.clear();
      await run({
        values: draft,
        editableFields: Object.keys(labels),
        send: async ({ command }) => {
          const request = { ...command, body: preview.body };
          const result = await api.request<Receipt>(path, { method: 'POST', command: request });
          return receipt(result, id, command.revision);
        },
      });
      refresh();
    } catch (e) {
      if (forbidden(e)) {
        form.clear();
        deny();
      }
    }
  }
  async function queryResult() {
    const outcome = await form.recoverResult((cmd) => queryCommandResult(api, cmd.id, async () => id));
    if (outcome?.status === 'done') {
      form.clear();
      refresh();
    }
  }
  const locked = form.locked || checking || !!preview;
  const status = ready && <CommandStatus submission={{ ...form, queryResult }} labels={labels} />;
  return { draft, set, rows, status, locked, check, error, preview, submit, cancel: () => show(undefined) };
}

function Editor(props: EditorProps) {
  const { draft, set, rows, status, locked, check, error, preview, submit, cancel } = useTransfer(props);
  const [all, pick] = useState<Choice>();
  const [names, remember] = useState<Record<string, string>>({});
  const keys = rows.map((r) => r.key);
  const ids = keys.map((k) => draft[k] as string | undefined);
  const name = useNames('employee', ids);
  const change = (keys: string[], choice?: Choice) => {
    if (choice) remember({ ...names, [choice.value]: choice.label });
    set({ ...draft, ...Object.fromEntries(keys.map((k) => [k, choice?.value])) });
  };
  const controls = rows.map((r, index) => {
    const value = ids[index];
    const receiver = value ? { value, label: names[value] ?? name(value) } : undefined;
    return { ...r, receiver, disabled: false };
  });
  const date = draft.transferDate as string | null;
  const scheduled = typeof date === 'string';
  const supplement = rows.some((r) => r.cleared && draft[r.key]);
  const update = (transferDate: string | null) => set({ ...draft, transferDate });
  const receivers = preview?.receivers.map((r) => r.name) ?? [];
  const disabled = locked || !rows.length || (scheduled && (!date || supplement));
  return (
    <>
      <FormLock locked={locked}>
        <Space wrap>
          <PersonSelect label={m.all} value={all} load={props.duties.load} disabled={locked} onChange={pick} />
          <Button disabled={!all || locked} onClick={() => change(keys, all)}>
            {m.apply}
          </Button>
        </Space>
        <Form component={false}>
          <DutyReceivers rows={controls} load={props.duties.load} select={(k, v) => change([k], v)} />
        </Form>
        <Space wrap>
          <Radio.Group disabled={locked} value={scheduled} onChange={(e) => update(e.target.value ? '' : null)}>
            <Radio value={false}>{m.immediate}</Radio>
            <Radio value={true} disabled={locked || supplement}>
              {m.scheduled}
            </Radio>
          </Radio.Group>
          {scheduled && <TenantDatePicker disabled={locked} value={date} onChange={(v) => update(v ?? '')} />}
          <Button type="primary" disabled={disabled} onClick={check}>
            {ui.confirm}
          </Button>
        </Space>
      </FormLock>
      {status}
      {error && <Alert type="error" message={error} />}
      {preview && (
        <Modal open title={m.confirm} okText={m.confirm} cancelText={ui.cancel} onOk={submit} onCancel={cancel}>
          {dutyConfirmMessage(preview.count, receivers)}
          {preview.warnings.map(({ receiverId, reason }) => (
            <p key={receiverId}>
              {preview.receivers.find((r) => r.receiverId === receiverId)?.name} ·{' '}
              {reason === 'RECEIVER_LEAVING' ? m.leaving : m.inactive}
            </p>
          ))}
        </Modal>
      )}
    </>
  );
}
