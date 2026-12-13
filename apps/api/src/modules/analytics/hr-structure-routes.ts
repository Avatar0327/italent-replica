/**
 * 人员结构分析看板（B49）与员工结构两张报表（B53）的路由（R2 BE-13a，规格 35“补充：BE-13…”）：
 * - GET /api/tenant/analytics/hr-structure?asOf=&<看板筛选>：6.01～6.14 的数据（编码、名称、形态、数值 / 分组）；
 *   F-608：conditions 和 linkage 共用候选复核，过渡标量在入口转换成同一条件；
 * - GET …/hr-structure/components/:code?group=&page=&pageSize=：构成数字（或某个分组）的人员明细，分页；
 * - GET …/hr-structure/components/:code/export：授权明细全量 CSV，成功交付前写操作日志（F-547）；
 * - GET …/hr-structure/reports/:report?asOf=&employType=&departmentId=&departmentIncludeChildren=：
 *   一级组织 × 列的报表（字典维度按字典展开）。
 * - GET …/hr-structure/reports/:report/export：素质结构 XLSX（F-482），任职结构 CSV（F-605 §7）。
 * 看板对象 TenantBase.HrStructure、报表对象 TenantBase.HrStructureReport，各自的查看权与数据范围。
 */
import { isUuid, withTenant, type Tx } from '@italent/db';
import {
  HR_STRUCTURE_COMPONENTS,
  HR_STRUCTURE_OBJECT,
  HR_STRUCTURE_REPORT_EMPLOY_TYPES,
  HR_STRUCTURE_REPORT_OBJECT,
  HR_STRUCTURE_REPORTS,
  type HrStructureReportCode,
} from '@italent/domain';
import type { Context, Hono } from 'hono';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantEnv } from '../../tenant-context.js';
import { pageQuery } from '../job/context.js';
import { objectContext } from '../permission/module-route-access.js';
import { registerPersonScopedObject } from '../permission/scope-resolver.js';
import type { BoardOutlet } from './board-query.js';
import { COMPONENT_EXPORT_PAGE, exportComponent, validateComponentExportQuery } from './component-export.js';
import { analyticsScope } from './hr-dashboard-routes.js';
import { requireStructureCandidates } from './hr-structure-candidates.js';
import { positionCategories, positionSourceAccess } from './hr-structure-position.js';
import { structureBoardQuery } from './hr-structure-query.js';
import { jobDictionary, orgTree, structurePeople, type StructurePerson } from './hr-structure.js';
import { resolveNameDisclosure, withPersonOrgNames } from './name-disclosure.js';
import { exportReportCsv, reportCsvLimit } from './stat-report-csv.js';
import { exportMode, exportStatReport } from './stat-report-export.js';
import { qualitySheet } from './stat-report-layout.js';
import {
  componentMembers,
  filterPeople,
  isGrouped,
  structureComponents,
  structureReport,
  structureRowsByComponent,
  type StructureLookup,
} from './hr-structure-board.js';

export const HR_STRUCTURE_BASE = '/api/tenant/analytics/hr-structure';

// 人员类统计按员工归属裁剪（与人事看板同口径）
registerPersonScopedObject(HR_STRUCTURE_OBJECT);
registerPersonScopedObject(HR_STRUCTURE_REPORT_OBJECT);

/** “正式员工”= 雇佣关系内部员工（含试用，不含实习生），与人事看板第 1 项同一口径。 */
export const BOARD_EMPLOY_TYPES = ['internal'];

/**
 * UUID 参数的单一入口（BE-13a 两个看板、明细与报表同用）：校验接受大小写，下游按小写比较（TS 内的相等 / 链查找、
 * SQL 里 uuid::text 的分组键都是小写），所以在入口统一转小写，下游不再各自处理大小写。
 */
const canonicalUuid = (raw: string) => (isUuid(raw) ? raw.toLowerCase() : raw);

export function uuidQuery(c: Context, name: string): string | undefined {
  const raw = c.req.query(name);
  if (raw !== undefined && !isUuid(raw)) throw new AppError('VALIDATION_FAILED', `${name} 必须是 UUID`);
  return raw === undefined ? undefined : canonicalUuid(raw);
}
/** 明细的分组键：机构 / 职级 / 序列 / 公司 / 合同类型是 UUID，同样转小写；分段键（regular、6mto1y、男…）原样。 */
export function groupQuery(c: Context): string | undefined {
  const raw = c.req.query('group');
  return raw === undefined ? undefined : canonicalUuid(raw);
}
/** “包含下级”开关：只收 true / false（同 part-time 等列表的 includeChildren），缺省 = 勾选（规格 35 B49「F-437 补」）。 */
function includeChildrenQuery(c: Context, name: string): boolean {
  const raw = c.req.query(name);
  if (raw !== undefined && raw !== 'true' && raw !== 'false')
    throw new AppError('VALIDATION_FAILED', `${name} 只能是 true / false`);
  return raw !== 'false';
}
/** 任职部门筛选（看板与报表同一写法）。 */
export const departmentFilter = (c: Context) => ({
  departmentId: uuidQuery(c, 'departmentId'),
  departmentIncludeChildren: includeChildrenQuery(c, 'departmentIncludeChildren'),
});

type Analytics = Awaited<ReturnType<typeof analyticsScope>>;

async function boardContext(c: Context<TenantEnv>, deps: TenantRouteDeps) {
  const base = await objectContext(c, deps, HR_STRUCTURE_OBJECT, 'view');
  return base;
}

async function boardReadContext(
  c: Context<TenantEnv>,
  deps: TenantRouteDeps,
  base: Awaited<ReturnType<typeof boardContext>>,
  outlet: BoardOutlet,
) {
  const query = structureBoardQuery(c, outlet);
  return { query, ...(await analyticsScope(c, deps, base, HR_STRUCTURE_OBJECT)) };
}

async function reportContext(c: Context<TenantEnv>, deps: TenantRouteDeps) {
  const base = await objectContext(c, deps, HR_STRUCTURE_REPORT_OBJECT, 'view');
  return analyticsScope(c, deps, base, HR_STRUCTURE_REPORT_OBJECT);
}

export async function lookupOf(tx: Tx, tenantId: string, asOf: string): Promise<StructureLookup> {
  return {
    asOf,
    tree: await orgTree(tx, tenantId, asOf),
    sequences: await jobDictionary(tx, tenantId, asOf, 'sequence'),
    levels: await jobDictionary(tx, tenantId, asOf, 'level'),
  };
}

const POSITION_QUERY_KEYS = ['asOf', 'employType', 'departmentId', 'departmentIncludeChildren'];
function reportQuery(c: Context, report: HrStructureReportCode) {
  if (report === 'position') {
    validateComponentExportQuery(c, POSITION_QUERY_KEYS, '任职结构查询包含不支持或重复的参数');
  }
  return { employType: employTypeQuery(c), filter: departmentFilter(c) };
}

/** JSON 和文件共用候选、部门过滤和投影。素质结构 XLSX 保留完整平均精度。 */
function loadReport(
  deps: TenantRouteDeps,
  ctx: Analytics,
  report: HrStructureReportCode,
  query: ReturnType<typeof reportQuery>,
) {
  const { base, scope, asOf } = ctx;
  return withTenant(
    deps.db,
    base.tenantId,
    async (tx) => {
      const position = report === 'position' ? await positionSourceAccess(tx, deps, base) : undefined;
      const lookup = await lookupOf(tx, base.tenantId, asOf);
      const types = employTypes(query.employType);
      const people = await structurePeople(tx, { tenantId: base.tenantId, asOf, scope, position }, types);
      const candidates = filterPeople(people, query.filter, lookup.tree);
      const categories = position?.category ? await positionCategories(tx, base.tenantId, asOf, candidates) : [];
      return {
        organizationCount: () => new Set(candidates.map((person) => lookup.tree.level1(person.departmentId))).size,
        project: (exact = false) => structureReport(report, candidates, lookup, { exact, categories }),
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

/**
 * 候选复核、取数以及 `finish`（明细的分页与名称披露）都在同一个 repeatable read 只读事务里完成：
 * 条件命中行与姓名 / 组织名称读同一个快照，撤权与授权交错时不会拼出“旧权限放行行 + 新权限给名称”（F-542 合 main 返工）。
 */
async function loadBoardPeople<R = undefined>(
  deps: TenantRouteDeps,
  ctx: Awaited<ReturnType<typeof boardReadContext>>,
  finish?: (tx: Tx, data: BoardData) => Promise<R>,
) {
  const { base, scope, asOf, query } = ctx;
  return withTenant(
    deps.db,
    base.tenantId,
    async (tx) => {
      await requireStructureCandidates(tx, deps, base, asOf, query.conditions, scope);
      const lookup = await lookupOf(tx, base.tenantId, asOf);
      const people = await structurePeople(tx, { tenantId: base.tenantId, asOf, scope }, BOARD_EMPLOY_TYPES);
      const data: BoardData = {
        lookup,
        people,
        rowsForComponent: structureRowsByComponent(people, lookup, query.conditions, query.linkage),
      };
      return { ...data, finished: (await finish?.(tx, data)) as R };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

interface BoardData {
  readonly lookup: StructureLookup;
  readonly people: readonly StructurePerson[];
  readonly rowsForComponent: ReturnType<typeof structureRowsByComponent>;
}

function componentQuery(c: Context) {
  const component = HR_STRUCTURE_COMPONENTS.find((item) => item.code === c.req.param('code'));
  if (!component || component.kind === 'unavailable') throw new AppError('NOT_FOUND', '组件不存在或没有数据源');
  const group = groupQuery(c);
  if (group !== undefined && !isGrouped(component.code)) throw new AppError('VALIDATION_FAILED', '该组件没有分组');
  return { component, group };
}

function projectMember(p: StructurePerson) {
  return { id: p.id, employeeId: p.id, organizationId: p.departmentId };
}

function registerComponentExportRoute(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get(`${HR_STRUCTURE_BASE}/components/:code/export`, async (c) => {
    const ctx = await boardContext(c, deps);
    const read = await boardReadContext(c, deps, ctx, 'export');
    const { component, group } = componentQuery(c);
    const { lookup, rowsForComponent } = await loadBoardPeople(deps, read);
    const members = componentMembers(component.code, rowsForComponent(component.code), lookup, group)!;
    const total = members.length;
    return exportComponent(
      c,
      deps,
      ctx,
      {
        board: 'hr-structure',
        object: HR_STRUCTURE_OBJECT,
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

export function registerHrStructureRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get(HR_STRUCTURE_BASE, async (c) => {
    const ctx = await boardContext(c, deps);
    const read = await boardReadContext(c, deps, ctx, 'overview');
    const { lookup, people, rowsForComponent } = await loadBoardPeople(deps, read);
    return c.json({
      asOf: read.asOf,
      hasDataPermission: read.scope.hasDataPermission,
      components: structureComponents(people, lookup, rowsForComponent),
    });
  });

  router.get(`${HR_STRUCTURE_BASE}/components/:code`, async (c) => {
    const ctx = await boardContext(c, deps);
    const read = await boardReadContext(c, deps, ctx, 'detail');
    const { component, group } = componentQuery(c);
    const page = pageQuery(c);
    const { finished } = await loadBoardPeople(deps, read, async (tx, { lookup, rowsForComponent }) => {
      const members = componentMembers(component.code, rowsForComponent(component.code), lookup, group)!;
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
      total: finished.total,
      items: finished.items,
      page: page.page,
      pageSize: page.pageSize,
      hasDataPermission: read.scope.hasDataPermission,
    });
  });

  registerComponentExportRoute(router, deps);

  router.get(`${HR_STRUCTURE_BASE}/reports/:report`, async (c) => {
    const ctx = await reportContext(c, deps);
    const report = reportOf(c);
    const query = reportQuery(c, report.code);
    const result = await loadReport(deps, ctx, report.code, query);
    return c.json({
      asOf: ctx.asOf,
      report: report.code,
      name: report.name,
      employType: query.employType,
      hasDataPermission: ctx.scope.hasDataPermission,
      ...result.project(),
    });
  });

  router.get(`${HR_STRUCTURE_BASE}/reports/:report/export`, async (c) => {
    const ctx = await reportContext(c, deps);
    const report = reportOf(c);
    const mode = report.code === 'quality' ? exportMode(c) : undefined;
    const query = reportQuery(c, report.code);
    const result = await loadReport(deps, ctx, report.code, query);
    if (mode === undefined) return exportPositionCsv(c, deps, ctx, result, report.name);
    const page = result.project(true);
    const { employType, filter } = query;
    return exportStatReport(c, deps, ctx.base, {
      object: HR_STRUCTURE_REPORT_OBJECT,
      reportCode: report.code,
      fileName: '员工素质结构.xlsx', // 原站文件名 = 报表名.xlsx（evidence §4），与页签名「员工素质结构统计」不同
      mode,
      // 审计摘要要能区分取数范围：“包含下级”的实际生效值（缺省 = 勾选）一并记（审查 P2-1，DEC-809④）
      filter: {
        asOf: ctx.asOf,
        employType,
        departmentId: filter.departmentId ?? null,
        departmentIncludeChildren: filter.departmentIncludeChildren,
      },
      layout: (stamp) => qualitySheet(page, stamp),
    });
  });
}

function exportPositionCsv(
  c: Context<TenantEnv>,
  deps: TenantRouteDeps,
  ctx: Analytics,
  result: Awaited<ReturnType<typeof loadReport>>,
  name: string,
) {
  // 先按同一批候选判物理行上限，超限时无需构建动态列的全表单元格。
  const overflow = reportCsvLimit(c, result.organizationCount(), true);
  if (overflow) return overflow;
  const page = result.project();
  return exportReportCsv(
    c,
    deps,
    ctx.base,
    {
      family: 'hr-structure',
      object: HR_STRUCTURE_REPORT_OBJECT,
      reportCode: 'position',
      name,
      asOf: ctx.asOf,
      rowHeader: '一级组织',
    },
    {
      columns: page.columns,
      rows: page.rows.map(({ organizationName, cells }) => ({ label: organizationName, cells })),
      summary: page.summary,
    },
  );
}

function reportOf(c: Context) {
  const report = HR_STRUCTURE_REPORTS.find((item) => item.code === c.req.param('report'));
  if (!report) throw new AppError('NOT_FOUND', '报表不存在');
  return report;
}
function employTypeQuery(c: Context): string {
  const employType = c.req.query('employType') ?? 'internal';
  if (!(HR_STRUCTURE_REPORT_EMPLOY_TYPES as readonly string[]).includes(employType))
    throw new AppError('VALIDATION_FAILED', `employType 只能是 ${HR_STRUCTURE_REPORT_EMPLOY_TYPES.join(' / ')}`);
  return employType;
}
const employTypes = (employType: string) => (employType === 'all' ? ['internal', 'intern'] : [employType]);
