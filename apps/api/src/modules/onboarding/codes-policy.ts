import { defineTable } from '../../route-policy/index.js';
import {
  admin,
  all,
  BAD_REQUEST,
  button,
  fixed,
  guardScope,
  listScope,
  noButton,
  NOT_FOUND,
  object,
  projector,
  publicRoute,
  write,
} from '../../route-policy/presets.js';
import { QR_OBJECT, SCHEME_WRITE_ALIAS } from './codes-access.js';
import { SETTINGS } from './collection-config-scope.js';

const DEC = 'R2-T01 §9.3 / DEC-967';
const MANAGE = button('BE16.QrManage', 'list');
const SHARE = button('BE16.QrShare', 'detail');

// 列表与实际行为一致（codes.ts view）：id、revision 是寻址与并发所必需的协议键，始终保留、不进字段权交集；
// 业务字段（purpose、schemeId、status、expiresAt、issuedAt、revokedAt、version）按二维码对象的当前字段查看权裁剪。
// 无 purpose 查看权时不得按 purpose 筛选（403），见 listRoute。故用具名投影登记，而不是 fixed + intersect。
const view = projector('onboarding.codeListView', 'onboarding.codeList');
const previewFields = fixed(['purpose', 'link', 'qrPayload', 'expiresAt'], DEC);
const receipt = fixed(['id', 'revision', 'status', 'expiresAt'], DEC);

// 添加码复用当前任职设置范围（R2-T01 §9.1～9.3）：方案码随方案的行政组织范围，采集共用码要求范围非空；
// 范围外与不存在同 404，列表在 LIMIT 之前过滤。
const CODE_SCOPE = 'onboarding.codeScope';
const qrObject = (operation: 'view' | 'create' | 'update', ref: typeof MANAGE, fields: typeof view, list = false) =>
  object({
    object: QR_OBJECT,
    operation,
    button: ref,
    scope: list ? listScope(CODE_SCOPE) : guardScope(CODE_SCOPE, NOT_FOUND),
    fields,
  });

function codeWrite(operation: 'create' | 'update', footprint: string, extra = {}) {
  return all([qrObject(operation, MANAGE, receipt)], receipt, {
    ...extra,
    write: write(
      { guard: 'onboarding.requireCodeWrite' },
      footprint,
      // 返回的回执只含 id、revision、status、expiresAt（不含令牌与链接）；同键重放不信任旧回执，按当前权限与范围
      // 重新复核目标码（codeCommand 的 guard.replayed → codeTarget），范围外与不存在同 404。
      'onboarding.codeScope',
      { ledger: 'single', preconditions: ['assertRevision'] },
    ),
  });
}

function schemeRead(detail: boolean) {
  const fields = projector('onboarding.requireAddSchemeView', 'addSchemes');
  const scope = detail ? guardScope('onboarding.addSchemeScope', NOT_FOUND) : listScope('onboarding.addSchemeScope');
  return all(
    [
      admin('other_settings'),
      object({
        object: SETTINGS,
        operation: 'view',
        scope,
        button: noButton('DEC-983 添加方案按租户管理员和 addSchemes 字段权限判定'),
        fields,
      }),
    ],
    fields,
    detail ? { invalidId: BAD_REQUEST } : {},
  );
}

function schemeChange(byId: boolean, archive = false) {
  const fields = fixed(archive ? [] : ['id', 'revision', 'status'], 'R2-T01 §9.1 / DEC-983');
  const scope = guardScope('onboarding.addSchemeScope', NOT_FOUND);
  return all(
    [
      admin('other_settings', { alias: SCHEME_WRITE_ALIAS }),
      object({
        object: SETTINGS,
        operation: 'update',
        scope,
        button: noButton('DEC-983 方案新建、编辑、归档都用任职设置 addSchemes 字段编辑权'),
        fields,
      }),
    ],
    fields,
    {
      ...(byId ? { invalidId: BAD_REQUEST } : {}),
      write: write(
        { guard: 'onboarding.requireAddSchemeWrite' },
        'onboarding.writeAddScheme',
        'onboarding.addSchemeScope',
        {
          ledger: 'single',
          preconditions: ['assertRevision'],
        },
      ),
    },
  );
}

export const QR_CODE_POLICIES = defineTable('onboarding', {
  'GET /codes': all([qrObject('view', MANAGE, view, true)], view),
  'GET /codes/:id/preview': all([qrObject('view', SHARE, previewFields)], previewFields, { invalidId: BAD_REQUEST }),
  'POST /codes': codeWrite('create', 'onboarding.issueCode'),
  'POST /codes/:id/reset': codeWrite('update', 'onboarding.resetCode', { invalidId: BAD_REQUEST }),
  'POST /codes/:id/revoke': codeWrite('update', 'onboarding.revokeCode', { invalidId: BAD_REQUEST }),
  'GET /add-schemes': schemeRead(false),
  'GET /add-schemes/:id': schemeRead(true),
  'POST /add-schemes': schemeChange(false),
  'PATCH /add-schemes/:id': schemeChange(true),
  'DELETE /add-schemes/:id': schemeChange(true, true),
});

/** 公共说明页：只凭令牌换固定文案，不接收申请；验证、挑战与会话由 16a-6b1 / 6b2 接入。 */
export const PUBLIC_CODE_POLICIES = defineTable('onboarding-public', {
  'GET /code-explanation': publicRoute(
    '凭请求头里的码令牌换取用途说明：令牌无效 / 过期 / 撤销 / 用途不符 / 跨租户一律同一个「不可用」，响应不含租户、组织或个人数据',
    'R2-T01 §11.1 / DEC-964',
    ['onboarding.codeToken'],
  ),
});
