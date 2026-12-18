import { Alert, Button, Space } from 'antd';
import { useMemo, useState } from 'react';
import type { PersonnelReport } from '@italent/domain';
import { ApiError } from '../foundation/client.js';
import { tenantDate } from '../foundation/dates.js';
import { PageState } from '../foundation/PageState.js';
import { usePermissions } from '../foundation/Permissions.js';
import type { ServerSnapshot } from '../foundation/permission-snapshot.js';
import { useSession } from '../foundation/Session.js';
import type { DepartmentContext } from './DepartmentFilter.js';
import { descriptions, m, movementDescriptions } from './messages.js';
import {
  cellText,
  errorText,
  initialFilters,
  movement,
  movementResultFilters,
  reportUrl,
  rosterFilters,
  rosterResultFilters,
  statistical,
  structureReport,
  type Column,
  type Filters,
  type MovementCapabilities,
  type ReportData,
  type ReportFailure,
  type Row,
} from './model.js';
import { ReportExport } from './ReportExport.js';
import { ReportFilters } from './ReportFilters.js';
import { ReportReadState, useReportRetryWait } from './ReportReadState.js';
import { ReportTable } from './ReportTable.js';
import { StatExport } from './StatExport.js';
import { useReportRead } from './useReportRead.js';
import './hr-reports.css';

const noColumns: Column[] = [];
const statusOf = (error: unknown) => (error instanceof ApiError ? error.status : undefined);
type OrganizationStep = { id: string; label: string };

export function ReportView({
  report,
  title = report.name,
  back,
}: {
  report: PersonnelReport;
  title?: string;
  back?: () => void;
}) {
  const session = useSession();
  return (
    <ReportContent
      key={JSON.stringify([session.tenantId, session.identityKey, report.code])}
      report={report}
      title={title}
      back={back}
    />
  );
}

function useReportQuery(report: PersonnelReport, stat: boolean, departmentObject: DepartmentContext['object']) {
  const session = useSession();
  const today = session.today ?? tenantDate(new Date(), session.timezone);
  const [initial] = useState(() => initialFilters(report.code, today));
  const [query, setQuery] = useState({ filters: initial, page: 1, generation: 0, trail: [] as OrganizationStep[] });
  const [exportFailure, setExportFailure] = useState<ReportFailure>();
  const [permissionAttempt, retryPermission] = useState(0);
  const exportStatus = statusOf(exportFailure?.error);
  const parentId = query.trail.at(-1)?.id;
  const readFilters = parentId ? { ...query.filters, parentId } : query.filters;
  const readPath = stat && exportStatus === 403 ? null : reportUrl(report, readFilters, query.page);
  const read = useReportRead<ReportData>(readPath, query.generation);
  const files = useMemo(() => new AbortController(), [read.key, query.page]);
  const readStatus = statusOf(read.error);
  const permissionDenied = stat && (readStatus === 403 || exportStatus === 403);
  const permission = useReportRead<ServerSnapshot>(
    permissionDenied ? '/api/tenant/permission/me/snapshot' : null,
    permissionAttempt,
  );
  const permissionReady = permission.data?.apps.some(
    (app) => app.visible && app.entryObjects.includes(`TenantBase.${departmentObject}`),
  );
  const waiting = useReportRetryWait(
    Math.max(read.failure?.retryAt ?? 0, exportFailure?.retryAt ?? 0, permission.failure?.retryAt ?? 0),
  );
  const queryBlocked = waiting || (permissionDenied && !permissionReady);

  function request(filters: Filters, page: number, trail = query.trail) {
    if (queryBlocked) return;
    files.abort();
    setExportFailure(undefined);
    setQuery((current) => ({ filters, page, trail, generation: current.generation + 1 }));
  }

  function changeLocalPage(page: number) {
    if (page === query.page) return;
    files.abort();
    setQuery((current) => ({ ...current, page }));
  }

  function onExportFailure(failure?: ReportFailure) {
    if (stat && [401, 403].includes(statusOf(failure?.error) ?? 0)) files.abort();
    setExportFailure(failure);
  }

  return {
    initial,
    query,
    read,
    readStatus,
    waiting,
    exportFailure,
    exportStatus,
    onExportFailure,
    files,
    parentId,
    permission,
    permissionDenied,
    retryPermission: () => retryPermission((attempt) => attempt + 1),
    queryBlocked,
    request,
    changeLocalPage,
  };
}

function useReportPage(report: PersonnelReport) {
  const roster = report.code === 'roster';
  const structure = structureReport(report.code);
  const isMovement = movement(report.code);
  const stat = structure || isMovement;
  const checksAccess = roster || stat;
  const departmentObject: DepartmentContext['object'] = structure ? 'HrStructureReport' : 'HrMovementReport';
  const state = useReportQuery(report, stat, departmentObject);
  const { read, readStatus, exportStatus, permissionDenied, query, request, changeLocalPage } = state;
  const [lastColumns, setLastColumns] = useState(noColumns);
  const [lastCapabilities, setLastCapabilities] = useState<MovementCapabilities>();
  const loginRequired = checksAccess && (readStatus === 401 || exportStatus === 401);
  const exportDenied = checksAccess && exportStatus === 403;
  const data = permissionDenied || exportDenied || loginRequired ? undefined : read.data;
  const rosterPage = roster && data && 'items' in data ? data : undefined;
  const reported = data && 'items' in data ? data.columns : undefined;
  const movementData = isMovement && data && 'tables' in data ? data : undefined;

  // 同一权限周期内只保留表单所需的列元数据，便于修改失败的查询条件。
  const clearColumns = exportDenied || loginRequired || readStatus === 403 || readStatus === 404;
  const knownColumns = clearColumns ? noColumns : reported;
  if (roster && knownColumns && lastColumns !== knownColumns) setLastColumns(knownColumns);
  const columns = roster ? (knownColumns ?? lastColumns) : (reported ?? noColumns);
  const reportedCapabilities = movementData ? movementData.capabilities : lastCapabilities;
  const capabilities = clearColumns ? undefined : reportedCapabilities;
  if (capabilities !== lastCapabilities) setLastCapabilities(capabilities);
  const resultFilters = rosterPage ? rosterResultFilters(query.filters, rosterPage) : undefined;
  const filtersChanged = Boolean(rosterPage && !resultFilters);
  const resultDate = structure && data && 'asOf' in data ? data.asOf : undefined;
  const fixedFilters = resultDate ? { ...query.filters, asOf: resultDate } : query.filters;
  const responseFilters = movementData ? movementResultFilters(query.filters, movementData) : fixedFilters;
  const applied = roster ? resultFilters : responseFilters;

  function changePage(page: number) {
    if (stat) changeLocalPage(page);
    else request(applied ?? query.filters, page);
  }

  return {
    ...state,
    roster,
    structure,
    isMovement,
    columns,
    capabilities,
    loginRequired,
    exportDenied,
    data,
    filtersChanged,
    applied,
    resultFilters,
    departmentObject,
    changePage,
    departmentsAllowed: !permissionDenied,
    showHierarchy: !permissionDenied && readStatus !== 404,
    canRetry: !checksAccess || readStatus === undefined || [0, 429, 500, 502, 503].includes(readStatus),
  };
}

function ReportContent({ report, title, back }: { report: PersonnelReport; title: string; back?: () => void }) {
  const result = useReportPage(report);
  const {
    roster,
    structure,
    isMovement,
    columns,
    capabilities,
    initial,
    query,
    read,
    waiting,
    loginRequired,
    exportDenied,
    data,
    applied,
    exportFailure,
    permission,
    permissionDenied,
    retryPermission,
    queryBlocked,
    departmentObject,
    request,
    canRetry,
    departmentsAllowed,
  } = result;
  if (loginRequired || statusOf(permission.error) === 401) return <PageState kind="login" />;

  const description = isMovement && !back ? movementDescriptions[report.code] : descriptions[report.code];
  // 权限变动后丢弃筛选草稿。只有操作者显式查询才能再次生成可下载结果。
  const filterKey = JSON.stringify([
    permissionDenied,
    capabilities?.employType,
    capabilities?.recordStart,
    capabilities?.groupBy,
  ]);
  const filterBase = permissionDenied ? initial : (applied ?? query.filters);
  return (
    <section className="list-page">
      <header className="page-heading">
        <h1>{title}</h1>
        <ReportActions report={report} back={back} result={result} />
      </header>
      <div className="list-card hr-report-content">
        {description && <p>{description}</p>}
        {isMovement && back && <p>{m.movementHint}</p>}
        {roster && <p>{m.rosterPopulation}</p>}
        <ReportFilters
          key={filterKey}
          code={report.code}
          initial={filterBase}
          columns={columns}
          capabilities={capabilities}
          busy={read.loading || permission.loading}
          blocked={queryBlocked}
          applied={(structure || isMovement) && data ? applied : result.resultFilters}
          departments={
            structure || isMovement
              ? {
                  allowed: departmentsAllowed,
                  committed: permissionDenied ? initial : query.filters,
                  object: departmentObject,
                }
              : undefined
          }
          apply={(filters) => request(roster ? rosterFilters(filters, columns) : filters, 1, [])}
        />
        <ReportReadState
          loading={read.loading}
          error={read.error}
          waiting={waiting}
          retry={canRetry ? () => request(query.filters, query.page) : undefined}
        />
        {permission.failure && (
          <ReportReadState loading={false} error={permission.error} waiting={waiting} retry={retryPermission} />
        )}
        {exportDenied && <Alert type="error" role="alert" message={errorText(exportFailure?.error, true)} />}
        <ReportResults report={report} result={result} />
      </div>
    </section>
  );
}

function ReportResults({ report, result }: { report: PersonnelReport; result: ReturnType<typeof useReportPage> }) {
  const { code } = report;
  const { tenantId } = useSession();
  const {
    applied,
    changePage,
    data,
    files,
    filtersChanged,
    onExportFailure,
    query,
    read,
    request,
    showHierarchy,
    waiting,
  } = result;
  const flow = code === 'flow';
  const { trail } = query;

  function drill(next: OrganizationStep[]) {
    request(applied ?? query.filters, 1, next);
  }

  function renderOrganization({ _organizationId: id, _label: label }: Row) {
    if (typeof label !== 'string') return cellText('_label', label);
    // 服务端可能返回直属人员所在的本级行。已在路径上的组织不应重复进入。
    if (typeof id !== 'string' || id === tenantId || trail.some((step) => step.id === id)) return label;
    return (
      <Button type="link" size="small" disabled={waiting} onClick={() => drill([...trail, { id, label }])}>
        {label}
      </Button>
    );
  }

  return (
    <>
      {flow && showHierarchy && trail.length > 0 && (
        <OrganizationBreadcrumb trail={trail} waiting={waiting} navigate={drill} />
      )}
      {filtersChanged && <Alert type="info" role="status" message={m.filtersChanged} />}
      {data && !filtersChanged && (
        <>
          {data.hasDataPermission === false && <Alert type="info" message={m.noScope} />}
          <ReportTable
            code={code}
            data={data}
            page={query.page}
            paginationDisabled={waiting}
            drilled={trail.length > 0}
            renderLabel={flow ? renderOrganization : undefined}
            changePage={changePage}
            outflowActions={
              code === 'outflow' && applied
                ? (table, page) => (
                    <StatExport
                      key={JSON.stringify([read.key, table, page])}
                      report={report}
                      filters={applied}
                      table={table}
                      scope={files.signal}
                      disabled={waiting}
                      onFailure={onExportFailure}
                    />
                  )
                : undefined
            }
          />
        </>
      )}
    </>
  );
}

function OrganizationBreadcrumb({
  trail,
  waiting,
  navigate,
}: {
  trail: OrganizationStep[];
  waiting: boolean;
  navigate(trail: OrganizationStep[]): void;
}) {
  const steps = [{ id: '', label: m.organization }, ...trail];
  return (
    <nav aria-label={m.organizationHierarchy}>
      <Space split={<span aria-hidden>/</span>}>
        {steps.map(({ id, label }, index) =>
          index === steps.length - 1 ? (
            <span key={id} aria-current="location">
              {label}
            </span>
          ) : (
            <Button
              key={id}
              type="link"
              size="small"
              disabled={waiting}
              onClick={() => navigate(trail.slice(0, index))}
            >
              {label}
            </Button>
          ),
        )}
      </Space>
    </nav>
  );
}

function ReportActions({
  report,
  back,
  result,
}: {
  report: PersonnelReport;
  back?: () => void;
  result: ReturnType<typeof useReportPage>;
}) {
  const { read, data, applied, query, parentId, files, waiting, exportDenied, exportFailure, onExportFailure } = result;
  const isStat = statistical(report.code);
  const permission = usePermissions(isStat ? undefined : 'TenantBase.HrRoster');
  const canExport = !permission.loading && !permission.error && permission.can('export', 'list');
  return (
    <Space>
      {back && <Button onClick={back}>{m.back}</Button>}
      {isStat && report.code !== 'outflow' && data && applied && (
        <StatExport
          key={JSON.stringify([read.key, query.page])}
          report={report}
          filters={parentId ? { ...applied, parentId } : applied}
          scope={files.signal}
          disabled={waiting}
          onFailure={onExportFailure}
        />
      )}
      {!isStat && data && applied && canExport && (
        <ReportExport key={read.key} report={report} filters={applied} disabled={waiting} onFailure={onExportFailure} />
      )}
      {!exportDenied && exportFailure && <span role="alert">{errorText(exportFailure.error, true)}</span>}
    </Space>
  );
}
