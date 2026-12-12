/**
 * 团队人事看板（35 §2.1b、AC-HA-06，DEC-763③）只读路由：
 * - GET /api/tenant/analytics/team-dashboard?asOf=&departmentId=&departmentIncludeChildren=：6.01 / 6.03 / 6.08；
 * - GET …/team-dashboard/components/:code?group=&page=&pageSize=：构成数字（或某个分组）的人员明细。
 * 没有授权对象：调用者必须是租户的在职成员（中间件已验），范围完全由调用者的负责部门 + 汇报关系算出（team-dashboard.ts），
 * 不读角色数据范围；绑定了人员档案的成员直接调用都只会得到本人（没有下属时），不报错也不多给别人；
 * 没有绑定人员档案的成员（外部用户）与“组件不存在”同一个 404，不给 200 空看板，也不暴露机器原因。
 * GET …/team-dashboard/organization-candidates：当前负责部门与团队成员所在部门，附不可选的祖先路径（DEC-1161）。
 */
import { withTenant, type Tx } from '@italent/db';
import { TEAM_DASHBOARD_COMPONENTS, tenantLocalDate } from '@italent/domain';
import type { Context, Hono } from 'hono';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import { tenantOf, type TenantEnv } from '../../tenant-context.js';
import { pageQuery } from '../job/context.js';
import { MAX_SCOPE_IDS } from '../permission/scope-hierarchy.js';
import { unavailableBoardSelection } from './board-query.js';
import { dateQuery } from './hr-dashboard-routes.js';
import { structurePeopleWhere, type StructurePerson } from './hr-structure.js';
import {
  componentMembers,
  filterPeople,
  isGrouped,
  structureComponents,
  type StructureLookup,
} from './hr-structure-board.js';
import { BOARD_EMPLOY_TYPES, departmentFilter, groupQuery, lookupOf } from './hr-structure-routes.js';
import { candidateTree } from './organization-candidates.js';
import { teamVisibility } from './team-dashboard.js';

export const TEAM_DASHBOARD_BASE = '/api/tenant/analytics/team-dashboard';
const NOT_FOUND_TEXT = '组件不存在';
const SHOWN = new Set<string>(TEAM_DASHBOARD_COMPONENTS.map((item) => item.code));

type TeamData = { asOf: string; lookup: StructureLookup; people: StructurePerson[] };

function teamRead(c: Context<TenantEnv>, deps: TenantRouteDeps, render: 'tree' | ((data: TeamData) => Response)) {
  const { tenantId, userId, timezone } = tenantOf(c);
  // 重放历史筛选也必须按今天的负责关系与汇报链授权，asOf 只决定数据和行政树版本。
  const today = tenantLocalDate(deps.clock(), timezone);
  const asOf = dateQuery(c, 'asOf') ?? today;
  const filter = departmentFilter(c);
  const read = async (tx: Tx) => {
    const team = await teamVisibility(tx, { tenantId, userId, asOf: today });
    if (!team) throw new AppError('NOT_FOUND', NOT_FOUND_TEXT);
    const members = (date: string) =>
      structurePeopleWhere(tx, { tenantId, asOf: date }, BOARD_EMPLOY_TYPES, team.visible);
    let current: StructurePerson[] | undefined;
    if (render === 'tree' || filter.departmentId) {
      current = await members(today);
      const ids = new Set(team.ledIds);
      for (const { departmentId } of current) if (departmentId) ids.add(departmentId);
      if (ids.size > MAX_SCOPE_IDS) throw new AppError('PAYLOAD_TOO_LARGE', '数据范围超过有界解析上限');
      const tree = await candidateTree(tx, tenantId, asOf, { all: false, orgIds: [...ids] });
      if (filter.departmentId && !tree.items.some(({ id }) => id === filter.departmentId && ids.has(id))) {
        unavailableBoardSelection();
      }
      if (render === 'tree') return c.json(tree);
    }
    const lookup = await lookupOf(tx, tenantId, asOf);
    const people = current && today === asOf ? current : await members(asOf);
    return render({ asOf, lookup, people: filterPeople(people, filter, lookup.tree) });
  };
  return withTenant(deps.db, tenantId, read, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

export function registerTeamDashboardRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get(`${TEAM_DASHBOARD_BASE}/organization-candidates`, (c) => teamRead(c, deps, 'tree'));
  router.get(TEAM_DASHBOARD_BASE, (c) =>
    teamRead(c, deps, ({ asOf, lookup, people }) =>
      c.json({
        asOf,
        components: structureComponents(people, lookup).filter((item) => SHOWN.has(item.code)),
      }),
    ),
  );

  router.get(`${TEAM_DASHBOARD_BASE}/components/:code`, (c) => {
    const component = TEAM_DASHBOARD_COMPONENTS.find((item) => item.code === c.req.param('code'));
    if (!component) throw new AppError('NOT_FOUND', NOT_FOUND_TEXT);
    const group = groupQuery(c);
    if (group !== undefined && !isGrouped(component.code)) throw new AppError('VALIDATION_FAILED', '该组件没有分组');
    const page = pageQuery(c);
    return teamRead(c, deps, ({ asOf, lookup, people }) => {
      const members = componentMembers(component.code, people, lookup, group)!;
      return c.json({
        asOf,
        ...component,
        group: group ?? null,
        total: members.length,
        items: members
          .slice(page.offset, page.offset + page.limit)
          .map((p) => ({ id: p.id, employeeId: p.id, organizationId: p.departmentId })),
        page: page.page,
        pageSize: page.pageSize,
      });
    });
  });
}
