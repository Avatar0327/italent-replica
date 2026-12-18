/**
 * 看板明细名称披露（F-542，DEC-961）的 F-039 声明：披露分支不参与准入，只决定明细行的 employeeName / organizationName
 * 是否为 null（人员 / 组织对象查看权 ∩ name 字段权 ∩ 各自数据范围，实现见 name-disclosure.ts）。与 F-599 同口径。
 */
import { MODULE_OBJECTS, PERSONNEL_OBJECT } from '@italent/domain';
import { fixed, listScope, noButton, object, projector } from '../../route-policy/presets.js';

export const NAME_DISCLOSURE_OPTIONAL = {
  personNames: object({
    object: PERSONNEL_OBJECT,
    operation: 'view',
    button: noButton('只决定明细里人员姓名的披露'),
    scope: listScope('analytics.personNames'),
    fields: fixed(['name'], 'DEC-961 / F-542 人员姓名按字段权与人员范围披露', PERSONNEL_OBJECT),
  }),
  orgNames: object({
    object: MODULE_OBJECTS.organization.code,
    operation: 'view',
    button: noButton('只决定明细里组织名称的披露'),
    scope: listScope('analytics.orgNames'),
    fields: fixed(['name'], 'DEC-961 / F-542 组织名称按字段权与组织范围披露', MODULE_OBJECTS.organization.code),
  }),
};

/** 明细行投影：ID 列恒有，名称列按披露分支为 null 或名称。 */
export const detailRows = (name: string) => projector(`analytics.${name}`, `analytics.${name}`);
