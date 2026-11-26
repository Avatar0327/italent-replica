/**
 * AC-EN-BE16-10（16a-6a 扫码管理）夹具：合成租户、组织与授权开关，数据全部 ZZ_BE16_*，邮箱 example.com。
 * 授权器按对象 / 按钮独立开关：码的签发与重置绑 BE16.QrManage，预览绑 BE16.QrShare（设计 §9.3、DEC-967）。
 */
import { useTestDb } from '@italent/testkit';
import { MODULE_OBJECTS } from '@italent/domain';
import { expect } from 'vitest';
import type { Authorizer } from '../../apps/api/src/authorization.js';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { entryWorld } from './AC-EN-BE2a-support.js';
import { tenantApi, type RequestOptions } from './support/tenant-api.js';

export const useDb = useTestDb();
export const SETTINGS = MODULE_OBJECTS.employmentSettings.code;
export const QR = MODULE_OBJECTS.onboardingQrCode.code;
const QR_FIELDS = MODULE_OBJECTS.onboardingQrCode.fields.map((field) => field.code);
export const START = new Date('2026-10-01T12:00:00Z');
export const DAY = 86_400_000;
export const PUBLIC_PATH = '/api/onboarding/public/code-explanation';
export const CODE_TOKEN_HEADER = 'x-code-token';

export interface Rights {
  admin: boolean;
  edit: boolean;
  qrView: boolean;
  qrManage: boolean;
  qrShare: boolean;
  settingsOrgs: string[];
}

export type Receipt = { id: string; revision: number; status: string; expiresAt?: string | null };
export type Code = Receipt & { purpose: string; schemeId: string | null; version: number };
export type Preview = { purpose: string; link: string; qrPayload: string; expiresAt: string | null };
export type Explanation = { purpose: string; available: boolean; title: string; summary: string };

export async function json<T>(res: Response, status: number): Promise<T> {
  expect(res.status, await res.clone().text()).toBe(status);
  return (await res.json()) as T;
}

/** 一个租户的 HTTP 会话；clock 可调，供有效期用例推进时间。 */
export async function world(label: string, shared?: { now: Date }) {
  const { db } = useDb();
  const w = await entryWorld(db, label);
  const tenant = w.session.tenant.id;
  const clock = shared ?? { now: START };
  const rights: Rights = {
    admin: true,
    edit: true,
    qrView: true,
    qrManage: true,
    qrShare: true,
    settingsOrgs: [w.org.id],
  };
  const authorize: Authorizer = ({ action, resource, fields }) => {
    if (action === 'admin.other_settings' || action === 'tenant.employment.configuration.write') return rights.admin;
    if (resource === SETTINGS)
      return (
        (action === 'object.view' || action === 'object.create' || (action === 'object.update' && rights.edit)) &&
        fields?.includes('addSchemes') === true
      );
    if (resource?.startsWith(QR) !== true) return false;
    if (action === 'object.button')
      return resource.includes('BE16.QrManage') ? rights.qrManage : resource.includes('BE16.QrShare') && rights.qrShare;
    if (action === 'object.view') return rights.qrView;
    return (action === 'object.create' || action === 'object.update') && rights.qrManage;
  };
  registerScopeProvider(authorize, {
    authorize: async (request) => authorize(request),
    scope: async () => ({
      all: false,
      hasDataPermission: rights.settingsOrgs.length > 0,
      orgIds: rights.settingsOrgs,
      personIds: [],
      terms: [{ dimension: 'organization', orgIds: rights.settingsOrgs, personIds: [] }],
    }),
    fields: async (_tenant, _user, code) =>
      new Set(code === SETTINGS ? ['addSchemes'] : code === QR && rights.qrView ? QR_FIELDS : []),
  });
  const api = tenantApi(db, { authorize, clock: () => clock.now });
  const user = w.session.user.id;
  const request = (method: string, path: string, options: RequestOptions = {}) =>
    api.request(method, '/api/tenant/onboarding' + path, { tenant, user, ...options });
  const explain = (purpose: string, token: string) =>
    // 令牌只放请求头：不进 URL、不进请求体，也就不进访问日志与命令台账（AGENTS §5）。
    api.app.request(`${PUBLIC_PATH}?purpose=${purpose}`, { headers: { [CODE_TOKEN_HEADER]: token } });
  const scheme = async (name: string, extra: Record<string, unknown> = {}) =>
    json<Receipt>(
      await request('POST', '/add-schemes', {
        ifMatch: 0,
        body: { name, orgId: w.org.id, fields: [{ code: 'name', required: true }], ...extra },
      }),
      201,
    );
  const issue = async (body: Record<string, unknown>) =>
    json<Receipt>(await request('POST', '/codes', { ifMatch: 0, body }), 201);
  const tokenOf = async (id: string) => {
    const preview = await json<Preview>(await request('GET', `/codes/${id}/preview`), 200);
    return preview.link.split('#')[1]!;
  };
  return { ...w, db, tenant, user, rights, clock, api, request, explain, scheme, issue, tokenOf };
}
export type World = Awaited<ReturnType<typeof world>>;
