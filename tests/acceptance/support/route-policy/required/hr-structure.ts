/**
 * 必需项表：人员结构分析看板 / 员工结构报表（modules/analytics/hr-structure-routes.ts，R2-T10 BE-13a / F-547）。GET
 * 经 boardContext / reportContext → objectContext 判各自对象的查看权（看板 TenantBase.HrStructure、报表 TenantBase.HrStructureReport）；
 * 数据范围在同一对象上解析（requestScope），由 hr-structure.ts structurePeople 在 SQL 内叠加。无按钮、无业务写入。
 */
import { nameDisclosure } from './name-disclosure.js';
import { list } from './scopes.js';
import type { Evidence, Obligation, RequiredTable } from './types.js';

const BASE = '/api/tenant/analytics/hr-structure';
const EXPORT = `${BASE}/components/:code/export`;
const ROUTES = 'apps/api/src/modules/analytics/hr-structure-routes.ts';
const MRA = 'apps/api/src/modules/permission/module-route-access.ts';
const DOMAIN = 'packages/domain/src/analytics/hr-structure.ts';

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
const board = (path: string) => view(path, 'TenantBase.HrStructure', 'HR_STRUCTURE_OBJECT', 'boardContext');

const CANDIDATES = 'apps/api/src/modules/analytics/hr-structure-candidates.ts';
const GUARD = 'hrStructure.candidates';
const MODULE_OBJECTS = 'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS';
const CANDIDATE_GATE: Evidence = {
  role: 'call',
  unit: `${ROUTES}#loadBoardPeople`,
  anchor: 'await requireStructureCandidates(tx, deps, base, asOf, query.conditions, scope)',
};

/** F-608 §5.1：限制性条件须经过候选对象授权。看板查看权与统计范围各自独立。 */
function candidateChecks(path: string): Obligation[] {
  const entry: Evidence = {
    role: 'call',
    unit: `${ROUTES}#route:GET ${path}`,
    anchor: '= await loadBoardPeople(deps, read',
  };
  return [
    {
      perm: `guard:${GUARD}`,
      facts: [`guard:${GUARD}`],
      at: [entry, CANDIDATE_GATE],
    },
    {
      perm: 'obj:TenantBase.EmploymentRecord:view',
      purpose: `guard:${GUARD}`,
      inner: { role: 'when', condition: 'hrStructure.employmentCondition' },
      facts: ['object:object.* 动作'],
      at: [
        CANDIDATE_GATE,
        {
          role: 'impl',
          unit: `${CANDIDATES}#requireStructureCandidates`,
          anchor: "action: 'object.view', resource: MODULE_OBJECTS.employmentRecord.code",
        },
        { role: 'const', unit: MODULE_OBJECTS, anchor: "employmentRecord: object('EmploymentRecord'" },
      ],
    },
    {
      perm: 'obj:TenantBase.JobSequence:view',
      purpose: `guard:${GUARD}`,
      inner: { role: 'when', condition: 'hrStructure.sequenceCondition' },
      facts: ['object:object.* 动作'],
      at: [
        CANDIDATE_GATE,
        {
          role: 'impl',
          unit: `${CANDIDATES}#requireSequenceCandidates`,
          anchor: "action: 'object.view', resource: objectCode, fields: []",
        },
        {
          role: 'impl',
          unit: `${CANDIDATES}#requireSequenceCandidates`,
          anchor: 'const objectCode = MODULE_OBJECTS.jobSequence.code',
        },
        {
          role: 'scope',
          unit: `${CANDIDATES}#requireSequenceCandidates`,
          anchor: 'if (!scope.all && !hasCreatorScope(scope)) unavailableBoardSelection()',
        },
        {
          role: 'impl',
          unit: `${CANDIDATES}#requireSequenceCandidates`,
          anchor: "!fields.has('id') || !fields.has('name')",
        },
        { role: 'const', unit: MODULE_OBJECTS, anchor: "jobSequence: job('JobSequence'" },
      ],
    },
  ];
}

const REPORT = `${BASE}/reports/:report`;
const REPORT_EXPORT = `${REPORT}/export`;
const POSITION = 'apps/api/src/modules/analytics/hr-structure-position.ts';
const STRUCTURE_DATA = 'apps/api/src/modules/analytics/hr-structure.ts';
const CSV = 'apps/api/src/modules/analytics/stat-report-csv.ts';

function reportChecks(path: string): Obligation[] {
  const primary = view(path, 'TenantBase.HrStructureReport', 'HR_STRUCTURE_REPORT_OBJECT', 'reportContext');
  const entry: Evidence = {
    role: 'call',
    unit: `${ROUTES}#route:GET ${path}`,
    anchor: 'const result = await loadReport(deps, ctx, report.code, query)',
  };
  return [
    {
      ...primary,
      need: list('hrStructure.visibility'),
      at: [
        ...primary.at,
        entry,
        {
          role: 'scope',
          unit: 'apps/api/src/modules/analytics/hr-dashboard-routes.ts#analyticsScope',
          anchor: 'const scope = await requestScope(c, deps, base, object)',
        },
        {
          role: 'scope',
          unit: `${STRUCTURE_DATA}#structurePeople`,
          anchor: 'structurePeopleWhere(tx, a, employTypes, employmentVisible(a, sql`m`))',
        },
        ...(path === REPORT_EXPORT
          ? ([
              {
                role: 'call',
                unit: `${ROUTES}#route:GET ${path}`,
                anchor: 'return exportPositionCsv(c, deps, ctx, result, report.name)',
              },
              { role: 'call', unit: `${ROUTES}#exportPositionCsv`, anchor: 'return exportReportCsv(' },
              { role: 'impl', unit: `${CSV}#exportReportCsv`, anchor: 'recordOperationLog(tx, {' },
              { role: 'impl', unit: `${CSV}#exportReportCsv`, anchor: 'return c.body(file)' },
            ] satisfies Evidence[])
          : []),
      ],
    },
    {
      perm: 'obj:TenantBase.EmploymentRecord:view',
      purpose: 'disclosure:positionEmployment',
      facts: ['object:object.* 动作'],
      need: list('hrStructure.positionEmployment'),
      note: '任职对象仅裁类别与来源。两字段分别验权，按任职记录 list 范围与报表范围取交集，查询与 CSV 同投影',
      at: [
        entry,
        {
          role: 'call',
          unit: `${ROUTES}#loadReport`,
          anchor: "report === 'position' ? await positionSourceAccess(tx, deps, base) : undefined",
        },
        {
          role: 'impl',
          unit: `${POSITION}#positionSourceAccess`,
          anchor: "action: 'object.view', resource: SOURCE_OBJECT",
        },
        { role: 'const', unit: `${POSITION}#SOURCE_OBJECT`, anchor: 'MODULE_OBJECTS.employmentRecord.code' },
        {
          role: 'impl',
          unit: `${POSITION}#positionSourceAccess`,
          anchor: 'getModuleViewableFieldsInTransaction(deps, ctx, SOURCE_OBJECT, tx)',
        },
        {
          role: 'scope',
          unit: `${POSITION}#positionSourceAccess`,
          anchor: 'resolveModuleScopeInTransaction(deps, ctx, tx, SOURCE_OBJECT, `${SOURCE_OBJECT}.list`)',
        },
        {
          role: 'scope',
          unit: `${POSITION}#positionSourceAccess`,
          anchor: 'employmentVisibilitySql(scope,',
        },
      ],
    },
  ];
}

export const HR_STRUCTURE: RequiredTable = {
  [`GET ${BASE}`]: [board(BASE), ...candidateChecks(BASE)],
  [`GET ${BASE}/components/:code`]: [
    board(`${BASE}/components/:code`),
    ...candidateChecks(`${BASE}/components/:code`),
    ...nameDisclosure(
      ROUTES,
      `${BASE}/components/:code`,
      'items: await withPersonOrgNames(resolveNameDisclosure(deps, read.base, tx), read.asOf, items),',
    ),
  ],
  [`GET ${EXPORT}`]: [
    {
      ...board(EXPORT),
      need: { scope: 'list', predicate: 'hrStructure.visibility' },
      note: 'CSV 固定文件，只含范围内明细的 id、employeeId、organizationId，与分页明细同投影',
      at: [
        ...board(EXPORT).at,
        {
          role: 'scope',
          unit: 'apps/api/src/modules/analytics/hr-dashboard-routes.ts#analyticsScope',
          anchor: 'const scope = await requestScope(c, deps, base, object)',
        },
        {
          role: 'scope',
          unit: 'apps/api/src/modules/analytics/hr-structure.ts#structurePeople',
          anchor: 'structurePeopleWhere(tx, a, employTypes, employmentVisible(a, sql`m`))',
        },
        {
          role: 'impl',
          unit: `${ROUTES}#projectMember`,
          anchor: 'return { id: p.id, employeeId: p.id, organizationId: p.departmentId }',
        },
        {
          role: 'call',
          unit: `${ROUTES}#route:GET ${EXPORT}`,
          anchor: "{ key: 'organizationId', label: '组织 ID' }",
        },
      ],
    },
    ...candidateChecks(EXPORT),
  ],
  [`GET ${REPORT}`]: reportChecks(REPORT),
  [`GET ${REPORT_EXPORT}`]: reportChecks(REPORT_EXPORT),
};
