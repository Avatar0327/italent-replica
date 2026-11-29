import { buttonResource, MODULE_OBJECTS } from '@italent/domain';
import { requirePermission, type Authorizer } from '../../authorization.js';
import type { TenantContext } from '../../tenant-context.js';
import { requireObjectWrite } from '../permission/object-write.js';

/** 二维码对象与两个按钮（设计 §9.3、DEC-967）：管理绑 QrManage，预览分享绑 QrShare，两者互相独立。 */
export const QR_OBJECT = MODULE_OBJECTS.onboardingQrCode.code;
export const QR_MANAGE = buttonResource(QR_OBJECT, 'BE16.QrManage', 'list');
export const QR_SHARE = buttonResource(QR_OBJECT, 'BE16.QrShare', 'detail');
export const ADD_SCHEMES_FIELDS = ['addSchemes'] as const;
export const SCHEME_WRITE_ALIAS = 'tenant.employment.configuration.write';
const SETTINGS = MODULE_OBJECTS.employmentSettings.code;

const button = (authorize: Authorizer, ctx: TenantContext, resource: string) =>
  requirePermission(authorize, { ...ctx, action: 'object.button', resource });

/** 码清单：能查看二维码对象，且有管理按钮；清单不含令牌与链接。 */
export async function requireCodeList(authorize: Authorizer, ctx: TenantContext) {
  await requirePermission(authorize, { ...ctx, action: 'object.view', resource: QR_OBJECT });
  await button(authorize, ctx, QR_MANAGE);
}

/** 预览只要查看权 + 分享按钮，不需要管理按钮。 */
export async function requireCodePreview(authorize: Authorizer, ctx: TenantContext) {
  await requirePermission(authorize, { ...ctx, action: 'object.view', resource: QR_OBJECT });
  await button(authorize, ctx, QR_SHARE);
}

/**
 * 签发 / 重置 / 撤销：校验 Q 对象的操作权与 QrManage 按钮。status、issuedAt、expiresAt、version 等都是服务端生成的
 * 系统字段，不是客户可写字段，不送进字段编辑校验（否则真实授权器必然 403，Sol 第 1 轮 P1-1）。
 */
export async function requireCodeWrite(authorize: Authorizer, ctx: TenantContext, kind: 'issue' | 'reset' | 'revoke') {
  await button(authorize, ctx, QR_MANAGE);
  await requireObjectWrite(authorize, ctx, {
    objectCode: QR_OBJECT,
    operation: kind === 'issue' ? 'create' : 'update',
    payload: {},
  });
}

/** 添加方案读取：租户管理员 + 任职设置 addSchemes 字段查看权（DEC-983 同口径）。 */
export async function requireSchemeView(authorize: Authorizer, ctx: TenantContext) {
  await requirePermission(authorize, { ...ctx, action: 'admin.other_settings' });
  await requirePermission(authorize, {
    ...ctx,
    action: 'object.view',
    resource: SETTINGS,
    fields: [...ADD_SCHEMES_FIELDS],
  });
}

/** 添加方案写入（新建、编辑、归档同口径，DEC-983）：管理员写入别名 + 任职设置 addSchemes 字段的编辑权。 */
export async function requireSchemeWrite(authorize: Authorizer, ctx: TenantContext) {
  await requirePermission(authorize, { ...ctx, action: SCHEME_WRITE_ALIAS, resource: SETTINGS });
  await requireObjectWrite(authorize, ctx, {
    objectCode: SETTINGS,
    operation: 'update',
    payload: { addSchemes: true },
  });
}
