/**
 * 看板明细名称披露（F-542，DEC-961）的披露义务：人员 / 组织对象查看权 + name 字段权 + 各自数据范围只决定明细里
 * employeeName / organizationName 是否为 null，不参与准入，也不扩大明细行（行仍由看板自己的对象与范围裁剪）。
 * 五个看板明细（B48 / B49 / B50 / B51 / B55）共用 name-disclosure.ts 的同一份解析，所以证据只在调用点上不同。
 */
import { list } from './scopes.js';
import type { Evidence, Obligation } from './types.js';

const DISCLOSURE = 'apps/api/src/modules/analytics/name-disclosure.ts';

export const nameDisclosure = (routes: string, path: string, callAnchor: string): Obligation[] => {
  const call: Evidence = { role: 'call', unit: `${routes}#route:GET ${path}`, anchor: callAnchor };
  return [
    {
      perm: 'obj:TenantBase.EmployeeInformation:view',
      purpose: 'disclosure:personNames',
      need: list('analytics.personNames'),
      facts: [],
      note: '人员姓名按人员对象查看权、name 字段权与人员范围披露；无权只给 ID（名称为 null），不影响明细行与计数。',
      at: [
        call,
        {
          role: 'impl',
          unit: `${DISCLOSURE}#resolveNameDisclosure`,
          anchor: 'if (!(await disclosable(PERSONNEL_OBJECT))) return undefined;',
        },
        {
          role: 'impl',
          unit: `${DISCLOSURE}#resolveNameDisclosure`,
          anchor: 'return viewable && (fields === undefined || fields.has(NAME_FIELD));',
        },
        {
          role: 'scope',
          unit: `${DISCLOSURE}#resolveNameDisclosure`,
          anchor: 'resolveModuleScopeInTransaction(deps, ctx, tx, PERSONNEL_OBJECT,',
        },
        { role: 'scope', unit: `${DISCLOSURE}#resolveNameDisclosure`, anchor: 'personScope(person)' },
      ],
    },
    {
      perm: 'obj:TenantBase.Organization:view',
      purpose: 'disclosure:orgNames',
      need: list('analytics.orgNames'),
      facts: ['object:object.* 动作'],
      note: '组织名称按组织对象查看权、name 字段权与组织范围披露；无权只给 ID（名称为 null），不影响明细行与计数。',
      at: [
        call,
        {
          role: 'impl',
          unit: `${DISCLOSURE}#resolveNameDisclosure`,
          anchor: 'if (!(await disclosable(ORGANIZATION_OBJECT))) return undefined;',
        },
        {
          role: 'impl',
          unit: `${DISCLOSURE}#resolveNameDisclosure`,
          anchor: "action: 'object.view', resource: objectCode",
        },
        {
          role: 'scope',
          unit: `${DISCLOSURE}#resolveNameDisclosure`,
          anchor: 'resolveModuleScopeInTransaction(deps, ctx, tx, ORGANIZATION_OBJECT,',
        },
        {
          role: 'scope',
          unit: `${DISCLOSURE}#resolveNameDisclosure`,
          anchor: 'scopeSql(orgScope, { org: sql`v.org_id`, creator })',
        },
      ],
    },
  ];
};
