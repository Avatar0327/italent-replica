/**
 * 人员流动分析看板（B50）与流动情况报表（B54）的路由（R2 BE-13b，规格 35“补充：BE-13…”、“流动情况各报表的算法”）：
 * - GET /api/tenant/analytics/hr-movement?asOf=&conditions=&linkage=：6.25～6.32、3.1.36（近 12 个月相对 asOf）；
 * - GET …/hr-movement/components/:code?group=&page=&pageSize=：构成数字（或某个分组）的人员明细，分页；
 * - GET …/hr-movement/components/:code/export：授权明细全量 CSV，成功交付前写操作日志（F-547）；
 * - GET …/hr-movement/reports/:report?asOf=&year=&month=&departmentId=&parentId=：六个页签的行 × 列。
 * - GET …/hr-movement/reports/:report/export：员工流动、流入、流出和组织编制 CSV（F-605 §7），各月 / 各机构 XLSX（F-482）。
 * 看板对象 TenantBase.HrMovement、报表对象 TenantBase.HrMovementReport，各自的查看权与数据范围。
 */
import { adminRegions, and, asc, eq, inArray, withTenant, type Tx } from '@italent/db';
import {
  HR_MOVEMENT_COMPONENTS,
  HR_MOVEMENT_OBJECT,
  HR_MOVEMENT_REPORT_OBJECT,
  HR_MOVEMENT_REPORTS,
  ROSTER_EXPORT_MAX_ROWS,
  movementMonths,
  type HrMovementReportCode,
} from '@italent/domain';
import type { Context, Hono } from 'hono';
import { AppError } from '../../errors.js';
import { exportStatReport, exportMode } from './stat-report-export.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantEnv } from '../../tenant-context.js';
import { countCapacities } from '../establishment/capacity-read.js';
import { exportLimitResponse } from '../hr-analysis/roster-csv.js';
import { pageQuery } from '../job/context.js';
import { authorizeInTransaction, resolveModuleScopeInTransaction } from '../permission/module-access.js';
import { objectContext } from '../permission/module-route-access.js';
import { registerPersonScopedObject } from '../permission/scope-resolver.js';
import type { BoardOutlet } from './board-query.js';
import { COMPONENT_EXPORT_PAGE, exportComponent, validateComponentExportQuery } from './component-export.js';
import { resolveNameDisclosure, withPersonOrgNames } from './name-disclosure.js';
import { analyticsScope } from './hr-dashboard-routes.js';
import { loadEstablishment, loadExitDictionaries, loadMovement, type MovementPerson } from './hr-movement.js';
import {
  filterMovement,
  filterMovementRows,
  movementComponents,
  movementLookupsByComponent,
  movementMembers,
  type Member,
  type MovementLookup,
} from './hr-movement-board.js';
import { movementBoardQuery, movementDepartmentPredicate, requireMovementDepartment } from './hr-movement-query.js';
import { movementSourceAccess, type MovementGroup } from './hr-movement-cohort.js';
import { isMovementWorkbook, movementReportQuery, periodOf, requireOutflowTable } from './hr-movement-report-query.js';
import { establishmentTable, movementReport, reportWindow, type ReportPeriod } from './hr-movement-report.js';
import { exportReportCsv } from './stat-report-csv.js';
import { institutionSheet, monthlySheet } from './stat-report-layout.js';
import { jobDictionary, orgTree } from './hr-structure.js';
import { groupQuery, uuidQuery } from './hr-structure-routes.js';

export const HR_MOVEMENT_BASE = '/api/tenant/analytics/hr-movement';

// 人员类统计按员工归属裁剪（与人事看板同口径，AC-HA-05）
registerPersonScopedObject(HR_MOVEMENT_OBJECT);
registerPersonScopedObject(HR_MOVEMENT_REPORT_OBJECT);

type Analytics = Awaited<ReturnType<typeof analyticsScope>>;

async function boardContext(c: Context<TenantEnv>, deps: TenantRouteDeps) {
  const base = await objectContext(c, deps, HR_MOVEMENT_OBJECT, 'view');
  return base;
}

async function boardReadContext(
  c: Context<TenantEnv>,
  deps: TenantRouteDeps,
  base: Awaited<ReturnType<typeof boardContext>>,
  outlet: BoardOutlet,
) {
  const query = movementBoardQuery(c, outlet);
  return { query, ...(await analyticsScope(c, deps, base, HR_MOVEMENT_OBJECT)) };
}

async function reportContext(c: Context<TenantEnv>, deps: TenantRouteDeps) {
  const base = await objectContext(c, deps, HR_MOVEMENT_REPORT_OBJECT, 'view');
  return analyticsScope(c, deps, base, HR_MOVEMENT_REPORT_OBJECT);
}

/**
 * 近 12 个月的行集、组织树与编制；部门筛选（含下级）先于一切计算。asOf 在 0001 年时近 12 个月早于公元 1 年，
 * 算不了，报 400（审查 P2-6）。离职按离职生效日归月（B50，DEC-729）。编制只有看板与 3.1.36 明细加载
 * （withEstablishment），其余组件明细不读编制，编制数据异常也不影响它们。
 * 明细通过 finish 在候选复核与取数的同一个只读快照内分页和取名（F-542 合 main 返工）。
 */
function loadBoard<T>(
  deps: TenantRouteDeps,
  ctx: Awaited<ReturnType<typeof boardReadContext>>,
  withEstablishment: boolean,
  finish: (tx: Tx, lookup: ReturnType<typeof movementLookupsByComponent>) => T,
) {
  const { base, scope, asOf, query } = ctx;
  const months = movementMonths(asOf);
  if (!months) throw new AppError('VALIDATION_FAILED', 'asOf 过早，近 12 个月超出可统计的日期范围');
  const days = months.flatMap((m) => [m.start, m.end]);
  const window = { days, from: months[0]!.start, to: asOf, exitDating: 'effectiveDate' as const };
  return withTenant(
    deps.db,
    base.tenantId,
    async (tx) => {
      const [department] = query.conditions;
      await requireMovementDepartment(tx, base.tenantId, asOf, department);
      const tree = await orgTree(tx, base.tenantId, asOf);
      const data = await loadMovement(tx, { tenantId: base.tenantId, asOf, scope }, window);
      const inside = department && movementDepartmentPredicate(tree, department);
      const establishment = withEstablishment ? await loadEstablishment(tx, { ...base, scope }, asOf) : [];
      const lookup: MovementLookup = {
        months,
        tree,
        data: inside ? filterMovementRows(data, inside) : data,
        // 编制对象与对象里的实有人员都按同一部门谓词裁剪：占编范围只定谁占编，不能绕过请求的部门条件
        establishment: inside
          ? establishment
              .filter((e) => inside({ departmentId: e.orgId }))
              .map((e) => ({ ...e, occupants: e.occupants.filter(inside) }))
          : establishment,
      };
      return finish(tx, movementLookupsByComponent(lookup, query.linkage));
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

function componentQuery(c: Context, outlet: 'detail' | 'export') {
  const component = HR_MOVEMENT_COMPONENTS.find((item) => item.code === c.req.param('code'));
  // DEC-970：F-544 修正正式人群后，由后合入片开放 6.32 下载并补与 D 的正向对照。
  if (!component || (outlet === 'export' && component.code === '6.32')) {
    throw new AppError('NOT_FOUND', '组件不存在');
  }
  const group = groupQuery(c);
  if (group === undefined && (component.kind === 'series' || component.kind === 'table')) {
    throw new AppError('VALIDATION_FAILED', '按月或按编制对象统计的组件须指定 group（月份或编制对象）');
  }
  return { component, group };
}

function projectMember(m: Member) {
  return { id: m.employeeId, employeeId: m.employeeId, organizationId: m.departmentId };
}

const ESTABLISHMENT_QUERY_KEYS = ['asOf', 'year', 'departmentId'];
function validateEstablishmentQuery(c: Context) {
  validateComponentExportQuery(c, ESTABLISHMENT_QUERY_KEYS, '组织编制查询包含不支持或重复的参数');
}

/** 页面与文件共用候选及投影。新增任职权限与报表范围在同一个租户读快照内解析。 */
function reportTables(
  c: Context<TenantEnv>,
  deps: TenantRouteDeps,
  ctx: Analytics,
  code: Exclude<HrMovementReportCode, 'establishment'>,
  query: ReturnType<typeof movementReportQuery>,
) {
  const { base, asOf } = ctx;
  const { period, departmentId, parentId, filters, groupBy, table } = query;
  return withTenant(
    deps.db,
    base.tenantId,
    async (tx) => {
      const scope = await currentReportScope(c, deps, tx);
      const cohort = await movementSourceAccess(tx, deps, base, code, filters, groupBy);
      if (table !== undefined) requireOutflowTable(table, groupBy);
      const a = { tenantId: base.tenantId, asOf, scope, cohort };
      const tree = await orgTree(tx, base.tenantId, asOf);
      const window = reportWindow(code, period);
      const data = filterMovement(await loadMovement(tx, a, window), tree, departmentId);
      const dictionary =
        code === 'inflow' || code === 'outflow'
          ? await featureDictionary(
              tx,
              base.tenantId,
              asOf,
              groupBy ?? 'sequence',
              data.window[code === 'inflow' ? 'hires' : 'exits'],
            )
          : [];
      const tables = movementReport(code, period, {
        tree,
        grouping: { groupBy: groupBy ?? 'sequence', dictionary },
        exitDictionaries:
          code === 'outflow' ? await loadExitDictionaries(tx, base.tenantId) : { types: [], reasons: [] },
        data,
        parentId,
      });
      return { tables, hasDataPermission: scope.hasDataPermission, capabilities: cohort.capabilities, filters };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

/** F-605 §6.1：只有已获准的代表事件参与新增名称解析。 */
async function featureDictionary(
  tx: Tx,
  tenantId: string,
  asOf: string,
  groupBy: MovementGroup,
  events: readonly MovementPerson[],
) {
  if (groupBy === 'sequence') return jobDictionary(tx, tenantId, asOf, 'sequence');
  const ids = [...new Set(events.flatMap(({ groupValue }) => (groupValue?.value == null ? [] : [groupValue.value])))];
  if (groupBy === 'level') return jobDictionary(tx, tenantId, asOf, 'level', ids);
  if (!ids.length) return [];
  const provinces = await tx
    .select({ id: adminRegions.code, name: adminRegions.name })
    .from(adminRegions)
    .where(and(eq(adminRegions.level, 1), inArray(adminRegions.code, ids)))
    .orderBy(asc(adminRegions.code));
  // 组合外键要求每个非空工作地指向省级字典。字典异常按存储失败处理。
  if (provinces.length !== ids.length) throw new AppError('INTERNAL_ERROR', '工作地省份字典不一致');
  return provinces;
}

async function currentReportScope(c: Context<TenantEnv>, deps: TenantRouteDeps, tx: Tx) {
  const inTenant = { ...deps, authorize: authorizeInTransaction(deps.authorize, tx) };
  const base = await objectContext(c, inTenant, HR_MOVEMENT_REPORT_OBJECT, 'view');
  return resolveModuleScopeInTransaction(
    deps,
    base,
    tx,
    HR_MOVEMENT_REPORT_OBJECT,
    `${HR_MOVEMENT_REPORT_OBJECT}.list`,
  );
}

function loadEstablishmentReport(deps: TenantRouteDeps, ctx: Analytics, period: ReportPeriod, departmentId?: string) {
  const { base, scope } = ctx;
  const day = reportWindow('establishment', period).to;
  return withTenant(
    deps.db,
    base.tenantId,
    async (tx) => {
      // 后续的组织划转不能改写历史实有。部门、容量及占编规则在同一份期末日快照中读取。
      const tree = await orgTree(tx, base.tenantId, day);
      const orgIds = departmentId ? tree.subtree(departmentId) : undefined;
      const count = await countCapacities(tx, base.tenantId, day, { scope, covering: day, orgIds });
      // 非空结果还要写一行合计。计数与取行沿用相同的授权和部门谓词。
      if (count >= ROSTER_EXPORT_MAX_ROWS) return { table: null, count };
      const rows = await loadEstablishment(tx, { ...base, scope }, day, { orgIds, count });
      return { table: establishmentTable(tree, rows), count };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

async function exportEstablishmentCsv(c: Context<TenantEnv>, deps: TenantRouteDeps, ctx: Analytics) {
  validateEstablishmentQuery(c);
  const period = periodOf(c, ctx.asOf);
  const departmentId = uuidQuery(c, 'departmentId');
  const { table, count } = await loadEstablishmentReport(deps, ctx, period, departmentId);
  if (!table) return exportLimitResponse(c, count + 1);
  return exportReportCsv(
    c,
    deps,
    ctx.base,
    {
      family: 'hr-movement',
      object: HR_MOVEMENT_REPORT_OBJECT,
      reportCode: 'establishment',
      name: table.name,
      asOf: ctx.asOf,
      rowHeader: '编制对象',
    },
    table,
  );
}

function registerComponentExportRoute(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get(`${HR_MOVEMENT_BASE}/components/:code/export`, async (c) => {
    const ctx = await boardContext(c, deps);
    const read = await boardReadContext(c, deps, ctx, 'export');
    const { component, group } = componentQuery(c, 'export');
    const members = await loadBoard(deps, read, component.code === '3.1.36', (_tx, lookup) =>
      movementMembers(component.code, lookup(component.code), group)!,
    );
    const total = members.length;
    return exportComponent(
      c,
      deps,
      ctx,
      {
        board: 'hr-movement',
        object: HR_MOVEMENT_OBJECT,
        component,
        asOf: read.asOf,
        columns: [
          { key: 'id', label: '明细行 ID' },
          { key: 'employeeId', label: '员工 ID' },
          { key: 'organizationId', label: '组织 ID' },
        ],
      },
      { total, items: total > COMPONENT_EXPORT_PAGE.limit ? [] : members.map(projectMember) },
    );
  });
}

export function registerHrMovementRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get(HR_MOVEMENT_BASE, async (c) => {
    const ctx = await boardContext(c, deps);
    const read = await boardReadContext(c, deps, ctx, 'overview');
    const components = await loadBoard(deps, read, true, (_tx, lookup) => movementComponents(lookup));
    return c.json({
      asOf: read.asOf,
      hasDataPermission: read.scope.hasDataPermission,
      components,
    });
  });

  router.get(`${HR_MOVEMENT_BASE}/components/:code`, async (c) => {
    const ctx = await boardContext(c, deps);
    const read = await boardReadContext(c, deps, ctx, 'detail');
    const { component, group } = componentQuery(c, 'detail');
    const page = pageQuery(c);
    const result = await loadBoard(deps, read, component.code === '3.1.36', async (tx, lookup) => {
      const members = movementMembers(component.code, lookup(component.code), group)!;
      const items = members.slice(page.offset, page.offset + page.limit).map(projectMember);
      return {
        total: members.length,
        items: await withPersonOrgNames(resolveNameDisclosure(deps, read.base, tx), read.asOf, items),
      };
    });
    return c.json({
      asOf: read.asOf,
      ...component,
      group: group ?? null,
      total: result.total,
      items: result.items,
      page: page.page,
      pageSize: page.pageSize,
      hasDataPermission: read.scope.hasDataPermission,
    });
  });

  registerComponentExportRoute(router, deps);
  registerMovementReportRoutes(router, deps);
}

const MOVEMENT_ROW_HEADERS = { sequence: '职务序列', level: '职级', place: '工作地省份' } as const;

function exportMovementCsv(
  c: Context<TenantEnv>,
  deps: TenantRouteDeps,
  ctx: Analytics,
  code: 'flow' | 'inflow' | 'outflow',
  groupBy: MovementGroup = 'sequence',
  table: ReturnType<typeof movementReport>[number],
) {
  const rowHeader =
    code === 'flow' ? '组织' : table.key === 'reasons' ? '离职类型 / 原因' : MOVEMENT_ROW_HEADERS[groupBy];
  return exportReportCsv(
    c,
    deps,
    ctx.base,
    {
      family: 'hr-movement',
      object: HR_MOVEMENT_REPORT_OBJECT,
      reportCode: code,
      ...(code === 'outflow' ? { table: table.key } : {}),
      name: table.name,
      asOf: ctx.asOf,
      rowHeader,
    },
    table,
  );
}

function registerMovementReportRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get(`${HR_MOVEMENT_BASE}/reports/:report`, async (c) => {
    const ctx = await reportContext(c, deps);
    const report = HR_MOVEMENT_REPORTS.find((item) => item.code === c.req.param('report'));
    if (!report) throw new AppError('NOT_FOUND', '报表不存在');
    if (report.code === 'establishment') validateEstablishmentQuery(c);
    const query = movementReportQuery(c, report.code, ctx.asOf);
    const { period } = query;
    const head = {
      asOf: ctx.asOf,
      report: report.code,
      name: report.name,
      kind: report.kind,
      year: period.year,
      month: report.code === 'institution' ? period.month : null,
      hasDataPermission: ctx.scope.hasDataPermission,
    };
    if (report.code === 'establishment') {
      const { table } = await loadEstablishmentReport(deps, ctx, period, query.departmentId);
      if (!table) throw new AppError('PAYLOAD_TOO_LARGE', '编制对象超过单次统计上限');
      return c.json({ ...head, tables: [table] });
    }
    const { tables, hasDataPermission, capabilities, filters } = await reportTables(c, deps, ctx, report.code, query);
    return c.json({
      ...head,
      hasDataPermission,
      tables,
      capabilities,
      ...(query.groupBy ? { groupBy: query.groupBy } : {}),
      ...(filters.employType ? { employType: filters.employType } : {}),
      ...(filters.recordStart
        ? { recordStartFrom: filters.recordStart.from, recordStartTo: filters.recordStart.to }
        : {}),
    });
  });

  router.get(`${HR_MOVEMENT_BASE}/reports/:report/export`, async (c) => {
    const ctx = await reportContext(c, deps);
    const code = c.req.param('report');
    if (code === 'establishment') return exportEstablishmentCsv(c, deps, ctx);
    const report = HR_MOVEMENT_REPORTS.find((item) => item.code === code);
    if (!report || report.code === 'establishment') throw new AppError('NOT_FOUND', '该报表没有导出');
    const query = movementReportQuery(c, report.code, ctx.asOf, true);
    const mode = isMovementWorkbook(report.code) ? exportMode(c) : undefined;
    const { period, departmentId } = query;
    const { tables, filters } = await reportTables(c, deps, ctx, report.code, query);
    if (!isMovementWorkbook(report.code)) {
      const table = query.table === undefined ? tables[0] : tables.find(({ key }) => key === query.table);
      if (!table) throw new AppError('INTERNAL_ERROR', '报表未生成所请求的表格');
      return exportMovementCsv(c, deps, ctx, report.code, query.groupBy, table);
    }
    const [table] = tables;
    const rows = table!.rows.map((row) => ({ label: row.label, cells: row.cells }));
    return exportStatReport(c, deps, ctx.base, {
      object: HR_MOVEMENT_REPORT_OBJECT,
      reportCode: report.code,
      fileName: `${report.name}.xlsx`,
      mode: mode!,
      filter: {
        asOf: ctx.asOf,
        year: period.year,
        ...(report.code === 'institution' ? { month: period.month } : {}),
        departmentId: departmentId ?? null,
        ...(filters.employType ? { employType: filters.employType } : {}),
      },
      layout: (stamp) =>
        report.code === 'monthly'
          ? monthlySheet(period.year, rows, stamp)
          : institutionSheet({ year: period.year, month: period.month! }, rows, stamp),
    });
  });
}
