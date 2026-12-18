/**
 * F-612 第 2 轮：生产授权器验收夹具。操作人是普通成员，只持有任职记录、组织两个对象的功能授权和一条组织范围；
 * 不注入自定义授权器、不写死范围或字段集合。撤名称字段权、收缩组织详情范围都是对持久化授权数据的真实修改。
 */
import { bootstrapTenantAdmin } from '@italent/api';
import { MODULE_OBJECTS } from '@italent/domain';
import { expect } from 'vitest';
import {
  addMember,
  createProfile,
  grant,
  makeGrantable,
  setObjectPermission,
  type ProfileBody,
} from './AC-PRM-support.js';
import { AT, ORGANIZATION, uniqueKey, type RecordWorld } from './AC-EMP-F361-support.js';
import { cmd, tenantApi, type RequestOptions } from './support/tenant-api.js';

const PERMISSION = '/api/tenant/permission';
const EMPLOYMENT_OBJECT = MODULE_OBJECTS.employmentRecord;
const ORGANIZATION_OBJECT = MODULE_OBJECTS.organization;

type ObjectDefinition = typeof EMPLOYMENT_OBJECT;

/** 对象全部字段可见可改、全部按钮开放（数据操作按需）；`hidden` 里的字段撤销查看与编辑。 */
function permissionOf(definition: ObjectDefinition, hidden: readonly string[] = []) {
  return {
    dataOperations: { create: true, update: true, delete: true },
    fields: definition.fields.map((field) => ({
      fieldCode: field.code,
      view: !hidden.includes(field.code),
      edit: !hidden.includes(field.code) && !field.system,
    })),
    buttons: definition.buttons.map((button) => ({ buttonCode: button.code, level: button.level })),
  };
}

export async function realOperator(w: RecordWorld) {
  const api = tenantApi(w.db, { authorize: undefined, clock: () => new Date(AT) });
  const seed = {
    db: w.db,
    tenant: w.session.tenant,
    admin: w.session.user,
    adminRecord: await bootstrapTenantAdmin(w.db, { tenantId: w.as.tenant, userId: w.as.user }, cmd()),
    api,
    asAdmin: w.as,
  };
  const member = await addMember(seed, 'f612-operator');
  const as = { user: member.id, tenant: w.as.tenant };
  const profile: ProfileBody = await createProfile(seed, `f612-${uniqueKey('op')}`);
  const employment = await setObjectPermission(seed, profile, permissionOf(EMPLOYMENT_OBJECT), EMPLOYMENT_OBJECT.code);
  expect(employment.status, await employment.clone().text()).toBe(200);
  await setOrganizationFields();
  await makeGrantable(seed, [profile.id]);
  expect((await grant(seed, member.id, profile.id)).status).toBe(201);

  async function setOrganizationFields(...hidden: string[]) {
    const response = await setObjectPermission(seed, profile, permissionOf(ORGANIZATION_OBJECT, hidden), ORGANIZATION);
    expect(response.status, await response.clone().text()).toBe(200);
  }

  async function setEmployeeFields(...hidden: string[]) {
    const definition = MODULE_OBJECTS.employee;
    const response = await setObjectPermission(seed, profile, permissionOf(definition, hidden), definition.code);
    expect(response.status, await response.clone().text()).toBe(200);
  }

  let scopeRevision = 0;
  /** 组织范围写入租户基础应用的（用户 × 应用）数据范围；组织详情与任职记录共用它。 */
  async function setScope(...orgIds: string[]) {
    const response = await api.request('PUT', `${PERMISSION}/scopes/${member.id}/TenantBase`, {
      ...w.as,
      ifMatch: scopeRevision,
      body: { kind: 'org_range', orgRanges: orgIds.map((orgId) => ({ orgId, includeDescendants: false })) },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    scopeRevision = ((await response.json()) as { revision: number }).revision;
  }

  const request = (method: string, path: string, options: RequestOptions = {}) =>
    api.request(method, path, { ...options, ...as });
  return { as, api, request, setScope, setOrganizationFields, setEmployeeFields };
}
