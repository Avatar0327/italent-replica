/**
 * 必需项表：合同情况看板（modules/analytics/contract-board-routes.ts，R2-T10 BE-13a / F-547）。三个 GET 经 boardContext →
 * objectContext 判对象 TenantBase.ContractBoard 的查看权；数据范围在同一对象上解析（requestScope），
 * 由 contract-board.ts boardRows 在 SQL 内叠加，先于分组与分页。无按钮、无业务写入。
 */
import { nameDisclosure } from './name-disclosure.js';
import type { Evidence, Obligation, RequiredTable } from './types.js';

const BASE = '/api/tenant/analytics/contract-board';
const ROUTES = 'apps/api/src/modules/analytics/contract-board-routes.ts';
const ROWS = 'apps/api/src/modules/analytics/contract-board.ts';
const CANDIDATES = 'apps/api/src/modules/analytics/contract-board-candidates.ts';
const MRA = 'apps/api/src/modules/permission/module-route-access.ts';
const OBJECT = 'TenantBase.ContractBoard';
const EXPORT = `${BASE}/components/:code/export`;
const CANDIDATE_GUARD = 'contractBoard.candidates';
const LINKAGE_GUARD = 'contractBoard.linkage';

const view = (path: string): Obligation => ({
  perm: `obj:${OBJECT}:view`,
  facts: ['object:objectContext', `objectOp:${OBJECT}:view`],
  at: [
    { role: 'call', unit: `${ROUTES}#route:GET ${path}`, anchor: 'const ctx = await boardContext(c, deps)' },
    {
      role: 'impl',
      unit: `${ROUTES}#boardContext`,
      anchor: "const base = await objectContext(c, deps, CONTRACT_BOARD_OBJECT, 'view')",
    },
    {
      role: 'impl',
      unit: `${MRA}#objectContext`,
      anchor:
        'await requirePermission(deps.authorize, { ...ctx, action: `object.${operation}`, ' +
        'resource: objectCode, fields: [] })',
    },
    {
      role: 'const',
      unit: 'packages/domain/src/analytics/hr-structure.ts#CONTRACT_BOARD_OBJECT',
      anchor: `'${OBJECT}'`,
    },
  ] satisfies Evidence[],
});

/** F-608 §5.1：限制性主数据条件、来源点分别复核，全部出口先过两个守卫。 */
function selectionChecks(path: string): Obligation[] {
  const entry: Evidence = {
    role: 'call',
    unit: `${ROUTES}#route:GET ${path}`,
    anchor: '= await loadContractBoard(deps, read,',
  };
  const candidates: Evidence = {
    role: 'call',
    unit: `${ROUTES}#loadContractBoard`,
    anchor: 'await requireContractCandidates(tx, deps, base, query.conditions)',
  };
  return [
    { perm: `guard:${CANDIDATE_GUARD}`, facts: [`guard:${CANDIDATE_GUARD}`], at: [entry, candidates] },
    {
      perm: `guard:${LINKAGE_GUARD}`,
      facts: [`guard:${LINKAGE_GUARD}`],
      at: [
        entry,
        { role: 'call', unit: `${ROUTES}#loadContractBoard`, anchor: 'await requireContractLinkage(tx, x)' },
        {
          role: 'scope',
          unit: `${ROWS}#visibleSigned`,
          anchor: 'employmentVisible(x.a, sql`m`)',
        },
        {
          role: 'impl',
          unit: `${ROWS}#requireContractLinkage`,
          anchor: 'if (!result.every(({ visible }) => visible)) unavailableBoardSelection()',
        },
      ],
    },
    ...(
      [
        ['companyId', 'contractCompany', 'ContractCompany', 'companyCondition'],
        ['typeId', 'contractType', 'ContractType', 'typeCondition'],
      ] as const
    ).map(([field, key, object, condition]): Obligation => ({
      perm: `obj:TenantBase.${object}:view`,
      purpose: `guard:${CANDIDATE_GUARD}`,
      inner: { role: 'when', condition: `contractBoard.${condition}` },
      facts: ['object:object.* 动作'],
      at: [
        candidates,
        {
          role: 'impl',
          unit: `${CANDIDATES}#requireContractCandidates`,
          anchor: "action: 'object.view', resource: objectCode",
        },
        {
          role: 'scope',
          unit: `${CANDIDATES}#requireContractCandidates`,
          anchor: 'if (!hasContractMasterListScope(scope)) unavailableBoardSelection()',
        },
        {
          role: 'impl',
          unit: `${CANDIDATES}#requireContractCandidates`,
          anchor: "!fields.has('id') || !fields.has('name')",
        },
        { role: 'const', unit: `${CANDIDATES}#masters`, anchor: `${field}: { objectCode: MODULE_OBJECTS.${key}.code` },
        {
          role: 'const',
          unit: 'packages/domain/src/permission/module-actions.ts#MODULE_OBJECTS',
          anchor: `${key}: object('${object}'`,
        },
      ],
    })),
  ];
}

export const CONTRACT_BOARD: RequiredTable = {
  [`GET ${BASE}`]: [view(BASE), ...selectionChecks(BASE)],
  [`GET ${BASE}/components/:code`]: [
    view(`${BASE}/components/:code`),
    ...selectionChecks(`${BASE}/components/:code`),
    ...nameDisclosure(
      ROUTES,
      `${BASE}/components/:code`,
      'items: await withPersonOrgNames(resolveNameDisclosure(deps, ctx, tx), read.asOf, result.items)',
    ),
  ],
  [`GET ${EXPORT}`]: [
    {
      ...view(EXPORT),
      need: { scope: 'list', predicate: 'contractBoard.visibility' },
      note: 'CSV 固定文件，范围内明细的 id、employeeId、organizationId，与分页明细同投影',
      at: [
        ...view(EXPORT).at,
        {
          role: 'scope',
          unit: 'apps/api/src/modules/analytics/hr-dashboard-routes.ts#analyticsScope',
          anchor: 'const scope = await requestScope(c, deps, base, object)',
        },
        {
          role: 'scope',
          unit: `${ROWS}#boardRows`,
          anchor: 'employmentVisible(x.a, sql`m`)',
        },
        {
          role: 'impl',
          unit: 'apps/api/src/modules/analytics/hr-dashboard.ts#pageRows',
          anchor: '({ id: row.id!, employeeId: row.employeeId, organizationId: row.organizationId })',
        },
        {
          role: 'call',
          unit: `${ROUTES}#route:GET ${EXPORT}`,
          anchor: "{ key: 'organizationId', label: '组织 ID' }",
        },
      ],
    },
    ...selectionChecks(EXPORT),
  ],
};
