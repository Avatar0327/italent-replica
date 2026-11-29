/** BE-16 16a-6a：扫码管理（二维码 A27/A29 + 添加方案 A44）与公共说明页。路由与授权实现见 codes-*.ts。 */
import type { Evidence, Need, Obligation, RequiredTable } from './types.js';

const BASE = '/api/tenant/onboarding';
const DIR = 'apps/api/src/modules/onboarding';
const ROUTES = `${DIR}/codes-routes.ts`;
const ACCESS = `${DIR}/codes-access.ts`;
const SCHEME = `${DIR}/add-scheme.ts`;
const QR = 'TenantBase.OnboardingQrCode';
const SETTINGS = 'TenantBase.EmploymentSettings';
const NONE: Need = { scope: 'none' };
const CODES = `${DIR}/codes.ts`;
const codeGuard: Need = { scope: 'guard', guard: 'onboarding.codeScope' };
const codeList: Need = { scope: 'list', predicate: 'onboarding.codeScope' };
const buttonFacts = ['button:object.button', 'button:buttonResource'];

const ev = (role: Evidence['role'], file: string, name: string, anchor: string): Evidence => ({
  role,
  unit: `${file}#${name}`,
  anchor,
});
const call = (route: string, anchor: string) => ev('call', ROUTES, `route:${route}`, anchor);
const access = (name: string, anchor: string) => ev('impl', ACCESS, name, anchor);

// 添加码复用任职设置范围：范围每次请求在事务内解析，方案码随方案范围、采集码要求范围非空（R2-T01 §9.1～9.3）。
const codeScopeBase = ev('scope', ROUTES, 'accessOf', 'resolveModuleScopeInTransaction(deps, ctx, tx, SETTINGS)');
const codeScopeEvidence = (kind: 'list' | 'preview' | 'issue' | 'write'): Evidence[] => {
  if (kind === 'list') return [codeScopeBase, ev('scope', CODES, 'listCodes', 'query.access.code')];
  if (kind === 'preview') return [codeScopeBase, ev('scope', CODES, 'codeTarget', 'access.code')];
  if (kind === 'issue') return [codeScopeBase, ev('scope', CODES, 'schemeFor', 'access.scheme')];
  return [codeScopeBase, ev('scope', CODES, 'codeTarget', 'access.code')];
};

function button(entry: Evidence, fn: string, code: string, level: 'list' | 'detail', constName: string): Obligation {
  return {
    perm: `btn:${QR}#${code}@${level}`,
    facts: buttonFacts,
    at: [entry, access(fn, 'await button(authorize, ctx, '), ev('const', ACCESS, constName, `'${code}'`)],
  };
}

function qrObject(
  entry: Evidence,
  fn: string,
  operation: 'view' | 'create' | 'update',
  anchor: string,
  kind: 'list' | 'preview',
): Obligation[] {
  const scope = codeScopeEvidence(kind);
  return [
    {
      perm: `obj:${QR}:${operation}`,
      facts: ['object:object.* 动作', `objectOp:${QR}:view`],
      need: kind === 'list' ? codeList : codeGuard,
      at: [
        entry,
        access(fn, anchor),
        ev('const', ACCESS, 'QR_OBJECT', 'MODULE_OBJECTS.onboardingQrCode.code'),
        ...scope,
      ],
    },
    ...(kind === 'list' ? [] : [{ perm: 'guard:onboarding.codeScope', at: [entry, ...scope] }]),
  ];
}

function codeWrite(route: string, anchor: string, kind: 'issue' | 'reset' | 'revoke'): Obligation[] {
  const entry = call(route, anchor);
  const guard = ev(
    'call',
    ROUTES,
    'codeCommand',
    'await requireCodeWrite(authorizeInTransaction(deps.authorize, tx), ctx, kind);',
  );
  const operation = kind === 'issue' ? 'create' : 'update';
  const objectAt = ev('impl', ACCESS, 'requireCodeWrite', 'await requireObjectWrite(authorize, ctx, {');
  return [
    {
      perm: `btn:${QR}#BE16.QrManage@list`,
      facts: buttonFacts,
      at: [
        entry,
        guard,
        ev('impl', ACCESS, 'requireCodeWrite', 'await button(authorize, ctx, QR_MANAGE)'),
        ev('const', ACCESS, 'QR_MANAGE', "'BE16.QrManage'"),
      ],
    },
    {
      perm: `obj:${QR}:${operation}`,
      facts: ['object:requireObjectWrite（对象写操作权）'],
      need: codeGuard,
      at: [
        entry,
        guard,
        objectAt,
        ev('const', ACCESS, 'QR_OBJECT', 'MODULE_OBJECTS.onboardingQrCode.code'),
        ...codeScopeEvidence(kind === 'issue' ? 'issue' : 'write'),
      ],
    },
    {
      perm: 'guard:onboarding.codeScope',
      at: [entry, guard, ...codeScopeEvidence(kind === 'issue' ? 'issue' : 'write')],
    },
  ];
}

const FORBID = 'DEC-983 添加方案新建、编辑、归档同口径';
const schemeScope: Need = { scope: 'guard', guard: 'onboarding.addSchemeScope' };
const listScopeNeed: Need = { scope: 'list', predicate: 'onboarding.addSchemeScope' };
const readScope = (list: boolean): Evidence[] => [
  ev('scope', SCHEME, 'readAddSchemes', 'addSchemeScope(ctx, scope)'),
  ev('scope', ROUTES, 'readScheme', 'resolveModuleScopeInTransaction(deps, ctx, tx, SETTINGS)'),
  ...(list ? [] : []),
];

function schemeRead(route: string, list: boolean): Obligation[] {
  const entry = call(route, 'readScheme(c, deps');
  const view = (name: string, anchor: string) => ev('impl', ACCESS, 'requireSchemeView', anchor || name);
  return [
    {
      perm: 'admin:other_settings',
      facts: ['admin:admin.*'],
      need: NONE,
      at: [
        entry,
        ev('call', ROUTES, 'readScheme', 'await requireSchemeView(authorizeInTransaction(deps.authorize, tx), ctx)'),
        view('requireSchemeView', "await requirePermission(authorize, { ...ctx, action: 'admin.other_settings' })"),
      ],
    },
    {
      perm: `obj:${SETTINGS}:view`,
      facts: ['object:object.* 动作', `objectOp:${SETTINGS}:view`],
      need: list ? listScopeNeed : schemeScope,
      at: [
        entry,
        ev('call', ROUTES, 'readScheme', 'await requireSchemeView(authorizeInTransaction(deps.authorize, tx), ctx)'),
        view('requireSchemeView', "action: 'object.view',"),
        ev('const', ACCESS, 'SETTINGS', 'MODULE_OBJECTS.employmentSettings.code'),
        ...readScope(list),
      ],
    },
    ...(list ? [] : [{ perm: 'guard:onboarding.addSchemeScope', at: [entry, ...readScope(list)] }]),
  ];
}

function schemeWrite(route: string, anchor: string, byId: boolean): Obligation[] {
  const entry = call(route, anchor);
  const guard = ev(
    'call',
    ROUTES,
    'writeScheme',
    'await requireSchemeWrite(authorizeInTransaction(deps.authorize, tx), ctx)',
  );
  const target = byId
    ? [ev('scope', ROUTES, 'writeScheme', 'if (id) target = await addSchemeWriteTarget(tx, ctx, scope, id)')]
    : [ev('scope', SCHEME, 'writeAddScheme', 'await requireCollectionOrgScope(tx, ctx, scope, [input.orgId])')];
  const scopeNeed = schemeScope;
  const result: Obligation[] = [
    {
      perm: 'admin:other_settings',
      facts: ['admin:tenant.employment.configuration'],
      need: NONE,
      note: FORBID,
      at: [
        entry,
        guard,
        ev(
          'impl',
          ACCESS,
          'requireSchemeWrite',
          'await requirePermission(authorize, { ...ctx, action: SCHEME_WRITE_ALIAS, resource: SETTINGS })',
        ),
        ev('const', ACCESS, 'SCHEME_WRITE_ALIAS', "'tenant.employment.configuration.write'"),
      ],
    },
    {
      perm: `obj:${SETTINGS}:update`,
      facts: ['object:requireObjectWrite（对象写操作权）'],
      need: scopeNeed,
      at: [
        entry,
        guard,
        ev('impl', ACCESS, 'requireSchemeWrite', 'await requireObjectWrite(authorize, ctx, {'),
        ev('const', ACCESS, 'SETTINGS', 'MODULE_OBJECTS.employmentSettings.code'),
        ...target,
      ],
    },
    { perm: 'guard:onboarding.addSchemeScope', at: [entry, ...target] },
  ];
  return result;
}

const PUBLIC_ENTRY = 'GET /code-explanation';

export const ONBOARDING_CODES: RequiredTable = {
  [`GET ${BASE}/codes`]: [
    ...qrObject(
      call('GET /codes', 'listRoute(c, deps)'),
      'requireCodeList',
      'view',
      "action: 'object.view', resource: QR_OBJECT",
      'list',
    ),
    button(call('GET /codes', 'listRoute(c, deps)'), 'requireCodeList', 'BE16.QrManage', 'list', 'QR_MANAGE'),
  ],
  [`GET ${BASE}/codes/:id/preview`]: [
    ...qrObject(
      call('GET /codes/:id/preview', 'previewRoute(c, deps)'),
      'requireCodePreview',
      'view',
      "action: 'object.view', resource: QR_OBJECT",
      'preview',
    ),
    button(
      call('GET /codes/:id/preview', 'previewRoute(c, deps)'),
      'requireCodePreview',
      'BE16.QrShare',
      'detail',
      'QR_SHARE',
    ),
  ],
  [`POST ${BASE}/codes`]: codeWrite('POST /codes', "codeCommand(c, deps, 'issue',", 'issue'),
  [`POST ${BASE}/codes/:id/reset`]: codeWrite('POST /codes/:id/reset', "codeCommand(c, deps, 'reset',", 'reset'),
  [`POST ${BASE}/codes/:id/revoke`]: codeWrite('POST /codes/:id/revoke', "codeCommand(c, deps, 'revoke',", 'revoke'),
  [`GET ${BASE}/add-schemes`]: schemeRead('GET /add-schemes', true),
  [`GET ${BASE}/add-schemes/:id`]: schemeRead('GET /add-schemes/:id', false),
  [`POST ${BASE}/add-schemes`]: schemeWrite(
    'POST /add-schemes',
    'writeScheme(c, deps, await parseBody(c, addSchemeBody))',
    false,
  ),
  [`PATCH ${BASE}/add-schemes/:id`]: schemeWrite('PATCH /add-schemes/:id', 'writeScheme(', true),
  [`DELETE ${BASE}/add-schemes/:id`]: schemeWrite(
    'DELETE /add-schemes/:id',
    'writeScheme(c, deps, null, uuidParam(c))',
    true,
  ),
  'GET /api/onboarding/public/code-explanation': [
    {
      perm: 'guard:onboarding.codeToken',
      note: '公共说明页不经成员中间件：令牌校验位 + 摘要 + 用途 + 有效期 + 撤销一并判定，任何失败同一个「不可用」（R2-T01 §11.1）',
      at: [
        ev('call', ROUTES, `route:${PUBLIC_ENTRY}`, "await explainCode(deps.db, c.req.query('purpose'),"),
        ev('impl', `${DIR}/codes.ts`, 'explainCode', 'parseToken(token)'),
        ev('impl', `${DIR}/codes-token.ts`, 'parseToken', 'timingSafeEqual(given, expected)'),
      ],
    },
  ],
};
