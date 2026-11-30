/**
 * F-542 看板明细名称披露夹具：同一个请求里，看板对象（HrDashboard 等）的查看权与范围是一回事，
 * 人员对象（TenantBase.EmployeeInformation）与组织对象（TenantBase.Organization）的“名称字段权 + 数据范围”是另一回事；
 * 披露名称只看后两者，不看明细来自哪个看板 / 哪个来源。这里的授权器让两边可以分别配置，并能在两次请求之间撤权。
 */
import { AppError, type Authorizer } from '@italent/api';
import { MODULE_OBJECTS, PERSONNEL_OBJECT } from '@italent/domain';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { EMPTY_SCOPE, type ModuleScope } from '../../apps/api/src/modules/permission/scope-types.js';

export const ORGANIZATION_OBJECT = MODULE_OBJECTS.organization.code;
export { PERSONNEL_OBJECT };

export const ALL_SCOPE: ModuleScope = { ...EMPTY_SCOPE, all: true, hasDataPermission: true };

/** 某个对象的授权：对象查看权、可看字段、数据范围。 */
export interface ObjectGrant {
  canView: boolean;
  fields: ReadonlySet<string>;
  scope: ModuleScope;
  /** 详情页（`<对象>.detail`）单独配置的范围；没配就沿用 scope。组织名称跟组织详情页走（F-542 第 2 轮 P2-1）。 */
  detailScope?: ModuleScope;
  /** 解析该对象范围时抛 413（范围超过有界解析上限），用来证明范围失败只让名称变 null、不拖垮看板行。 */
  scopeFails?: boolean;
}
export type DisclosureGrants = Record<string, ObjectGrant>;

/** 授权器收到的范围解析请求（对象 + 页面编码）；测试用它断言“没有披露权 / 没有要查的 ID 时不解析范围”。 */
export const scopeQueries: { objectCode: string | undefined; pageCode: string | undefined }[] = [];

export const fullGrant = (): ObjectGrant => ({ canView: true, fields: new Set(['name']), scope: ALL_SCOPE });

/**
 * grants 里没配的对象一律全放开（看板对象、审批等不是本单要测的）；人员 / 组织对象按 grants 配置。
 * grants 是可变引用：测试在两次请求之间改它，就是“撤权后再查”。
 */
export function disclosureAuthorizer(grants: DisclosureGrants): Authorizer {
  const of = (object: string | undefined): ObjectGrant => (object && grants[object]) || fullGrant();
  const authorize: Authorizer = (request) =>
    request.action === 'object.view' ? of(request.resource?.split('#')[0]).canView : true;
  registerScopeProvider(authorize, {
    scope: async (query) => {
      scopeQueries.push({ objectCode: query.objectCode, pageCode: query.pageCode });
      const grant = of(query.objectCode);
      if (grant.scopeFails) throw new AppError('PAYLOAD_TOO_LARGE', '数据范围超过有界解析上限');
      return query.pageCode?.endsWith('.detail') && grant.detailScope ? grant.detailScope : grant.scope;
    },
    authorize: async (request) => authorize(request),
    fields: async (_tenantId, _userId, object) => of(object).fields,
  });
  return authorize;
}
