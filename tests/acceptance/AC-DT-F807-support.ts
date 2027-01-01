/**
 * F-807 夹具（DEC-1641 / DEC-1642）：职责转交失败原因按读者遮。
 * 读者一律由真实权限内核授权：标准人力管理员身份去掉指定字段，数据范围另授，不用权限替身。
 */
import { bootstrapTenantAdmin } from '@italent/api';
import type { Db, Tenant, User } from '@italent/db';
import { CONTRACT_OBJECT, DUTY_TRANSFER_OBJECT, MODULE_OBJECTS } from '@italent/domain';
import { expect } from 'vitest';
import { EMPLOYMENT_OBJECT } from '../../apps/api/src/modules/employment/context.js';
import { createPermissionAuthorizer } from '../../apps/api/src/modules/permission/authorizer.js';
import { MAIN, ORG } from './AC-OA-head-support.js';
import {
  addMember,
  BASE as PERMISSION,
  createProfile,
  grant,
  makeGrantable,
  type PermissionWorld,
  setObjectPermission,
} from './AC-PRM-support.js';
import { HR } from './support/f061.js';
import { cmd, type RequestOptions, tenantApi } from './support/tenant-api.js';

export const EMPLOYMENT = '/api/tenant/employment';
export const DUTY_RECORDS = '/api/tenant/duty-transfers/records?tab=all';
export const DATA_CHANGES = '/api/tenant/audit/data-changes';

/** 看得到职责转交内容的人看到的统一文案（DEC-1634 起三处同一句）。 */
export const DUTY_HINT = '职责转交未通过校验，请核对接收人、下属和组织角色';
/** 看不到的人看到的通用提示（F-745 先例）。 */
export const GENERAL_HINT = '有无权查看的内容未通过校验';
export const DUTY_FAILURE = { code: 'VALIDATION_FAILED', message: DUTY_HINT, rule: null };
export const GENERAL_FAILURE = { code: 'VALIDATION_FAILED', message: GENERAL_HINT, rule: null };

/** 职责转交执行失败的全部具体原因：码与文字，任何读者都不得看到。 */
export const DUTY_REASONS = {
  TRANSFER_PERSON_NOT_ELIGIBLE: '接收人不是在职员工',
  TRANSFER_SUBORDINATE_NOT_REPORTING: '该员工当前不汇报给调动人',
  TRANSFER_ORG_ROLE_NOT_HELD: '调动人当前未担任该组织角色',
  TRANSFER_ORG_DISABLED: '组织已停用，不能转交',
  DUTY_SUPPLEMENT_NOT_VACANT: '该职责已有承担人，不能补转交',
} as const;
const SPECIFIC = [
  ...Object.entries(DUTY_REASONS).flat(),
  '联动人员须为本租户在职员工且不能为调动人本人',
  '联动人员不可用',
];
export function expectNoSpecificReason(text: string) {
  for (const word of SPECIFIC) expect(text).not.toContain(word);
}

const READER_OBJECTS = [
  EMPLOYMENT_OBJECT,
  DUTY_TRANSFER_OBJECT,
  CONTRACT_OBJECT,
  MODULE_OBJECTS.employee.code,
  MAIN,
  MODULE_OBJECTS.orgAdjustmentDetail.code,
  ORG,
];

export async function realPermission(db: Db, tenant: Tenant, admin: User, clock: () => Date): Promise<PermissionWorld> {
  const adminRecord = await bootstrapTenantAdmin(db, { tenantId: tenant.id, userId: admin.id }, cmd());
  const api = tenantApi(db, { authorize: createPermissionAuthorizer(db, undefined, clock), clock });
  return { db, tenant, admin, adminRecord, api, asAdmin: { user: admin.id, tenant: tenant.id } };
}

export interface ReaderOptions {
  /** 去掉查看与编辑权的字段编码（各对象同名的一并去掉）。 */
  readonly deny?: readonly string[];
  /** 只在合同对象上去掉查看与编辑权的字段编码。 */
  readonly denyContract?: readonly string[];
  /** 不授数据范围的对象（范围为空 = 看不到该对象的任何行）。 */
  readonly unscoped?: readonly string[];
  /** 另授审计管理员，可读数据变更日志。 */
  readonly auditor?: boolean;
}

/** 新建一名真实授权的读者，返回其请求函数。 */
export async function realReader(world: PermissionWorld, label: string, options: ReaderOptions = {}) {
  const user = await addMember(world, label);
  const profile = await createProfile(world, label);
  const ok = async (response: Response, status = 200) =>
    expect(response.status, await response.clone().text()).toBe(status);
  for (const objectCode of READER_OBJECTS) {
    const object = HR.objects.find((entry) => entry.objectCode === objectCode)!;
    expect(object, objectCode).toBeDefined();
    const denied = new Set([
      ...(options.deny ?? []),
      ...(objectCode === CONTRACT_OBJECT ? (options.denyContract ?? []) : []),
    ]);
    const fields = object.fields.map((field) =>
      denied.has(field.fieldCode) ? { ...field, view: false, edit: false } : field,
    );
    const input = { dataOperations: object.dataOperations, fields, buttons: [...object.buttons] };
    await ok(await setObjectPermission(world, profile, input, objectCode));
    if (options.unscoped?.includes(objectCode)) continue;
    await ok(
      await world.api.request('PUT', `${PERMISSION}/profiles/${profile.id}/data-scopes/TenantBase`, {
        ...world.asAdmin,
        ifMatch: 0,
        body: { targetKind: 'entity', targetCode: objectCode, seeAll: true },
      }),
    );
  }
  await makeGrantable(world, [profile.id]);
  await ok(await grant(world, user.id, profile.id), 201);
  if (options.auditor) {
    await ok(
      await world.api.request('POST', `${PERMISSION}/admins`, {
        ...world.asAdmin,
        ifMatch: 0,
        body: {
          userId: user.id,
          role: 'audit_admin',
          grantableAdminRoles: [],
          grantableProfileIds: [],
          contractConfiguration: false,
        },
      }),
      201,
    );
  }
  return (method: string, path: string, request: RequestOptions = {}) =>
    world.api.request(method, path, { tenant: world.tenant.id, ...request, user: user.id });
}
export type Reader = Awaited<ReturnType<typeof realReader>>;

/** 200 响应的原文与解析结果；原文用来断言全文没有具体原因。 */
export async function body<T>(response: Response): Promise<{ text: string; value: T }> {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return { text, value: JSON.parse(text) as T };
}
