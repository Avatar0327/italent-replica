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
type Duties = ReturnType<typeof useDuties>;
type Rows = NonNullable<Duties['rows']>;
type Person = { employeeId: string; name: string; kind: keyof typeof m.kinds; date: string; dutyCount: number };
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
  const list = useRead<{ items: Person[]; total: number }>(page ? `${base}/departed?page=${page}&pageSize=20` : null);
  const duties = useDuties(person?.value);
  useEffect(() => {
    if (forbidden(list.error) || forbidden(duties.error)) deny();
  }, [list.error, duties.error, deny]);
  const select = (next: Choice | undefined, show = false) => {
    choose(next);
    edit(show);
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
      {list.loading && ui.loading}
      {list.data?.total === 0 && ui.empty}
      {!!list.error && <PageState kind="error" error={list.error} retry={list.refresh} />}
      {list.data?.items.map(({ employeeId: value, name: label, kind, date, dutyCount }) => (
        <p key={value}>
          {label} · {date} {m.kinds[kind]} · {m.title} ({dutyCount})
          <Button type="link" onClick={() => select({ value, label }, true)}>
            {m.supplement}
          </Button>
        </p>
      ))}
      {list.data && (
        <Pagination current={page} pageSize={20} showSizeChanger={false} total={list.data.total} onChange={turn} />
      )}
      {!!duties.error && <PageState kind="error" error={duties.error} retry={duties.refresh} />}
      {person && !rows && !duties.error ? ui.loading : null}
      {rows?.length === 0 && m.empty}
      {person && rows && open && (
        <Editor key={duties.scope} id={person.value} rows={rows} load={duties.load} deny={deny} refresh={done} />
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

function payload(rows: Rows, values: Values, recovered: boolean) {
  const transferDate = values.transferDate;
  // DT-R2 的日期作用于整批，重提时不能把未改的异日计划一起改期。
  const included = rows.filter(
    ({ key, pending }) =>
      !recovered || !pending || pending.transferDate === transferDate || !sameValue(values[key], pending.receiverId),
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

type EditorProps = Actions & { id: string; rows: Rows; load: Duties['load'] };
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

function useDutyDraft(id: string, initial: Rows) {
  const api = useApiClient();
  const resource = base + '/people';
  const path = resource + '/' + encodeURIComponent(id);
  const current = snapshot(id, initial);
  const { form, run } = useConflictCommand(resource, current, async () => {
    const data = await api.request<{ employeeId: string; items: Rows }>(path + '/duties');
    return snapshot(data.employeeId, data.items);
  });
  const { state } = form;
  const [opening] = useState(state);
  const [draft, set] = useState<Values>(current.values);
  useEffect(() => {
    if (!state) return;
    if (state === opening && state.status === 'conflict') return void form.reread(async () => current);
    if (state !== opening || form.locked) return set(state.values);
    // 外层版本固定为 0，重选时用本次职责清单重新合并原命令中的本人编辑。
    const { values, editedFields: edited } = state;
    const latest = current.values;
    set(refillDraft({ values, edited, latest, submittable: Object.keys(latest) }));
  }, [state?.values]);
  return { api, path, form, run, draft, set, opening };
}

function useTransfer({ id, rows: initial, deny, refresh }: EditorProps) {
  const { api, path, form, run, draft, set, opening } = useDutyDraft(id, initial);
  const [preview, show] = useState<Check & { body: ReturnType<typeof payload> }>();
  const [checking, wait] = useState(false);
  const [error, report] = useState<string>();
  const { state, reload } = form;
  useEffect(() => {
    if (forbidden(state?.readError)) deny();
  }, [state, deny]);
  const rows = draft.rows as Rows;
  const titles = rows.map((r) => [r.key, r.description]);
  const labels = { ...Object.fromEntries(titles), transferDate: m.columns.transferDate };
  const body = payload(rows, draft, !!(opening?.latest || state?.latest));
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
      if (state && state === opening) form.clear();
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
      if (form.peek()?.status === 'conflict') await reload?.();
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
  const status = <CommandStatus submission={{ ...form, queryResult }} labels={labels} />;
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
          <PersonSelect label={m.all} value={all} load={props.load} disabled={locked} onChange={pick} />
          <Button disabled={!all || locked} onClick={() => change(keys, all)}>
            {m.apply}
          </Button>
        </Space>
        <Form component={false}>
          <DutyReceivers rows={controls} load={props.load} select={(k, v) => change([k], v)} />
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
