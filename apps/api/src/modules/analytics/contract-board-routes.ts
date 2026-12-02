/**
 * 合同情况看板（B55）的只读路由（R2 BE-13a，规格 35“补充：BE-13…”）：
 * - GET /api/tenant/analytics/contract-board?asOf=&changeFrom=&changeTo=&conditions=&linkage=：8 个组件；
 * - GET …/contract-board/components/:code?group=&page=&pageSize=：构成数字（或某个分组）的申请单 / 合同明细，分页。
 * 对象 TenantBase.ContractBoard 的查看权与数据范围；下载沿用详情投影并在交付前写操作日志（F-547 §5）。
 */
import { withTenant, type Tx } from '@italent/db';
import { CONTRACT_BOARD_COMPONENTS, CONTRACT_BOARD_OBJECT } from '@italent/domain';
import type { Context, Hono } from 'hono';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantEnv } from '../../tenant-context.js';
import { pageQuery } from '../job/context.js';
import { objectContext } from '../permission/module-route-access.js';
import { registerPersonScopedObject } from '../permission/scope-resolver.js';
import type { BoardOutlet } from './board-query.js';
import { COMPONENT_EXPORT_PAGE, exportComponent } from './component-export.js';
import { requireContractCandidates } from './contract-board-candidates.js';
import { contractBoardQuery } from './contract-board-query.js';
import {
  contractBoardComponents,
  contractBoardPage,
  isGroupedContractComponent,
  requireContractLinkage,
  type ContractBoardContext,
} from './contract-board.js';
import { dashboardRenewalTypes } from './hr-dashboard.js';
import { analyticsScope, dateQuery } from './hr-dashboard-routes.js';
import { groupQuery } from './hr-structure-routes.js';
import { resolveNameDisclosure, withPersonOrgNames } from './name-disclosure.js';

export const CONTRACT_BOARD_BASE = '/api/tenant/analytics/contract-board';

registerPersonScopedObject(CONTRACT_BOARD_OBJECT);

/** 变动日期缺省为 asOf 所在年的全年。 */
function boardDates(c: Context, asOf: string): ContractBoardContext['filter'] {
  const year = asOf.slice(0, 4);
  const defaults = { changeFrom: `${year}-01-01`, changeTo: `${year}-12-31` };
  // F-608 §4.2：D/E 可回传 A 的整个默认年，即使 asOf 计算窗口的上下界更窄。
  const effective = (key: keyof typeof defaults) =>
    c.req.query(key) === defaults[key] ? defaults[key] : (dateQuery(c, key) ?? defaults[key]);
  const changeFrom = effective('changeFrom');
  const changeTo = effective('changeTo');
  if (changeFrom > changeTo) throw new AppError('VALIDATION_FAILED', 'changeFrom 不能晚于 changeTo');
  return { changeFrom, changeTo };
}

async function boardContext(c: Context<TenantEnv>, deps: TenantRouteDeps) {
  const base = await objectContext(c, deps, CONTRACT_BOARD_OBJECT, 'view');
  return base;
}

async function boardReadContext(
  c: Context<TenantEnv>,
  deps: TenantRouteDeps,
  base: Awaited<ReturnType<typeof boardContext>>,
  outlet: BoardOutlet,
) {
  const query = contractBoardQuery(c, outlet);
  const ctx = await analyticsScope(c, deps, base, CONTRACT_BOARD_OBJECT);
  return { ...ctx, query, filter: boardDates(c, ctx.asOf) };
}

function loadContractBoard<T>(
  deps: TenantRouteDeps,
  { base, asOf, scope, filter, query }: Awaited<ReturnType<typeof boardReadContext>>,
  read: (tx: Tx, x: ContractBoardContext) => Promise<T>,
) {
  const { tenantId, timezone } = base;
  return withTenant(
    deps.db,
    tenantId,
    async (tx) => {
      await requireContractCandidates(tx, deps, base, query.conditions);
      const renewalTypeIds = await dashboardRenewalTypes(tx, tenantId);
      const x = { a: { tenantId, asOf, timezone, scope, renewalTypeIds }, filter, query };
      await requireContractLinkage(tx, x);
      return read(tx, x);
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

function componentQuery(c: Context) {
  const component = CONTRACT_BOARD_COMPONENTS.find((item) => item.code === c.req.param('code'));
  if (!component) throw new AppError('NOT_FOUND', '组件不存在');
  const group = groupQuery(c);
  if (group !== undefined && !isGroupedContractComponent(component.code))
    throw new AppError('VALIDATION_FAILED', '该组件没有分组');
  return { component, group };
}

export function registerContractBoardRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get(CONTRACT_BOARD_BASE, async (c) => {
    const ctx = await boardContext(c, deps);
    const read = await boardReadContext(c, deps, ctx, 'overview');
    const components = await loadContractBoard(deps, read, contractBoardComponents);
    return c.json({ asOf: read.asOf, ...read.filter, hasDataPermission: read.scope.hasDataPermission, components });
  });

  router.get(`${CONTRACT_BOARD_BASE}/components/:code`, async (c) => {
    const ctx = await boardContext(c, deps);
    const read = await boardReadContext(c, deps, ctx, 'detail');
    const { component, group } = componentQuery(c);
    const page = pageQuery(c);
    const result = await loadContractBoard(deps, read, async (tx, x) => {
      const result = await contractBoardPage(tx, component.code, x, group, page);
      // F-542：候选权限与姓名授权交错时，条件命中行和名称不能由两个不同的快照拼接。
      return {
        ...result,
        items: await withPersonOrgNames(resolveNameDisclosure(deps, ctx, tx), read.asOf, result.items),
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

  router.get(`${CONTRACT_BOARD_BASE}/components/:code/export`, async (c) => {
    const ctx = await boardContext(c, deps);
    const read = await boardReadContext(c, deps, ctx, 'export');
    const { component, group } = componentQuery(c);
    const result = await loadContractBoard(deps, read, (tx, x) =>
      contractBoardPage(tx, component.code, x, group, COMPONENT_EXPORT_PAGE),
    );
    const idLabel = component.kind === 'value' && component.code !== '3.1.17' ? '申请单 ID' : '合同记录 ID';
    return exportComponent(
      c,
      deps,
      ctx,
      {
        board: 'contract-board',
        object: CONTRACT_BOARD_OBJECT,
        component,
        asOf: read.asOf,
        columns: [
          { key: 'id', label: idLabel },
          { key: 'employeeId', label: '员工 ID' },
          { key: 'organizationId', label: '组织 ID' },
        ],
      },
      result,
    );
  });
}
