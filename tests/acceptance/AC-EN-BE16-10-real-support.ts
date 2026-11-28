/**
 * AC-EN-BE16-10 第 2 轮夹具：真实授权器（不注入授权桩）。操作者是持有业务身份的普通成员，不是租户管理员；
 * 租户、组织与方案都是合成数据（ZZ_BE16_*），邮箱 example.com，租户内写入走 withTenant 之外的 HTTP 接口。
 */
import { MODULE_OBJECTS, type AdminRole } from '@italent/domain';
import type { Db } from '@italent/db';
import { expect } from 'vitest';
import { auditApi } from './AC-AUD-support.js';
import {
  addMember,
  createProfile,
  grant,
  makeGrantable,
  seedPermissionWorld,
  setObjectPermission,
  type ProfileBody,
} from './AC-PRM-support.js';
import { memberWithAdminRole } from './AC-PRM-users-support.js';
import { tenantApi, type RequestOptions } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

export const REAL_NOW = '2026-10-01T01:00:00.000Z';
export const SETTINGS = MODULE_OBJECTS.employmentSettings.code;
export const QR = MODULE_OBJECTS.onboardingQrCode.code;
export const QR_FIELDS = MODULE_OBJECTS.onboardingQrCode.fields.map((field) => field.code);
export const ALL_BUTTONS = ['BE16.QrManage', 'BE16.QrShare'];

export interface OperatorOptions {
  /** 二维码对象可查看的字段；缺省为全部。 */
  readonly qrFields?: readonly string[];
  readonly buttons?: readonly string[];
  readonly create?: boolean;
  readonly update?: boolean;
  /** 任职设置的行政组织范围；null = 不配数据范围（默认空）。 */
  readonly orgs?: readonly string[] | null;
  readonly admin?: AdminRole;
}

type Json = { id: string; revision: number };

export async function realWorld(db: Db) {
  const world = await seedPermissionWorld(db);
  const clock = () => new Date(REAL_NOW);
  const setup = tenantApi(db, { clock });
  const real = tenantApi(db, { authorize: undefined, clock });
  const audit = auditApi(db, REAL_NOW, { authorize: undefined });

  async function created(response: Response, status = 201): Promise<Json> {
    expect(response.status, await response.clone().text()).toBe(status);
    return (await response.json()) as Json;
  }
  const org = (name: string) =>
    setup
      .request('POST', '/api/tenant/org/organizations', {
        ...world.asAdmin,
        ifMatch: 0,
        body: { name, establishedOn: '2025-01-01', parents: { admin: { parentId: world.tenant.id } } },
      })
      .then((response) => created(response));
  /** 方案和对照码由“全部允许”的接口建好，被测的是真实授权器下的操作者。 */
  const scheme = (orgId: string, name: string, extra: Record<string, unknown> = {}) =>
    setup
      .request('POST', '/api/tenant/onboarding/add-schemes', {
        ...world.asAdmin,
        ifMatch: 0,
        body: { name, orgId, fields: [{ code: 'name', required: true }], ...extra },
      })
      .then((response) => created(response));
  const seedCode = (body: Record<string, unknown>) =>
    setup
      .request('POST', '/api/tenant/onboarding/codes', { ...world.asAdmin, ifMatch: 0, body })
      .then((response) => created(response));

  async function operator(label: string, options: OperatorOptions = {}) {
    const member = options.admin
      ? (await memberWithAdminRole(world, options.admin, label)).user
      : await addMember(world, label);
    const profile = await createProfile(world, `be16_${label}_${uniqueSuffix()}`.slice(0, 60));
    await objectPermission(profile, QR, {
      fields: options.qrFields ?? QR_FIELDS,
      buttons: options.buttons ?? ALL_BUTTONS,
      create: options.create ?? true,
      update: options.update ?? true,
    });
    await objectPermission(profile, SETTINGS, { fields: ['addSchemes'], buttons: [], create: true, update: true });
    await makeGrantable(world, [profile.id]);
    expect((await grant(world, member.id, profile.id)).status).toBe(201);
    const operatorState = { user: member.id, tenant: world.tenant.id, scopeRevision: 0 };
    if (options.orgs) await setScope(operatorState, { kind: 'org_range', orgRanges: options.orgs.map(inclusive) });
    const as = { user: member.id, tenant: world.tenant.id };
    return {
      as,
      userId: member.id,
      profile,
      setScope: (body: object) => setScope(operatorState, body),
      request: (method: string, path: string, extra: RequestOptions = {}) =>
        real.request(method, '/api/tenant/onboarding' + path, { ...as, ...extra }),
    };
  }
  const inclusive = (orgId: string) => ({ orgId, includeDescendants: true });

  async function objectPermission(
    profile: ProfileBody,
    objectCode: string,
    spec: { fields: readonly string[]; buttons: readonly string[]; create: boolean; update: boolean },
  ) {
    const response = await setObjectPermission(
      world,
      profile,
      {
        dataOperations: { create: spec.create, update: spec.update, delete: false },
        fields: spec.fields.map((fieldCode) => ({ fieldCode, view: true, edit: objectCode === SETTINGS })),
        buttons: spec.buttons.map((buttonCode) => ({
          buttonCode,
          level: buttonCode === 'BE16.QrManage' ? 'list' : 'detail',
        })),
      },
      objectCode,
    );
    expect(response.status, await response.clone().text()).toBe(200);
  }

  async function setScope(state: { user: string; scopeRevision: number }, body: object) {
    const response = await world.api.request('PUT', `/api/tenant/permission/scopes/${state.user}/TenantBase`, {
      ...world.asAdmin,
      ifMatch: state.scopeRevision,
      body,
    });
    expect(response.status, await response.clone().text()).toBe(200);
    state.scopeRevision = ((await response.json()) as { revision: number }).revision;
  }

  /** qr 为 false 时审计查阅者没有二维码对象的任何权限（只能看添加方案）。 */
  const auditor = async (label = 'auditor', options: { qr?: boolean } = {}) => {
    const viewer = await memberWithAdminRole(world, 'tenant_admin', `${label}-${uniqueSuffix()}`);
    const profile = await createProfile(world, `be16_aud_${uniqueSuffix()}`.slice(0, 60));
    if (options.qr !== false)
      await objectPermission(profile, QR, { fields: QR_FIELDS, buttons: ALL_BUTTONS, create: false, update: false });
    await objectPermission(profile, SETTINGS, { fields: ['addSchemes'], buttons: [], create: false, update: false });
    await makeGrantable(world, [profile.id]);
    expect((await grant(world, viewer.user.id, profile.id)).status).toBe(201);
    const state = { user: viewer.user.id, scopeRevision: 0 };
    return { as: viewer.as, setScope: (body: object) => setScope(state, body) };
  };

  return { world, db, setup, real, audit, org, scheme, seedCode, operator, auditor, inclusive };
}
export type RealWorld = Awaited<ReturnType<typeof realWorld>>;
