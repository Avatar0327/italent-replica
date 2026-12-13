import { Alert, Button, Drawer, Dropdown, Select, Space, Tabs, type TableColumnsType } from 'antd';
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore, type Key, type ReactNode } from 'react';
import dayjs from 'dayjs';
import { EMPLOYEE_STATUS_LABELS, ENTRY_STATUS_LABELS, MODULE_OBJECTS } from '@italent/domain';
import { ListPage } from '../foundation/templates.js';
import { validObject } from '../foundation/forms/ConflictCommands.js';
import { createFormStore } from '../foundation/forms/store.js';
import { FormCommands } from '../foundation/forms/useCommandForm.js';
import { useApiClient, useSession } from '../foundation/Session.js';
import { usePermissions } from '../foundation/Permissions.js';
import { ApiError, type PageResult } from '../foundation/client.js';
import { fieldAccess, type ObjectPermission } from '../foundation/permission-model.js';
import { ui } from '../foundation/messages.js';
import { NameOf, refPaths, useToday } from '../contracts/references.js';
import { SourceSignDialog } from '../esign/SourceSignDialog.js';
import { SourceSignHistory } from '../esign/SourceSignHistory.js';
import { RECORD_OBJECT } from '../esign/records-model.js';
import { DeleteBubble } from './DeleteBubble.js';
import { PostponeForm } from './PostponeForm.js';
import { CancelForm } from './CancelForm.js';
import { CompleteLoader } from './CompleteForm.js';
import { AddEntry, type Gate } from './AddEntry.js';
import { cancelAvailable, collection, object, type Row, type View } from './model.js';
import { EMPLOYEE_OBJECT } from '../employment-records/model.js';
import { EntryStore, useEntryAccess } from './commands.js';
import { m } from './messages.js';
import './entries.css';

type RowAction = 'edit' | 'complete' | 'sign' | 'signHistory';
type EntryAction = RowAction | 'postpone' | 'cancel';
const isSignAction = (action?: EntryAction) => action === 'sign' || action === 'signHistory';

export function EntriesPage() {
  const session = useSession();
  return <EntryCommands key={`${session.tenantId}/${session.identityKey}`} />;
}
function EntryCommands() {
  const [store] = useState(createFormStore);
  return (
    <EntryStore.Provider value={store}>
      <FormCommands store={store}>
        <EntryList />
      </FormCommands>
    </EntryStore.Provider>
  );
}
function useEntries(view: View, page: { page: number; pageSize: number }, filters: string | undefined) {
  const api = useApiClient();
  const [held, setHeld] = useState(false);
  // 条件权限复核中（filters 为空，DEC-1268）或创建拒权停读（held，F-649 403 清屏）时都不发查询。
  const path =
    held || filters === undefined
      ? undefined
      : `${collection}?view=${view}&page=${page.page}&pageSize=${page.pageSize}${filters}`;
  const active = useRef<{ path: string; epoch: number } | null>(null);
  const [state, setState] = useState<{ path: string; data?: PageResult<Row>; error?: unknown }>();
  const read = useCallback(async () => {
    // 删除回执可能晚于筛选切换。调用时取已提交的查询，同一路径也只接收最新一次响应。
    const query = active.current;
    if (!query) throw new Error(ui.failed);
    const epoch = ++query.epoch;
    const current = () => active.current === query && query.epoch === epoch;
    try {
      const data = await api.request<PageResult<Row>>(query.path);
      if (current()) setState({ path: query.path, data });
    } catch (error) {
      if (current()) setState({ path: query.path, error });
      throw error;
    }
  }, [api]);
  useLayoutEffect(() => {
    if (!path) return;
    active.current = { path, epoch: 0 };
    void read().catch(() => {});
    return () => {
      active.current = null;
    };
  }, [path, read]);
  const current = state?.path === path ? state : undefined;
  // hold：拒权后先丢掉旧数据并停读，权限重新核验后再读（F-649 403 清屏）。
  const hold = (on: boolean) => {
    if (on) setState(undefined);
    setHeld(on);
  };
  // 写回执已确认后的刷新（创建、删除共用）：条件复核中 / 复核失败 / 拒权停读时不发查询，
  // 由恢复路径的首次读取刷新，回执直接确认，不因暂停被判为结果未知（DEC-1268）。
  const afterWrite = () => (active.current ? read() : Promise.resolve());
  return { data: current?.data ?? { items: [] }, loading: !current, error: current?.error, read, hold, afterWrite };
}
// 创建被拒（403）：停读并丢掉旧列表，暂停创建入口，重新核验任职与人员对象权限（F-649 403 清屏）。
async function recheck(
  access: ReturnType<typeof useEntryAccess>,
  hold: (on: boolean) => void,
  gate: (to: Gate) => void,
) {
  hold(true);
  gate('checking');
  const signal = new AbortController().signal;
  // 复核遇网络错误或 5xx 时 ensure 返回 undefined 且不更新快照：旧授权不可沿用，保持暂停并给重新核验入口。
  const grants = await Promise.all([object, EMPLOYEE_OBJECT].map((code) => access.ensure(code, signal, 'recovery')));
  // 列表无论成败都恢复读取，仍由服务端按当前权限裁剪。
  hold(false);
  gate(grants.every(Boolean) ? 'open' : 'failed');
}
// 暂停放在页面外、按租户 + 身份分键：离开入职页再返回仍暂停，换租户或身份不继承（F-649b r4，DEC-1280）。
const paused = new Map<string, Gate>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => (listeners.add(listener), () => listeners.delete(listener));
function setPaused(key: string, to: Gate) {
  if (to === 'open') paused.delete(key);
  else paused.set(key, to);
  listeners.forEach((listener) => listener());
}
// 403 后的创建入口：denied 先清勾选与行表单再暂停复核，retry 只重新复核（F-649 403 清屏）。
function useAddGate(access: ReturnType<typeof useEntryAccess>, hold: (on: boolean) => void, reset: () => void) {
  const session = useSession();
  const key = `${session.tenantId}/${session.identityKey}`;
  const snapshot = () => paused.get(key) ?? 'open';
  const gate = useSyncExternalStore(subscribe, snapshot, snapshot);
  const check = () => recheck(access, hold, (to) => setPaused(key, to));
  return { gate, denied: () => (reset(), check()), retry: () => void check() };
}
// DEC-1273。有效删除回执一到即把该行版本移出可操作列表，再刷新；刷新在途、失败或返回旧响应都不恢复该行。
function useDeletedRows(data: PageResult<Row>, setKeys: (update: (keys: Key[]) => Key[]) => void) {
  const [deleted, setDeleted] = useState<ReadonlySet<string>>(() => new Set());
  const version = (row: Row) => `${row.id}@${row.revision}`;
  return {
    data: { ...data, items: data.items.filter((row) => !deleted.has(version(row))) },
    remove(row: Row) {
      setDeleted((previous) => new Set(previous).add(version(row)));
      setKeys((keys) => keys.filter((key) => key !== row.id));
    },
  };
}
function useCanViewHistory() {
  const records = usePermissions(RECORD_OBJECT);
  const recordGrant = records.snapshot.objects[RECORD_OBJECT];
  return recordGrant?.objectCode === RECORD_OBJECT && !recordGrant.summary && !records.loading && !records.error;
}
function EntryList() {
  const access = useEntryAccess();
  const canViewHistory = useCanViewHistory();
  const [view, setView] = useState<View>('all');
  const [keys, setKeys] = useState<Key[]>([]);
  const [open, setOpen] = useState<{ row: Row; action: EntryAction }>();
  const close = () => setOpen(undefined);
  const filters = useStatusFilters(access, () => setKeys([]));
  const read = useEntries(view, filters.page, filters.query);
  const denied = read.error instanceof ApiError && read.error.status === 403;
  const { data, remove } = useDeletedRows(read.data, setKeys);
  const refresh = async (reload = read.read, deleted?: Row) => {
    if (deleted) remove(deleted);
    await reload();
    setKeys([]);
  };
  const add = useAddGate(access, read.hold, () => (setKeys([]), close()));
  const columns = entryColumns(view, canViewHistory ? 232 : 164, (row) => (
    <RowActions
      row={row}
      view={view}
      access={access}
      canViewHistory={canViewHistory}
      refresh={() => refresh(read.afterWrite, row)}
      open={(action) => setOpen({ row, action })}
    />
  )).filter((column) => !filters.hidden.has(String(column.key)));
  return (
    <div className="entries-page">
      <Tabs
        activeKey={view}
        items={Object.entries(m.views).map(([key, label]) => ({ key, label }))}
        onChange={(key) => {
          setView(key as View);
          filters.clear();
          setOpen(undefined);
        }}
        tabBarExtraContent={
          <Toolbar
            view={view}
            add={(view === 'today' || view === 'all') && <AddEntry refresh={() => refresh(read.afterWrite)} {...add} />}
            row={keys.length === 1 ? data.items.find((row) => row.id === keys[0]) : undefined}
            open={(row, action) => setOpen({ row, action })}
          />
        }
      />
      <Alert key={view} className="entry-notice" showIcon type="info" closable message={m.notices[view]} />
      <ListPage
        title={m.title}
        data={data}
        columns={columns}
        rowKey="id"
        page={filters.page}
        onPageChange={(nextPage) => {
          filters.setPage(nextPage);
          setOpen((current) => (isSignAction(current?.action) ? undefined : current));
        }}
        loading={read.loading}
        error={filters.error ?? read.error}
        retry={denied || filters.error ? filters.recover : () => void read.read().catch(() => {})}
        filters={<Filters view={view}>{filters.selectors}</Filters>}
        selection={{ keys, onChange: setKeys, actions: null }}
      />
      {open?.action === 'postpone' && <PostponeForm row={open.row} onClose={close} refresh={refresh} />}
      {open?.action === 'cancel' && <CancelForm row={open.row} onClose={close} refresh={refresh} />}
      {open && (open.action === 'edit' || open.action === 'complete') && (
        <CompleteLoader row={open.row} action={open.action} onClose={close} refresh={refresh} />
      )}
      {open?.action === 'sign' && access.edit && (
        <SourceSignDialog source={{ kind: 'entry', id: open.row.id }} onClose={close} />
      )}
      {open?.action === 'signHistory' && canViewHistory && (
        <Drawer open title={m.signHistory} width={720} onClose={close}>
          <SourceSignHistory source={{ kind: 'entry', id: open.row.id }} />
        </Drawer>
      )}
    </div>
  );
}
function entryColumns(view: View, actionWidth: number, actions: (row: Row) => ReactNode): TableColumnsType<Row> {
  const columns: TableColumnsType<Row> = m.columns[view].split('|').map((title) => ({
    title,
    key: title,
    width: m.columnWidths[title] ?? 140,
    ellipsis: true,
    render: (_, row) => cell(title, row),
  }));
  columns.push({
    title: (
      <Space>
        {'操作'}
        <Button size="small" disabled aria-label={m.settings}>
          ⚙
        </Button>
      </Space>
    ),
    key: 'actions',
    fixed: 'right',
    width: actionWidth,
    render: (_, row) => actions(row),
  });
  return columns;
}
const statusKeys = ['collectionStatus', 'materialStatus'] as const;
type StatusKey = (typeof statusKeys)[number];
type StatusFilters = Partial<Record<StatusKey, string>>;
const sources = {
  collectionStatus: MODULE_OBJECTS.onboardingCollection.code,
  materialStatus: MODULE_OBJECTS.onboardingMaterial.code,
};
const sourceVisible = (key: StatusKey, grant?: ObjectPermission) =>
  fieldAccess(grant, 'status').visible && (key !== 'materialStatus' || fieldAccess(grant, 'required').visible);

function useStatusFilters(access: ReturnType<typeof useEntryAccess>, clearSelection: () => void) {
  const canSee = (key: keyof typeof m.statusLabels) => !access.loading && !access.error && access.field(key).visible;
  usePermissions(canSee('collectionStatus') ? sources.collectionStatus : undefined);
  usePermissions(canSee('materialStatus') ? sources.materialStatus : undefined);
  const [page, setPage] = useState({ page: 1, pageSize: 30 });
  const [values, setValues] = useState<StatusFilters>({});
  const [review, setReview] = useState<'checking' | 'failed'>();
  const change = (next: StatusFilters) => {
    setValues(next);
    setPage({ ...page, page: 1 });
    clearSelection();
  };
  // DEC-1268、R2-T01 §4.3。权限按条件判定，全部确认后才恢复列表。有效 DELETE 回执始终立即成功并提示。
  // 事件                  | 权限复核         | 列表与条件                       | 此时收到删除成功回执
  // 列表 403 后重试或再试 | 复核中           | 暂停，保留条件                   | 由恢复后的查询刷新
  // 权限 5xx 或网络错误   | 复核失败可重试   | 暂停，保留条件，允许再次复核     | 由再次复核成功后的查询刷新
  // 确认缺少对象或字段权  | 确认失权         | 正常，移除该条件并查首页         | 刷新当前查询
  // 确认具备所需权限      | 确认有权         | 正常，保留该条件并查首页         | 刷新当前查询
  const recover = async () => {
    setReview('checking');
    clearSelection();
    setPage((previous) => ({ ...previous, page: 1 }));
    const signal = new AbortController().signal;
    const reload = (code: string) => access.ensure(code, signal, 'recheck');
    const record = await reload(object);
    if (!record) return setReview('failed');
    const checks = await Promise.all(
      statusKeys.map(async (key) => {
        if (!fieldAccess(record, key).visible) return 'denied';
        const grant = await reload(sources[key]);
        if (!grant) return 'failed';
        return sourceVisible(key, grant) ? 'granted' : 'denied';
      }),
    );
    if (checks.includes('failed')) return setReview('failed');
    setValues((previous) => {
      const next = { ...previous };
      statusKeys.forEach((key, index) => {
        if (checks[index] === 'denied') delete next[key];
      });
      return next;
    });
    setReview(undefined);
  };
  const hidden = new Set<string>();
  if (!canSee('preparationStatus')) hidden.add(m.statusLabels.preparationStatus);
  const query = new URLSearchParams();
  const selectors = statusKeys.map((key) => {
    const label = m.statusLabels[key];
    if (review === 'checking' || !canSee(key) || !sourceVisible(key, access.snapshot.objects[sources[key]])) {
      hidden.add(label);
      return null;
    }
    const value = values[key];
    if (value) query.set(key, value);
    return (
      <Select
        key={key}
        disabled={review === 'failed'}
        allowClear
        aria-label={label}
        placeholder={label}
        className="entry-status-filter"
        options={Object.entries(m[key]).map(([value, label]) => ({ value, label }))}
        value={value}
        onChange={(next) => change({ ...values, [key]: next })}
      />
    );
  });
  const params = query.size ? `&${query}` : '';
  const error =
    review === 'failed' ? new ApiError(0, 'PERMISSION_RECHECK_FAILED', 'unknown', m.recheckFailed) : undefined;
  return {
    page,
    setPage,
    selectors,
    hidden,
    query: review ? undefined : params,
    error,
    recover,
    clear: () => change({}),
  };
}

function Filters({ view, children }: { view: View; children: ReactNode }) {
  const today = useToday();
  return (
    <Space wrap>
      {children}
      {m.filters[view].map((label) => (
        <Button key={label} type="text" disabled>
          {label}
          {view === 'hired' && label === '入职日期' && today
            ? `：${dayjs(today).subtract(6, 'month').format('YYYY-MM-DD')} ~ ${today}`
            : ' ▾'}
        </Button>
      ))}
    </Space>
  );
}
function cell(title: string, row: Row) {
  if (title === m.statusLabels.preparationStatus)
    return row.preparationStatus ? m.preparationStatus[row.preparationStatus] : '--';
  if (title === m.statusLabels.collectionStatus)
    return row.collectionStatus ? m.collectionStatus[row.collectionStatus] : '--';
  if (title === m.statusLabels.materialStatus) return row.materialStatus ? m.materialStatus[row.materialStatus] : '--';
  if (title === '取消说明') return row.cancelRemark ?? '--';
  if (['人员', '姓名'].includes(title)) return <span className="entry-link">{row.name ?? '--'}</span>;
  if (['计划入职日期', '入职日期', '原定入职日期'].includes(title))
    return <span className="entry-link">{row.effectiveDate ?? '--'}</span>;
  if (['待入职部门', '部门'].includes(title))
    return <NameOf path={refPaths.departmentId} id={row.departmentId} asOf={row.effectiveDate} />;
  if (title === '入职类型') return row.kind ? (m.kind[row.kind as keyof typeof m.kind] ?? '--') : '--';
  if (title === '入职状态')
    return row.entryStatus === null || row.entryStatus === undefined ? '--' : ENTRY_STATUS_LABELS[row.entryStatus];
  if (title === '当前状态')
    return row.employeeStatus === null || row.employeeStatus === undefined
      ? '--'
      : EMPLOYEE_STATUS_LABELS[row.employeeStatus];
  return '--';
}
function RowActions({
  row,
  view,
  access: p,
  canViewHistory,
  open,
  refresh,
}: {
  row: Row;
  view: View;
  access: ReturnType<typeof useEntryAccess>;
  canViewHistory: boolean;
  refresh(): Promise<void>;
  open(action: RowAction): void;
}) {
  const [deleting, setDeleting] = useState(false);
  const removable = p.remove && validObject(row) && !!row.employeeId;
  const history = canViewHistory && !!row.id && (
    <Button type="link" onClick={() => open('signHistory')}>
      {m.signHistory}
    </Button>
  );
  if (view === 'hired') return history;
  // 入职列表可能裁剪业务字段。发起资格和 If-Match 同取自弹窗的来源上下文。
  const canOpenSign = p.edit && !!row.id;
  return (
    <DeleteBubble row={row} open={deleting} close={() => setDeleting(false)} refresh={refresh}>
      <Space size={0}>
        <Button
          type="link"
          disabled={
            view === 'cancelled' ||
            !p.edit ||
            !p.field('effectiveDate').editable ||
            !validObject(row) ||
            !row.employeeId
          }
          onClick={() => open('edit')}
        >
          {m.edit}
        </Button>
        {view === 'cancelled' && (
          <Button type="link" disabled={!removable} onClick={() => setDeleting(true)}>
            {m.remove}
          </Button>
        )}
        {view !== 'cancelled' && (
          <>
            <Button type="link" disabled>
              {m.application}
            </Button>
            <Dropdown
              trigger={['click']}
              menu={{
                items: [
                  ...(p.edit && row.entryStatus !== 1 && validObject(row) && row.employeeId
                    ? [{ key: 'complete', label: m.complete, onClick: () => open('complete') }]
                    : []),
                  ...(canOpenSign ? [{ key: 'sign', label: m.sign, onClick: () => open('sign') }] : []),
                  ...(removable ? [{ key: 'delete', label: m.remove, onClick: () => setDeleting(true) }] : []),
                ],
              }}
            >
              <Button type="link" aria-label={m.more}>
                ▾
              </Button>
            </Dropdown>
          </>
        )}
        {history}
      </Space>
    </DeleteBubble>
  );
}

type ToolbarProps = { view: View; row?: Row; add: ReactNode; open(row: Row, action: 'postpone' | 'cancel'): void };
function Toolbar({ view, row, open, add }: ToolbarProps) {
  const p = useEntryAccess();
  const writable = !!row && validObject(row) && !!row.employeeId && p.edit;
  const postponeEnabled = writable && p.field('effectiveDate').editable;
  const cancelEnabled = writable && cancelAvailable(row);
  return (
    <Space>
      {add}
      {m.toolbar[view].map((label) => (
        <Button key={label} disabled>
          {label}
        </Button>
      ))}
      {['today', 'cancelled'].includes(view) && (
        <Button disabled={!postponeEnabled} onClick={() => row && open(row, 'postpone')}>
          {m.postpone}
        </Button>
      )}
      {view === 'all' && (
        <Dropdown
          trigger={['click']}
          menu={{
            className: 'entry-more-menu',
            items: m.moreItems
              .filter((label) => label !== m.cancelEntry || p.edit)
              .map((label) => ({
                key: label,
                label,
                disabled: label === m.cancelEntry ? !cancelEnabled : label !== m.postpone || !postponeEnabled,
                onClick: () => row && open(row, label === m.cancelEntry ? 'cancel' : 'postpone'),
              })),
          }}
        >
          <Button>{m.more} ▾</Button>
        </Dropdown>
      )}
      {view === 'today' && <Button disabled>{m.more} ▾</Button>}
    </Space>
  );
}
