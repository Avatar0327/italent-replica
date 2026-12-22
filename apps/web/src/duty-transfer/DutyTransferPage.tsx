import { Button, Select, Space, Table, Tabs, type TableColumnsType } from 'antd';
import { useEffect, useMemo, useState } from 'react';
import { NameOf, refPaths } from '../contracts/references.js';
import { ApiError } from '../foundation/client.js';
import { DecisionNote } from '../foundation/DecisionNote.js';
import { PageState } from '../foundation/PageState.js';
import { usePermissions } from '../foundation/Permissions.js';
import { useSession } from '../foundation/Session.js';
import { useRead } from '../part-time/useRead.js';
import { createFormStore } from '../foundation/forms/store.js';
import { FormCommands } from '../foundation/forms/useCommandForm.js';
import { Designate, canDesignate } from './Designate.js';
import { m } from './messages.js';
import './duty-transfer.css';

const store = createFormStore();
const OBJECT = 'TenantBase.DutyTransferCommon';
const API = '/api/tenant/duty-transfers/records';
const PAGE_SIZE = 20;
type Tab = 'all' | 'pending' | 'completed';
type Field = keyof typeof m.columns;
/** 后端 DutyRecordView（apps/api/src/modules/duty-transfer/records.ts）；被字段权限裁掉的键不出现。 */
type Row = Partial<Record<Field, string | number | null>> & { id: string };
interface Filters {
  source?: number;
  status?: number;
}
// 规格 30 菜单页原文列序；待生效页签无状态列，默认数据来源 =【职责转交】菜单。
const COLUMNS: Record<Tab, Field[]> = {
  all: ['employeeId', 'source', 'dutyType', 'dutyDetails', 'receiverId', 'status', 'transferTime'],
  pending: ['employeeId', 'dutyType', 'dutyDetails', 'transferDate', 'receiverId', 'operatorId'],
  completed: ['employeeId', 'source', 'dutyType', 'dutyDetails', 'receiverId', 'status', 'transferTime'],
};
const DEFAULTS: Record<Tab, Filters> = { all: {}, pending: { source: 1 }, completed: {} };

export function DutyTransferPage() {
  const access = useObjectAccess();
  return (
    <div className="duty-transfer-page">
      <DecisionNote id="duty-transfers" />
      <h1>{m.title}</h1>
      {access.state === 'loading' && <PageState kind="loading" />}
      {access.state === 'error' && <PageState kind="error" error={access.error} retry={access.refresh} />}
      {access.state === 'denied' && <PageState kind="forbidden" refresh={access.refresh} />}
      <FormCommands store={store}>{access.state === 'allowed' && <Records {...access} />}</FormCommands>
    </div>
  );
}

/** 入口摘要（summary）不含字段，须等对象明细；明细读回为空（无对象权）即判无权限、不发记录请求。 */
function useObjectAccess() {
  const permissions = usePermissions(OBJECT);
  const permission = permissions.snapshot.objects[OBJECT];
  const { loading, error, ensure, refresh } = permissions;
  const [missing, setMissing] = useState(false);
  const pending = !permission || permission.summary === true;
  useEffect(() => {
    setMissing(false);
    if (loading || error || !pending) return;
    const controller = new AbortController();
    void ensure(OBJECT, controller.signal).then((loaded) => {
      if (!controller.signal.aborted && !loaded) setMissing(true);
    });
    return () => controller.abort();
  }, [loading, error, pending, ensure]);
  if (error) return { state: 'error', error, refresh } as const;
  if (missing) return { state: 'denied', refresh } as const;
  if (loading || pending) return { state: 'loading', refresh } as const;
  const writable = canDesignate(permission);
  const deny = () => setMissing(true);
  const fields = permission.viewableFields;
  return { state: 'allowed', fields, writable, refresh, deny } as const;
}

function Records(props: { fields: readonly string[]; writable: boolean; deny(): void; refresh(): void }) {
  const [tab, setTab] = useState<Tab>('all');
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState<Filters>(DEFAULTS.all);
  const result = useRead<unknown>(recordsPath(tab, page, filters));
  const data = useMemo(() => parse(result.data), [result.data]);
  const visible = (field: Field) => props.fields.includes(field);
  const columns = useColumns(COLUMNS[tab].filter(visible));
  const total = data?.total;
  // 末页记录被生效 / 作废后当前页可能越界：回到最后有效页并重读（页码随之更新）。
  useEffect(() => {
    if (total !== undefined) setPage((current) => Math.min(current, Math.max(1, Math.ceil(total / PAGE_SIZE))));
  }, [total]);
  const apply = (next: Filters) => {
    setPage(1);
    setFilters(next);
  };
  // 403 时整块换成无权限，已显示的行一并清掉（不残留旧数据）。
  if (result.error instanceof ApiError && result.error.kind === 'forbidden')
    return <PageState kind="forbidden" refresh={props.refresh} />;
  return (
    <section>
      {props.writable && <Designate deny={props.deny} refresh={result.refresh} />}
      <h2>{m.records}</h2>
      <Tabs
        activeKey={tab}
        items={(['all', 'pending', 'completed'] as const).map((key) => ({ key, label: m.tabs[key] }))}
        onChange={(key) => {
          setTab(key as Tab);
          apply(DEFAULTS[key as Tab]);
        }}
      />
      <Space wrap>
        {visible('source') && (
          <EnumFilter
            label={m.columns.source}
            labels={m.source}
            value={filters.source}
            // 待生效缺省来源后端即按菜单查（records.ts listDutyRecords），清空会与查询不符，故不可清空。
            clearable={tab !== 'pending'}
            onChange={(source) => apply({ ...filters, source })}
          />
        )}
        {tab !== 'pending' && visible('status') && (
          <EnumFilter
            label={m.columns.status}
            labels={m.status}
            value={filters.status}
            clearable
            onChange={(status) => apply({ ...filters, status })}
          />
        )}
        <Button onClick={result.refresh}>{m.refresh}</Button>
      </Space>
      {result.error ? (
        <PageState kind="error" error={result.error} retry={result.refresh} />
      ) : result.data !== undefined && !data ? (
        <PageState
          kind="error"
          error={new ApiError(502, 'INVALID_RESPONSE', 'unknown', m.invalid)}
          retry={result.refresh}
        />
      ) : (
        <Table<Row>
          rowKey="id"
          size="small"
          loading={result.loading}
          dataSource={data?.items ?? []}
          columns={columns}
          pagination={{
            current: page,
            pageSize: PAGE_SIZE,
            total: data?.total ?? 0,
            showSizeChanger: false,
            onChange: setPage,
          }}
        />
      )}
    </section>
  );
}

function recordsPath(tab: Tab, page: number, filters: Filters) {
  const query = new URLSearchParams({ tab, page: String(page), pageSize: String(PAGE_SIZE) });
  if (filters.source !== undefined) query.set('source', String(filters.source));
  if (tab !== 'pending' && filters.status !== undefined) query.set('status', String(filters.status));
  return `${API}?${query}`;
}

function parse(value: unknown) {
  if (!value || typeof value !== 'object') return undefined;
  const { total, items } = value as { total?: unknown; items?: unknown };
  if (typeof total !== 'number' || !Array.isArray(items)) return undefined;
  if (!items.every((item) => typeof (item as Row | null)?.id === 'string')) return undefined;
  return { total, items: items as Row[] };
}

function EnumFilter(props: {
  label: string;
  labels: Record<number, string>;
  value?: number;
  clearable: boolean;
  onChange(value: number | undefined): void;
}) {
  return (
    <Select<number>
      allowClear={props.clearable}
      aria-label={props.label}
      placeholder={props.label}
      value={props.value}
      options={Object.entries(props.labels).map(([value, label]) => ({ value: Number(value), label }))}
      onChange={(value) => props.onChange(value ?? undefined)}
    />
  );
}

function useColumns(fields: Field[]): TableColumnsType<Row> {
  const { timezone } = useSession();
  const text = (value: unknown, labels?: Record<number, string>) =>
    value === null || value === undefined || value === '' ? '--' : (labels?.[Number(value)] ?? String(value));
  const cell = (field: Field, row: Row) => {
    const value = row[field];
    if (field === 'employeeId' || field === 'receiverId') return <NameOf path={refPaths.employeeId} id={value} />;
    if (field === 'source' || field === 'status' || field === 'dutyType') return text(value, m[field]);
    if (field === 'transferTime' && typeof value === 'string') return tenantMinute(value, timezone);
    // DEC-1433⑥：后端无 operatorName，维持 --。
    if (field === 'operatorId') return '--';
    return text(value);
  };
  return fields.map((field) => ({ key: field, title: m.columns[field], render: (_, row) => cell(field, row) }));
}

const tenantMinute = (instant: string, timeZone: string) =>
  new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(instant));
