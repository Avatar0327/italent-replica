import { sql, withTenant, type Tx } from '@italent/db';
import { MODULE_OBJECTS, tenantLocalDate } from '@italent/domain';
import type { Context, Hono } from 'hono';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantEnv } from '../../tenant-context.js';
import { rowsOf } from '../employment/read-model.js';
import { nearestVisibleParents } from '../org/tree.js';
import { scopeSql, type ModuleScope } from '../permission/module-access.js';
import { objectContext, requestScope } from '../permission/module-route-access.js';
import { dateQuery } from './hr-dashboard-routes.js';

export const ORGANIZATION_CANDIDATES_PATH = '/api/tenant/analytics/organization-candidates';
export const ANALYSIS_CANDIDATE_OBJECTS = {
  HrDashboard: MODULE_OBJECTS.hrDashboard.code,
  HrStructure: MODULE_OBJECTS.hrStructure.code,
  HrMovement: MODULE_OBJECTS.hrMovement.code,
  HrProcessDashboard: MODULE_OBJECTS.hrProcessDashboard.code,
  ContractBoard: MODULE_OBJECTS.contractBoard.code,
  HrRoster: MODULE_OBJECTS.hrRoster.code,
  HrStructureReport: MODULE_OBJECTS.hrStructureReport.code,
  HrMovementReport: MODULE_OBJECTS.hrMovementReport.code,
} as const;

type AnalysisObject = keyof typeof ANALYSIS_CANDIDATE_OBJECTS;

/** DEC-810②：只有这三个报表沿用完整候选树，统计数据仍按各自范围裁剪。 */
export function usesFullReportTree(object: string) {
  return ['HrRoster', 'HrStructureReport', 'HrMovementReport'].includes(object);
}

type OrgScope = Pick<ModuleScope, 'all' | 'orgIds'>;
interface OrganizationCandidate {
  readonly selectable: boolean;
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly enabled: boolean;
}

/** DEC-961：筛选树按租户时点列出行政节点，包含停用版本。只从数据库读取候选所需字段。 */
export async function readOrganizationCandidates(
  tx: Tx,
  tenantId: string,
  asOf: string,
  scope: OrgScope,
  paths = false,
) {
  // DEC-1161：只用解析器给出的组织并集，人员、创建人等行权限不授予组织候选。
  const { all, orgIds } = scope;
  const allowed = scopeSql(
    { all, orgIds, personIds: [], hasDataPermission: all || !!orgIds.length },
    { org: sql`v.org_id` },
  );
  const versions = sql`
      SELECT v.org_id AS id, v.name, l.parent_org_id AS "parentId", v.enabled, ${allowed} AS selectable
      FROM (
        SELECT DISTINCT ON (org_id) id, org_id, name, enabled, stop_date
        FROM org_versions
        WHERE tenant_id = ${tenantId} AND start_date <= ${asOf}::date
        ORDER BY org_id, start_date DESC, version_no DESC
      ) v
      LEFT JOIN org_hierarchy_links l
        ON l.tenant_id = ${tenantId} AND l.version_id = v.id AND l.dimension = 'admin'
      WHERE v.stop_date >= ${asOf}::date
    `;
  const nodes = rowsOf<OrganizationCandidate>(
    await tx.execute(sql`
      WITH RECURSIVE nodes AS (${versions}), picked AS (
        SELECT * FROM nodes WHERE selectable
        UNION
        SELECT p.* FROM nodes p JOIN picked c ON p.id = c."parentId" WHERE ${paths} AND NOT p.selectable
      ) SELECT * FROM picked ORDER BY id
    `),
  );
  const ids = nodes.map(({ id }) => id);
  const parentOf = new Map<string, string>();
  for (const { id, parentId } of nodes) {
    if (parentId !== null) parentOf.set(id, parentId);
  }
  // 与组织树同口径：只沿时点有效的边找可见祖先，找不到就作为根节点。
  return nearestVisibleParents(ids, { parentOf }).map((parent, position) => ({
    ...nodes[position]!,
    parentId: parent === null ? null : ids[parent]!,
  }));
}

export async function candidateTree(tx: Tx, tenantId: string, asOf: string, scope: OrgScope) {
  const nodes = await readOrganizationCandidates(tx, tenantId, asOf, scope, true);
  // 祖先之间的边单列，路径节点不披露停用状态或统计。
  const parents: Record<string, string> = {};
  const items = nodes.map(({ selectable, ...node }) => {
    if (selectable) return node;
    if (node.parentId) parents[node.id] = node.parentId;
    return { id: node.id, name: node.name, selectable };
  });
  return Object.keys(parents).length ? { items, parents } : { items };
}

function organizationCandidateObject(c: Context): AnalysisObject {
  const object = c.req.query('object') as AnalysisObject | undefined;
  if (!object || !Object.hasOwn(ANALYSIS_CANDIDATE_OBJECTS, object)) {
    throw new AppError('VALIDATION_FAILED', 'object 必须为受支持的人事分析对象');
  }
  return object;
}

export function registerOrganizationCandidates(router: Hono<TenantEnv>, deps: TenantRouteDeps): void {
  router.get(ORGANIZATION_CANDIDATES_PATH, async (c) => {
    const object = organizationCandidateObject(c);
    const ctx = await objectContext(c, deps, ANALYSIS_CANDIDATE_OBJECTS[object], 'view');
    const asOf = dateQuery(c, 'asOf') ?? tenantLocalDate(ctx.now, ctx.timezone);
    const scope = usesFullReportTree(object)
      ? { all: true, orgIds: [] }
      : await requestScope(c, deps, ctx, ANALYSIS_CANDIDATE_OBJECTS[object]);
    return c.json(await withTenant(deps.db, ctx.tenantId, (tx) => candidateTree(tx, ctx.tenantId, asOf, scope)));
  });
}
