/**
 * 必需项表：人员流动分析看板 / 流动情况报表（modules/analytics/hr-movement-routes.ts，R2-T10 BE-13b / F-547）。GET
 * 经 boardContext / reportContext → objectContext 判各自对象的查看权（看板 TenantBase.HrMovement、报表 TenantBase.HrMovementReport）；
 * 数据范围在同一对象上解析（requestScope），由 hr-movement.ts loadMovement 在 SQL 内叠加。无按钮、无业务写入。
 */
import { nameDisclosure } from './name-disclosure.js';
import type { Evidence, Obligation, RequiredTable } from './types.js';

const BASE = '/api/tenant/analytics/hr-movement';
const EXPORT = `${BASE}/components/:code/export`;
const REPORT = `${BASE}/reports/:report`;
const REPORT_EXPORT = `${REPORT}/export`;
const ROUTES = 'apps/api/src/modules/analytics/hr-movement-routes.ts';
const DATA = 'apps/api/src/modules/analytics/hr-movement.ts';
const MRA = 'apps/api/src/modules/permission/module-route-access.ts';
const COHORT = 'apps/api/src/modules/analytics/hr-movement-cohort.ts';
const CSV = 'apps/api/src/modules/analytics/stat-report-csv.ts';
const DOMAIN = 'packages/domain/src/analytics/hr-movement.ts';

const view = (path: string, object: string, constant: string, context: string): Obligation => ({
  perm: `obj:${object}:view`,
  facts: ['object:objectContext', `objectOp:${object}:view`],
  at: [
    { role: 'call', unit: `${ROUTES}#route:GET ${path}`, anchor: `const ctx = await ${context}(c, deps)` },
    {
      role: 'impl',
      unit: `${ROUTES}#${context}`,
      anchor: `const base = await objectContext(c, deps, ${constant}, 'view')`,
    },
    {
      role: 'impl',
      unit: `${MRA}#objectContext`,
      anchor:
        'await requirePermission(deps.authorize, { ...ctx, action: `object.${operation}`, ' +
        'resource: objectCode, fields: [] })',
    },
    { role: 'const', unit: `${DOMAIN}#${constant}`, anchor: `'${object}'` },
  ] satisfies Evidence[],
});
const board = (path: string, result: string): Obligation => {
  const access = view(path, 'TenantBase.HrMovement', 'HR_MOVEMENT_OBJECT', 'boardContext');
  return {
    ...access,
    at: [
      ...access.at,
      {
        role: 'call',
        unit: `${ROUTES}#route:GET ${path}`,
        anchor: `const ${result} = await loadBoard(deps, read,`,
      },
      {
        role: 'impl',
        unit: `${ROUTES}#loadBoard`,
        anchor: 'await requireMovementDepartment(tx, base.tenantId, asOf, department, scope)',
      },
      {
        role: 'impl',
        unit: `${ROUTES}#loadBoard`,
        anchor: 'return finish(tx, movementLookupsByComponent(lookup, query.linkage))',
      },
    ],
  };
};

function report(path: string): Obligation[] {
  const entry = {
    role: 'call',
    unit: `${ROUTES}#route:GET ${path}`,
    anchor: 'await reportTables(c, deps, ctx, report.code, query)',
  } as const;
  const access = view(path, 'TenantBase.HrMovementReport', 'HR_MOVEMENT_REPORT_OBJECT', 'reportContext');
  return [
    {
      ...access,
      need: { scope: 'list', predicate: 'hrMovement.visibility' },
      ...(path === REPORT_EXPORT
        ? { note: 'F-605 S4/S5：流出 CSV 每次输出一张授权表；编制 CSV 复用期末日方案，仅编制对象、七列及本级编制合计' }
        : {}),
      at: [
        ...access.at,
        entry,
        {
          role: 'scope',
          unit: `${ROUTES}#reportTables`,
          anchor: 'const scope = await currentReportScope(c, deps, tx)',
        },
        {
          role: 'scope',
          unit: `${ROUTES}#currentReportScope`,
          anchor: 'resolveModuleScopeInTransaction(deps, base, tx, HR_MOVEMENT_REPORT_OBJECT,',
        },
        {
          role: 'scope',
          unit: `${ROUTES}#reportTables`,
          anchor: 'await loadMovement(tx, a, window)',
        },
        ...(path === REPORT_EXPORT
          ? ([
              {
                role: 'call',
                unit: `${ROUTES}#route:GET ${path}`,
                anchor: 'return exportMovementCsv(c, deps, ctx, report.code, query.groupBy, table)',
              },
              { role: 'call', unit: `${ROUTES}#exportMovementCsv`, anchor: 'return exportReportCsv(' },
              {
                role: 'scope',
                unit: 'apps/api/src/modules/analytics/hr-dashboard-routes.ts#analyticsScope',
                anchor: 'const scope = await requestScope(c, deps, base, object)',
              },
              {
                role: 'call',
                unit: `${ROUTES}#route:GET ${REPORT_EXPORT}`,
                anchor: 'return exportEstablishmentCsv(c, deps, ctx)',
              },
              {
                role: 'call',
                unit: `${ROUTES}#exportEstablishmentCsv`,
                anchor: 'await loadEstablishmentReport(deps, ctx, period, departmentId)',
              },
              {
                role: 'scope',
                unit: `${ROUTES}#loadEstablishmentReport`,
                anchor: 'countCapacities(tx, base.tenantId, day, { scope, covering: day, orgIds })',
              },
              {
                role: 'scope',
                unit: `${DATA}#loadEstablishment`,
                anchor: 'listCapacities(tx, a.tenantId, day, filters, { limit, offset })',
              },
              {
                role: 'scope',
                unit: `${DATA}#loadEstablishment`,
                anchor: 'snapshots(tx, { ...a, asOf: day }, [day],',
              },
              {
                role: 'impl',
                unit: 'apps/api/src/modules/analytics/hr-movement-board.ts#actualStaff',
                anchor: 'matchesOccupancy(m.occupancy, e.occupancyRanges)',
              },
              { role: 'call', unit: `${ROUTES}#exportEstablishmentCsv`, anchor: "rowHeader: '编制对象'" },
              { role: 'impl', unit: `${CSV}#exportReportCsv`, anchor: 'recordOperationLog(tx, {' },
              { role: 'impl', unit: `${CSV}#exportReportCsv`, anchor: 'return c.body(file)' },
            ] satisfies Evidence[])
          : []),
      ],
    },
    {
      perm: 'obj:TenantBase.EmploymentRecord:view',
      purpose: 'disclosure:movementEmployment',
      facts: ['object:object.* 动作'],
      need: { scope: 'list', predicate: 'hrMovement.movementEmployment' },
      note: 'F-605 §6.1：权限与任职记录范围裁剪分项和事件特征；未用新筛选的流出原因表保持报表范围',
      at: [
        entry,
        {
          role: 'call',
          unit: `${ROUTES}#reportTables`,
          anchor: 'await movementSourceAccess(tx, deps, base, code, filters, groupBy)',
        },
        {
          role: 'impl',
          unit: `${COHORT}#movementSourceAccess`,
          anchor: "action: 'object.view', resource: SOURCE_OBJECT",
        },
        { role: 'const', unit: `${COHORT}#SOURCE_OBJECT`, anchor: 'MODULE_OBJECTS.employmentRecord.code' },
        {
          role: 'impl',
          unit: `${COHORT}#movementSourceAccess`,
          anchor: 'getModuleViewableFieldsInTransaction(deps, ctx, SOURCE_OBJECT, tx)',
        },
        {
          role: 'scope',
          unit: `${COHORT}#movementSourceAccess`,
          anchor: 'resolveModuleScopeInTransaction(deps, ctx, tx, SOURCE_OBJECT, `${SOURCE_OBJECT}.list`)',
        },
        { role: 'scope', unit: `${COHORT}#sourceVisible`, anchor: 'employmentVisibilitySql(scope, {' },
        {
          role: 'scope',
          unit: `${COHORT}#movementCohortPredicate`,
          anchor: 'sourceVisible(tenantId, cohort.scope, record)',
        },
        { role: 'scope', unit: `${COHORT}#movementDimension`, anchor: 'sourceVisible(tenantId, cohort.scope, record)' },
        {
          role: 'impl',
          unit: `${COHORT}#movementSourceAccess`,
          anchor: "fields?.has(group === 'level' ? 'levelId' : PLACE_REGION_FIELD.code)",
        },
        {
          role: 'scope',
          unit: `${DATA}#loadHireRows`,
          anchor:
            "movementDimension(a.tenantId, a.cohort, 'groupValue', record, current(MOVEMENT_GROUP_COLUMN[dimension]))",
        },
        {
          role: 'scope',
          unit: `${DATA}#exitRows`,
          anchor: "movementDimension(a.tenantId, a.cohort, 'groupValue', record, sql`prev.cohort_group_value`)",
        },
        {
          role: 'impl',
          unit: `${ROUTES}#reportTables`,
          anchor: 'if (table !== undefined) requireOutflowTable(table, groupBy)',
        },
      ],
    },
  ];
}

export const HR_MOVEMENT: RequiredTable = {
  [`GET ${BASE}`]: [board(BASE, 'components')],
  [`GET ${BASE}/components/:code`]: [
    board(`${BASE}/components/:code`, 'result'),
    ...nameDisclosure(
      ROUTES,
      `${BASE}/components/:code`,
      'items: await withPersonOrgNames(resolveNameDisclosure(deps, read.base, tx), read.asOf, items),',
    ),
  ],
  [`GET ${EXPORT}`]: [
    {
      ...board(EXPORT, 'members'),
      need: { scope: 'list', predicate: 'hrMovement.visibility' },
      note: 'CSV 固定文件，只含范围内明细的 id、employeeId、organizationId，与分页明细同投影',
      at: [
        ...board(EXPORT, 'members').at,
        {
          role: 'scope',
          unit: 'apps/api/src/modules/analytics/hr-dashboard-routes.ts#analyticsScope',
          anchor: 'const scope = await requestScope(c, deps, base, object)',
        },
        {
          role: 'scope',
          unit: `${ROUTES}#loadBoard`,
          anchor: 'loadMovement(tx, { tenantId: base.tenantId, asOf, scope }, window)',
        },
        {
          role: 'scope',
          unit: `${DATA}#loadMovement`,
          anchor:
            'exits: await exits(tx, a, { from, to, dating: window.exitDating }), ' +
            'hires: await loadHireRows(tx, a, from, to), transfers: await transfers(tx, a, from, to)',
        },
        {
          role: 'scope',
          unit: `${DATA}#loadMovement`,
          anchor: 'snapshots: await snapshots(tx, a, [...new Set(window.days)])',
        },
        {
          role: 'scope',
          unit: 'apps/api/src/modules/analytics/hr-dashboard.ts#employmentVisible',
          anchor: 'return employmentVisibilitySql(a.scope,',
        },
        {
          role: 'scope',
          unit: `${DATA}#loadEstablishment`,
          anchor: 'listCapacities(tx, a.tenantId, day, filters, { limit, offset })',
        },
        {
          role: 'impl',
          unit: `${ROUTES}#projectMember`,
          anchor: 'return { id: m.employeeId, employeeId: m.employeeId, organizationId: m.departmentId }',
        },
        {
          role: 'call',
          unit: `${ROUTES}#route:GET ${EXPORT}`,
          anchor: "{ key: 'organizationId', label: '组织 ID' }",
        },
      ],
    },
  ],
  [`GET ${REPORT}`]: report(REPORT),
  [`GET ${REPORT_EXPORT}`]: report(REPORT_EXPORT),
};
