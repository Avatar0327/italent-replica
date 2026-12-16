import {
  Button,
  Dropdown,
  Empty,
  Input,
  Pagination,
  Popover,
  Select,
  Space,
  Table,
  Tooltip,
  type TableColumnsType,
} from 'antd';
import { useEffect, useState } from 'react';
import { SourceSignDialog } from '../esign/SourceSignDialog.js';
import { ViewHeading } from '../foundation/ViewHeading.js';
import { PageState } from '../foundation/PageState.js';
import { usePermissions } from '../foundation/Permissions.js';
import { useSession } from '../foundation/Session.js';
import { ui } from '../foundation/messages.js';
import { useRead } from '../part-time/useRead.js';
import { FormCommands } from '../foundation/forms/useCommandForm.js';
import { useCreateAccess, useOfferCreator, type Entry } from './OfferCreator.js';
import { useOfferEditor, useOfferAccess } from './OfferEditor.js';
import { OfferDetail } from './OfferDialogs.js';
import { m, toolbars, viewSpecs } from './messages.js';
import {
  actionLabels,
  displayValue,
  errorKind,
  filterFieldOf,
  filterOptions,
  listPath,
  object,
  openMail,
  pendingViews,
  readActions,
  visibleColumn,
  type Filters,
  type OfferListResult,
  type OfferRow,
  type View,
} from './model.js';

export function OfferList() {
  const session = useSession();
  return (
    <FormCommands key={JSON.stringify([session.tenantId, session.userId, session.identityKey])}>
      <OfferListReader />
    </FormCommands>
  );
}
function OfferListReader() {
  const [view, setView] = useState<View>('pending');
  const [filters, setFilters] = useState<Filters>({});
  const [page, setPage] = useState(1);
  const [detail, setDetail] = useState<string>();
  const [sign, setSign] = useState<string>();
  const permission = usePermissions(object);
  const allowedFilters = Object.fromEntries(Object.entries(filters).filter(([key]) => permission.field(key).visible));
  const result = useRead<OfferListResult>(listPath(view, page, allowedFilters));
  const error = result.error ?? permission.error;
  const { editor, creator, counts, fatal } = useOfferForms(result.refresh, error);
  if (editor.blocked || creator.blocked) return editor.blocked || creator.blocked;
  // 迟到拒权已失权的 Offer 不再显示（行、姓名、详情、签署），其余行和开着的表单不动。
  const shown = (id?: string) => !!id && !editor.lost.includes(id);
  const rows = (result.data?.items ?? []).filter((row) => !row.id || shown(row.id));
  const ready = !error && !result.loading && !permission.loading;
  const state = error ? <PageState kind={errorKind(error)} retry={result.refresh} /> : <PageState kind="loading" />;
  const changeFilters = (next: Filters) => {
    setFilters(next);
    setPage(1);
    setSign(undefined);
  };
  const switchView = (next: View) => {
    setView(next);
    changeFilters({});
    setDetail(undefined);
  };
  const visible = (label: string) => visibleColumn(label, (field) => permission.field(field).visible, rows);
  const act = (row: OfferRow, key: string) => {
    if (!row.id) return;
    if (key === 'edit' || key === 'editSync') editor.open({ action: key, id: row.id });
    if (key === 'sign') setSign(row.id);
    if (key === 'viewMail') openMail(row.id);
    if (key === 'view') setDetail(row.id);
  };
  return (
    <>
      <OfferToolbar view={view} ready={ready} open={creator.open} />
      <OfferViews view={view} switchView={switchView} counts={counts} />
      <section className="list-card">
        {editor.pending}
        <OfferFilters rows={rows} view={view} filters={allowedFilters} setFilters={changeFilters} visible={visible} />
        {!ready ? (
          state
        ) : (
          <>
            <Table<OfferRow>
              rowKey={(row) => row.id ?? `readonly-${rows.indexOf(row)}`}
              size="small"
              pagination={false}
              dataSource={rows}
              columns={offerColumns(view, visible, (row) => setDetail(row.id), act)}
              scroll={{ x: tableWidth(view, visible) }}
              locale={{
                emptyText: <Empty description={result.data?.hasDataPermission === false ? ui.noScope : ui.empty} />,
              }}
            />
            <OfferPager
              page={page}
              total={result.data?.total ?? 0}
              onChange={(next) => {
                setSign(undefined);
                setPage(next);
              }}
            />
          </>
        )}
      </section>
      {/* 表单不随列表重读卸载（P2-4）。可恢复的读取失败（503、断网）也留着草稿，重新加载后接着填（P2-7）；
          拒权、登录失效、未找到才收起。 */}
      {!fatal && editor.form}
      {!fatal && creator.form}
      {shown(sign) && <SourceSignDialog source={{ kind: 'offer', id: sign! }} onClose={() => setSign(undefined)} />}
      {shown(detail) && <OfferDetail key={detail} id={detail!} close={() => setDetail(undefined)} />}
    </>
  );
}
function useOfferForms(refresh: () => void, error: unknown) {
  // 可恢复的读取失败（503、断网）保留开着的表单：抽屉遮罩挡住列表上的“重新加载”，抽屉里另给重试入口（r4 P2-7②）。
  const recoverable = !!error && errorKind(error) === 'error';
  const notice = recoverable && (
    <Space>
      {ui.failed}
      <Button onClick={refresh}>{ui.retry}</Button>
    </Space>
  );
  const editor = useOfferEditor(refresh, notice);
  const [counts, refreshAll] = useCountedRefresh(refresh);
  const creator = useOfferCreator(refreshAll, editor.handOff, notice);
  // 拒权、登录失效、未找到时作废开着的表单，之后重试再遇临时失败也不挂回旧表单（r4 P2-7①）。
  const fatal = !!error && !recoverable;
  useEffect(() => {
    if (!fatal) return;
    editor.dismiss();
    creator.dismiss();
  }, [fatal]);
  return { editor, creator, counts, fatal };
}
// 新建改变各视图数量：数量各读各的 total，新建落定后与列表一起重读（P2-5）。
function useCountedRefresh(refresh: () => void) {
  const [counts, setCounts] = useState(0);
  const all = () => {
    refresh();
    setCounts((n) => n + 1);
  };
  return [counts, all] as const;
}
const tableWidth = (view: View, visible: (label: string) => boolean) =>
  viewSpecs
    .find((v) => v.key === view)!
    .columns.filter(([label]) => visible(label))
    .reduce((sum, [, width]) => sum + width, 188);
function OfferPager({ page, total, onChange }: { page: number; total: number; onChange(page: number): void }) {
  return (
    <div className="page-toolbar">
      <span>{m.total(total)}</span>
      <Space>
        <span>{m.pageSize}</span>
        <Pagination current={page} pageSize={15} total={total} showSizeChanger={false} onChange={onChange} />
      </Space>
    </div>
  );
}
type ToolbarProps = { view: View; ready: boolean; open(entry: Entry): void };
function OfferToolbar({ view, ready, open }: ToolbarProps) {
  const p = usePermissions(object);
  const canSend = ready && p.snapshot.objects[object]?.dataOperations.update === true;
  const create = useCreateAccess();
  const labels = toolbars[view]?.filter(
    (label) =>
      (label !== m.newOffer || create.offer) &&
      (label !== m.newIntern || create.intern) &&
      (label !== actionLabels.send || canSend),
  );
  return (
    <header className="page-heading">
      <ViewHeading title={m.title} />
      <Space wrap>{labels?.map((label) => toolbarButton(label, ready, open))}</Space>
    </header>
  );
}
function toolbarButton(label: string, ready: boolean, open: (entry: Entry) => void) {
  if (label === m.newIntern) return <InternEntries key={label} ready={ready} open={open} />;
  const create = label === m.newOffer;
  return (
    <Button
      key={label}
      type={create ? 'primary' : 'default'}
      disabled={!create || !ready}
      onClick={create ? () => open('offer') : undefined}
    >
      {label}
    </Button>
  );
}
// 原站下拉两项：新建实习生 / 校招生提前实习，同一实习准入（F-729）。
function InternEntries({ ready, open }: { ready: boolean; open(entry: Entry): void }) {
  const [intern, campus] = m.internEntries;
  const items = [
    { key: 'intern', label: intern },
    { key: 'campus_early_intern', label: campus },
  ];
  return (
    <Dropdown trigger={['click']} disabled={!ready} menu={{ items, onClick: ({ key }) => open(key as Entry) }}>
      <Button>{m.newIntern} ▾</Button>
    </Dropdown>
  );
}
function RowActions({ row, act }: { row: OfferRow; act(key: string): void }) {
  const { update } = useOfferAccess();
  const all = readActions(row);
  const show = (key: string) => update || !['edit', 'editSync'].includes(key);
  const primary = all.primary.filter(show);
  const menu = all.menu.filter(show);
  if (!row.id) return null;
  const enabled = (key: string) => ['view', 'viewMail', 'sign', 'edit', 'editSync'].includes(key);
  return (
    <Space size={0}>
      {primary.map((key) => (
        <Button key={key} type="link" size="small" disabled={!enabled(key)} onClick={() => act(key)}>
          {actionLabels[key]}
        </Button>
      ))}
      {menu.length > 0 && (
        <Dropdown
          trigger={['click']}
          menu={{
            items: menu.map((key) => ({ key, label: actionLabels[key], disabled: !enabled(key) })),
            onClick: ({ key }) => act(key),
          }}
        >
          <Button size="small" type="link" aria-label={m.actions}>
            ▾
          </Button>
        </Dropdown>
      )}
    </Space>
  );
}
function offerColumns(
  view: View,
  visible: (label: string) => boolean,
  open: (row: OfferRow) => void,
  act: (row: OfferRow, key: string) => void,
) {
  const spec = viewSpecs.find((v) => v.key === view)!;
  const columns: TableColumnsType<OfferRow> = spec.columns
    .filter(([label]) => visible(label))
    .map(([label, width]) => ({
      title: label,
      key: label,
      width,
      ellipsis: true,
      render: (_, row) =>
        label === '姓名' && row.id ? (
          <Button type="link" onClick={() => open(row)}>
            {displayValue(row, label)}
          </Button>
        ) : (
          displayValue(row, label)
        ),
    }));
  columns.push(
    {
      title: m.operation,
      key: 'actions',
      width: 164,
      fixed: view === 'all' ? undefined : 'right',
      render: (_, row) => <RowActions row={row} act={(key) => act(row, key)} />,
    },
    {
      title: (
        <Tooltip title={m.columnSettings}>
          <span aria-label={m.columnSettings}>⚙</span>
        </Tooltip>
      ),
      key: 'gear',
      width: 24,
      fixed: 'right',
      render: () => null,
    },
  );
  return columns;
}
/** 每个数量直接取该视图未筛选读口的 total，不用本页条数推算。 */
function ViewCount({ view }: { view: View }) {
  const result = useRead<OfferListResult>(listPath(view, 1, {}, 1));
  return <strong>{result.data?.total ?? m.empty}</strong>;
}
type ViewsProps = { view: View; switchView(view: View): void; counts: number };
function OfferViews({ view, switchView, counts }: ViewsProps) {
  const spec = viewSpecs.find((v) => v.key === view)!;
  return (
    <nav className="offer-views" aria-label={m.title}>
      <div className={`offer-view ${pendingViews.includes(view) ? 'offer-active' : ''}`}>
        <button aria-label={viewSpecs[0].label} aria-pressed={view === 'pending'} onClick={() => switchView('pending')}>
          <span>{viewSpecs[0].label}</span>
        </button>
        <div className="offer-pending-summary">
          <ViewCount key={counts} view={pendingViews.includes(view) ? view : 'pending'} />
          <Dropdown
            trigger={['click']}
            menu={{
              items: viewSpecs.slice(0, 4).map((v) => ({ key: v.key, label: v.label })),
              onClick: ({ key }) => switchView(key),
              selectedKeys: [view],
            }}
          >
            <Button size="small" type="text" aria-label="待发二级视图">
              {pendingViews.includes(view) ? spec.label : viewSpecs[0].label} ▾
            </Button>
          </Dropdown>
        </div>
      </div>
      {viewSpecs.slice(4).map((v) => (
        <div key={v.key} className={`offer-view ${view === v.key ? 'offer-active' : ''}`}>
          <button aria-label={v.label} aria-pressed={view === v.key} onClick={() => switchView(v.key)}>
            <span>{v.label}</span>
            <ViewCount key={counts} view={v.key} />
          </button>
        </div>
      ))}
    </nav>
  );
}
function OfferFilters({
  rows,
  view,
  filters,
  setFilters,
  visible,
}: {
  rows: OfferRow[];
  view: View;
  filters: Filters;
  setFilters(next: Filters): void;
  visible(label: string): boolean;
}) {
  const spec = viewSpecs.find((v) => v.key === view)!;
  return (
    <div className="page-filters">
      <Space wrap>
        {spec.filters
          .filter((label) => filterFieldOf(view, label) && visible(label))
          .map((label) => {
            const field = filterFieldOf(view, label)!;
            const selected = filters[field];
            return (
              <Popover
                key={label}
                trigger="click"
                content={
                  ['姓名', '个人邮箱'].includes(label) ? (
                    <Input
                      aria-label={label}
                      value={selected?.value ?? ''}
                      allowClear
                      onChange={(e) =>
                        setFilters({ ...filters, [field]: { value: e.target.value, label: e.target.value } })
                      }
                    />
                  ) : (
                    <Select
                      aria-label={label}
                      labelInValue
                      value={selected?.value ? selected : undefined}
                      allowClear
                      className="offer-filter-select"
                      options={filterOptions(rows, label)}
                      onChange={(value) => {
                        const next = { ...filters };
                        if (value) next[field] = { value: String(value.value), label: String(value.label) };
                        else delete next[field];
                        setFilters(next);
                      }}
                    />
                  )
                }
              >
                <Button type="text">
                  {label}
                  {selected?.value ? `：${selected.label}` : ''} ▾
                </Button>
              </Popover>
            );
          })}
        {Object.values(filters).some((v) => v.value) && (
          <Button type="link" onClick={() => setFilters({})}>
            {m.clear}
          </Button>
        )}
      </Space>
    </div>
  );
}
