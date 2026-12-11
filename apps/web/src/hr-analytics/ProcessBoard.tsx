import type { CSSProperties } from 'react';
import { Button } from 'antd';
import { APPROVAL_CATEGORIES, APPROVAL_CATEGORY_NAMES } from '@italent/domain';
import { PageState } from '../foundation/PageState.js';
import { useSession } from '../foundation/Session.js';
import { ReadOnlyReportTable } from '../hr-reports/ReportTable.js';
import { m as report } from '../hr-reports/messages.js';
import { cellText, pageSize, type Filters } from '../hr-reports/model.js';
import { organizationField, useCandidates, type OrgCandidate } from './BoardCandidates.js';
import { BoardChart, ChartItem } from './BoardCharts.js';
import { BoardDetailDrawer, BoardGroupSelector } from './BoardDetailDrawer.js';
import { BoardExport } from './BoardExport.js';
import { BoardQueryFilters } from './BoardQueryFilters.js';
import { BoardTrendChart } from './BoardTrendChart.js';
import { BoardReadFeedback, ReadState } from './ReadState.js';
import { BoardFrame, useBoardPng, type BoardProps } from './BoardPng.js';
import { m } from './messages.js';
import { asOfBounds, canRetryRead, organizationCandidatesUrl } from './model.js';
import {
  inFlightTable,
  isProcessRatio,
  isProcessStat,
  processDefaults,
  processDimension,
  processDrillLabel,
  processDetailTable,
  processDetailUrl,
  processMetrics,
  processOverviewUrl,
  processPoints,
  processResultFilters,
  processSections,
  processTrend,
  validProcessFilters,
  type ProcessComponent,
  type ProcessDetail,
  type ProcessDrill,
  type ProcessOverview,
  type ProcessPoint,
} from './process-model.js';
import { useBoardRead } from './useBoardRead.js';
import './hr-process.css';

const p = m.processBoard;
const dateFields = [
  { key: 'from', label: report.from, type: 'date', bounds: asOfBounds },
  { key: 'to', label: report.to, type: 'date', bounds: asOfBounds },
];
const categoryField = {
  key: 'category',
  label: p.category,
  options: APPROVAL_CATEGORIES.map((value) => ({ value, label: APPROVAL_CATEGORY_NAMES[value] })),
};

type Target = { component: ProcessComponent; filters: Filters; drill: ProcessDrill; pointKey?: string };
type ProcessRead = ReturnType<typeof useBoardRead<Target, ProcessOverview, ProcessDetail>>;
type OpenDrill = (drill: ProcessDrill, pointKey?: string) => void;

const trends = {
  inFlightByApprover: { kind: 'stacked', categoryWidth: 172, dimensionLabel: p.approverId },
  durationByWeek: { kind: 'line', categoryWidth: 95 },
  taskDurationByApprover: { kind: 'combo', categoryWidth: 172, dimensionLabel: p.approverId },
} as const;

const DIVERGING = new Set<string>(['submitLagByCategory', 'approveLagByCategory']);
const barStyle = (size: number) =>
  ({ '--point-size': `${size * 100}%`, '--point-color': 'var(--shell-primary)' }) as CSSProperties;

/** 7.2.17 / 7.2.19 的差值可为负（早于业务日期）：零轴居中，负值向左、正值向右。 */
function ProcessLagChart({ points, open }: { points: readonly ProcessPoint[]; open?(key: string): void }) {
  if (!points.length) return <p className="board-chart-empty">{m.empty}</p>;
  const scale = Math.max(...points.map(({ value }) => Math.abs(value ?? 0)));
  return (
    <div className="board-chart board-chart-bar hr-process-diverging">
      <ul>
        {points.map((point) => {
          const value = point.value ?? 0;
          return (
            <li key={point.key} style={barStyle(scale ? Math.abs(value) / scale / 2 : 0)}>
              <ChartItem point={point} open={open && (() => open(point.key))}>
                <span className="board-chart-label" title={point.label}>
                  {point.label}
                </span>
                <span className={`board-chart-mark${value < 0 ? ' hr-process-negative' : ''}`} aria-hidden="true">
                  <span />
                </span>
                <span className="board-chart-number">{point.text}</span>
              </ChartItem>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * 比率卡按「条/表」（docs/08_设计/R2-T10 §4.4）：分组 × 占比 / 分子 / 分母，每格一个独立按钮，
 * 分子等于分母时也不会互相遮挡。
 */
function ProcessRatioTable({
  categories,
  series,
  dimension = m.trendPeriod,
  open,
}: ReturnType<typeof processTrend> & { dimension?: string; open?(key: string): void }) {
  if (!categories.length) return <p className="board-chart-empty">{m.empty}</p>;
  const rows = categories.map(({ key, label }) => ({
    key,
    label,
    cells: series.flatMap(({ key: field, points }) =>
      points.filter(({ category }) => category === key).map((point) => ({ field, point })),
    ),
  }));
  return (
    <div className="board-chart hr-process-ratio">
      <table>
        <thead>
          <tr>
            <th scope="col">{dimension}</th>
            {series.map(({ key, label }) => (
              <th scope="col" key={key}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ key, label, cells }) => (
            <tr key={key}>
              <th scope="row">{label}</th>
              {cells.map(({ field, point }) => (
                <td key={point.key} className={field === 'rate' ? 'hr-process-rate' : undefined}>
                  <ChartItem point={point} open={open && (() => open(point.key))}>
                    {field === 'rate' && (
                      <span className="board-chart-mark" aria-hidden="true">
                        <span style={barStyle(Math.min(1, Math.max(0, point.value ?? 0)))} />
                      </span>
                    )}
                    <span className="board-chart-number">{point.text}</span>
                  </ChartItem>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ProcessChart({ component, open }: { component: ProcessComponent; open?: OpenDrill }) {
  const allPoints = processPoints(component);
  const points = component.code === 'lateApprovalByApprover' ? allPoints.slice(0, 10) : allPoints;
  const trend = trends[component.code as keyof typeof trends];
  const ratio = isProcessRatio(component);
  const data = (trend || ratio) && processTrend(component, points);
  const openPoint =
    open &&
    ((key: string) => {
      const point = (data ? data.series.flatMap((item) => item.points) : points).find((item) => item.key === key);
      if (point) open(point.drill, point.option ?? point.key);
    });
  if (ratio && data) return <ProcessRatioTable {...data} dimension={processDimension(component)} open={openPoint} />;
  if (trend && data) return <BoardTrendChart {...trend} {...data} open={openPoint} />;
  if (DIVERGING.has(component.code)) return <ProcessLagChart points={points} open={openPoint} />;
  return <BoardChart kind="bar" points={points} open={openPoint} />;
}

function ProcessMetrics({ component, open }: { component: ProcessComponent; open?: OpenDrill }) {
  return (
    <div className="hr-process-metrics">
      {processMetrics(component).map(({ label, value, text = cellText('value', value), drill }) => {
        return (
          <ChartItem key={label} point={{ key: label, label, value, text }} open={open && drill && (() => open(drill))}>
            <span>{label}</span>
            <strong>{text}</strong>
          </ChartItem>
        );
      })}
    </div>
  );
}

function ProcessList({ board }: { board: ProcessRead }) {
  const { timezone } = useSession();
  const { inline, inlinePage, waiting, noScope, changeInlinePage } = board;
  if (inline.loading || inline.error) {
    return (
      <ReadState
        loading={inline.loading}
        error={inline.error}
        detail
        missing={m.componentMissing}
        waiting={waiting}
        retry={canRetryRead(inline.error) ? () => changeInlinePage(inlinePage) : undefined}
      />
    );
  }
  return (
    <ReadOnlyReportTable
      table={inFlightTable(inline.data, timezone)}
      page={inline.data?.page ?? inlinePage}
      pageSize={inline.data?.pageSize ?? pageSize}
      rowId="id"
      paginationDisabled={waiting || noScope}
      scrollY={360}
      changePage={changeInlinePage}
      emptyText={m.empty}
    />
  );
}

function ProcessCard({
  component,
  board,
  open,
}: {
  component: ProcessComponent;
  board: ProcessRead;
  open?: OpenDrill;
}) {
  const { code, name } = component;
  const list = code === 'inFlightList';
  const download = list && !board.detailDrawer.open ? board.inlineExport : undefined;
  const metrics = isProcessStat(component);
  const chart = !list && (!metrics || code === 'inFlightAbnormal' || isProcessRatio(component));
  return (
    <article
      aria-label={name}
      className={`hr-structure-card${list || code === 'inFlightByApprover' ? ' hr-process-wide' : ''}${
        metrics ? ' hr-structure-stat' : ''
      }`}
    >
      <header>
        <h3>{name}</h3>
        {!list && !metrics && (
          <Button
            type="link"
            aria-label={m.viewDetails}
            data-board-png="exclude"
            disabled={!open}
            onClick={() => open?.({})}
          >
            {m.viewDetails}
          </Button>
        )}
      </header>
      {download && <BoardExport key={download.key} {...download.file} disabled={board.waiting} />}
      {metrics && <ProcessMetrics component={component} open={open} />}
      {list && <ProcessList board={board} />}
      {chart && <ProcessChart component={component} open={open} />}
    </article>
  );
}

function ProcessDetails({
  board,
  department,
}: {
  board: ProcessRead;
  department: ReturnType<typeof organizationField>;
}) {
  const { data, detail, selected, waiting } = board;
  if (!selected) return null;
  const { component, filters, pointKey, drill } = selected.target;
  const points = processPoints(component);
  // 比率组件换分组时保留分子 / 分母的命中条件，只改 group
  const kept = isProcessRatio(component) && drill.hit !== undefined ? { hit: drill.hit } : {};
  const category = categoryField.options.find(({ value }) => value === filters.category)?.label;
  const departmentText = filters.departmentId && department.appliedText?.(filters.departmentId, filters);
  return (
    <BoardDetailDrawer
      title={component.name}
      asOf={selected.asOf}
      read={detail}
      download={board.detailExport}
      table={detail.data?.hasDataPermission ? processDetailTable(detail.data) : undefined}
      missing={m.componentMissing}
      controls={
        data?.hasDataPermission && (
          <>
            <p>
              {[
                p.window(filters.from!, filters.to!),
                category && `${p.category} ${category}`,
                departmentText,
                processDrillLabel(component, drill),
              ]
                .filter(Boolean)
                .join('，')}
            </p>
            <BoardGroupSelector
              options={points}
              group={pointKey}
              disabled={waiting}
              change={(key) => {
                const point = points.find((item) => item.key === key);
                board.changeDetail({
                  ...selected,
                  target: { ...selected.target, pointKey: point?.key, drill: { ...point?.drill, ...kept } },
                  page: 1,
                });
              }}
            />
          </>
        )
      }
      waiting={waiting}
      drawer={board.detailDrawer}
      changePage={(page) => board.changeDetail({ ...selected, page })}
      retry={() => board.changeDetail(selected)}
    />
  );
}

export function ProcessBoard({ title, today, refresh }: BoardProps) {
  const board = useBoardRead<Target, ProcessOverview, ProcessDetail>(
    processDefaults(today),
    processOverviewUrl,
    ({ target, page }) => processDetailUrl(target.component.code, target.filters, page, target.drill),
    'process',
    (data, filters, page) =>
      data.components.some(({ code }) => code === 'inFlightList')
        ? processDetailUrl('inFlightList', processResultFilters(filters, data), page, {})
        : null,
  );
  const { data, read, waiting, forbidden, login } = board;
  const candidates = useCandidates<OrgCandidate>(
    forbidden || login ? null : organizationCandidatesUrl('HrProcessDashboard', data?.asOf ?? today),
  );
  const department = organizationField(candidates, 'departmentId', p.department, null);
  const applied = data && processResultFilters(board.filters, data);
  const png = useBoardPng(title, board);
  if (login)
    return (
      <BoardFrame heading={title} png={png}>
        <PageState kind="login" />
      </BoardFrame>
    );

  return (
    <BoardFrame heading={title} png={png}>
      {!forbidden && (
        <div className="list-card hr-dashboard-filters">
          <BoardQueryFilters
            fields={[...dateFields, categoryField, department]}
            memory={board.memory}
            busy={read.loading}
            submitDisabled={waiting}
            applied={applied}
            validate={validProcessFilters}
            apply={(filters, customDates) =>
              board.apply({ ...filters, asOf: applied?.asOf ?? board.filters.asOf! }, customDates)
            }
          />
        </div>
      )}
      <BoardReadFeedback board={board} refresh={refresh} />
      {data &&
        applied &&
        processSections(data.components).map(({ module, items }) => (
          <section key={module} className="hr-dashboard-section hr-process-section">
            <h2>{p[module]}</h2>
            <div className="hr-structure-grid">
              {items.map((component) => (
                <ProcessCard
                  key={component.code}
                  component={component}
                  board={board}
                  open={
                    data.hasDataPermission && !waiting
                      ? (drill, pointKey) =>
                          board.changeDetail({
                            target: { component, filters: applied, drill, pointKey },
                            asOf: data.asOf,
                            page: 1,
                          })
                      : undefined
                  }
                />
              ))}
            </div>
          </section>
        ))}
      <ProcessDetails board={board} department={department} />
    </BoardFrame>
  );
}
