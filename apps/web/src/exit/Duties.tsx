import { DUTY_TRANSFER_REQUIRED_MESSAGE, MODULE_OBJECTS } from '@italent/domain';
import { Alert, Button, Form } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { usePeople } from '../contracts/references.js';
import { ApiError } from '../foundation/client.js';
import { LockedField } from '../foundation/forms/FormLock.js';
import { ui } from '../foundation/messages.js';
import { fieldAccess, type ObjectPermission } from '../foundation/permission-model.js';
import { usePermissions } from '../foundation/Permissions.js';
import { PersonSelect, type Choice } from '../foundation/selectors.js';
import { useApiClient, useSession } from '../foundation/Session.js';
import { x } from './messages.js';

const roles = { person_in_charge: 'personInChargeId', shop_owner: 'shopOwnerId', hrbp: 'hrbpId' };
const relations = { direct: 'directManagerId', dotted: 'dottedManagerId' };
type Target =
  | { dutyType: 1; orgId: string; orgRole: keyof typeof roles }
  | { dutyType: 2; subordinateId: string; relation: keyof typeof relations };
type Duty = Target & {
  key: string;
  description: string;
  pending: { revision: number; receiverId?: string; transferDate?: string } | null;
  cleared: { revision: number; source: number } | null;
  revision?: number;
  receiver?: Choice;
};
type State = { scope: string; rows?: Duty[]; error?: unknown };
export const forbidden = (error: unknown) => error instanceof ApiError && error.status === 403;

export function useDuties(employeeId?: string) {
  const api = useApiClient();
  const people = usePeople();
  const { tenantId, identityKey } = useSession();
  const [attempt, retry] = useState(0);
  const scope = JSON.stringify([tenantId, identityKey, employeeId, attempt]);
  const [state, set] = useState<State>({ scope });
  useEffect(() => {
    set({ scope });
    if (!employeeId) return;
    const controller = new AbortController();
    const { signal } = controller;
    const path = `/api/tenant/duty-transfers/people/${encodeURIComponent(employeeId)}/duties`;
    void api
      .request<{ employeeId: string; items: Duty[] }>(path, { signal })
      .then((data) => {
        if (signal.aborted) return;
        if (data.employeeId !== employeeId || !Array.isArray(data.items)) throw new Error(x.invalidReceipt);
        const rows = data.items.map((r) => ({ ...r, revision: r.pending?.revision ?? r.cleared?.revision }));
        set({ scope, rows });
      })
      .catch((error) => {
        if (!signal.aborted) set({ scope, error });
      });
    return () => controller.abort();
  }, [api, employeeId, scope]);
  const load = useCallback(
    (query: string, signal: AbortSignal) => {
      if (!query.trim()) return Promise.resolve([]);
      return people(query, signal);
    },
    [people],
  );
  const select = (key: string, receiver?: Choice) =>
    set((s) => {
      if (s.scope !== scope) return s;
      return { ...s, rows: s.rows?.map((r) => (r.key === key ? { ...r, receiver } : r)) };
    });
  return { ...(state.scope === scope ? state : { scope }), select, load, refresh: () => retry(attempt + 1) };
}

type Row = Duty & { disabled: boolean };
type Controls = Pick<ReturnType<typeof useDuties>, 'load' | 'select'> & { rows: Row[] };
export function DutyReceivers({ rows, ...controls }: Controls) {
  return rows.map((row) => <DutyReceiver key={row.key} row={row} {...controls} />);
}

function DutyReceiver({ row, load, select }: Omit<Controls, 'rows'> & { row: Row }) {
  // 姓名搜索拒权只影响当前候选，不能改变 DT-R4 依赖的职责和分配状态。
  const [denied, setDenied] = useState(false);
  const search = useCallback(
    async (query: string, signal: AbortSignal) => {
      setDenied(false);
      try {
        return await load(query, signal);
      } catch (error) {
        if (!signal.aborted && forbidden(error)) setDenied(true);
        throw error;
      }
    },
    [load],
  );
  const { key, description, disabled, receiver } = row;
  return (
    <Form.Item label={description} extra={denied && ui.denied}>
      <LockedField disabled={disabled}>
        <PersonSelect load={search} value={disabled ? undefined : receiver} onChange={(v) => select(key, v)} />
      </LockedField>
    </Form.Item>
  );
}

const org = MODULE_OBJECTS.organization.code;
export function useExitDuties(id: string | undefined, p: ObjectPermission | undefined, direct: boolean) {
  const access = fieldAccess(p, 'dutyTransfer');
  const active = id && access.visible;
  const duties = useDuties(active ? id : undefined);
  const current = duties.rows?.filter((row) => !row.cleared);
  const organization = usePermissions(current?.some((r) => r.dutyType === 1) ? org : undefined).snapshot.objects[org];
  // 与 authorizeLinkageWrite 同口径。菜单待生效的接收人不能自动成为离职计划。
  const rows = current?.map((r) => {
    const target = r.dutyType === 1 ? organization : p;
    const field = r.dutyType === 1 ? roles[r.orgRole] : relations[r.relation];
    const disabled = !access.editable || !target?.dataOperations.update || !fieldAccess(target, field).editable;
    return { ...r, disabled };
  });
  if (!active) return { blocked: false };
  if (!rows) {
    const retry = <Button onClick={duties.refresh}>{ui.retry}</Button>;
    // 职责与离职的人员范围独立。无权读取时不携带计划，由离职接口执行 DT-R4。
    const { error } = duties;
    const unavailable = error instanceof ApiError && [403, 404].includes(error.status);
    const message = unavailable ? error.message : ui.failed;
    const section = error ? <Alert type="error" message={message} action={retry} /> : ui.loading;
    return { section, blocked: !unavailable };
  }
  const subordinates = [];
  const orgRoles = [];
  for (const row of rows) {
    if (row.disabled || !row.receiver) continue;
    const receiverId = row.receiver.value;
    if (row.dutyType === 1) orgRoles.push({ orgId: row.orgId, role: row.orgRole, receiverId });
    else subordinates.push({ employeeId: row.subordinateId, relation: row.relation, receiverId });
  }
  const assigned = subordinates.length + orgRoles.length;
  const missing = rows.length - assigned;
  const blocked = direct && missing > 0;
  const plan = assigned ? { subordinates, orgRoles } : undefined;
  const section = (
    <section aria-label={x.duties}>
      <h3>{x.duties}</h3>
      <p>{x.unassigned(missing)}</p>
      {blocked && <Alert type="warning" message={DUTY_TRANSFER_REQUIRED_MESSAGE} />}
      <DutyReceivers {...duties} rows={rows} />
    </section>
  );
  return { section, plan, blocked };
}
