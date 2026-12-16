/**
 * 必需项表：Offer 管理（modules/offer，R2 BE-14a C1，DEC-581）。子应用挂在 /api/tenant/offers。
 * 读：offerReadContext / objectContext → module-route-access.objectContext（object.view）；写：runOfferWrite →
 * objectContext（object.<op>），新建 / 编辑另经 offerFieldsCheck → writeFields，删除 / 复制经 offerOperationCheck。
 * 发起审批（BE-14a3）：runOfferWrite（object.update）+ offerOperationCheck('update')，范围逐份 Offer 复核。
 * 字典写入：runDictionaryWrite → tenant.employment.configuration.write（admin other_settings）+ 任职设置对象字段编辑权。
 * C2（BE-14a2，transitions.ts）：转移两个入口各经 offerTransferCheck → button()（行级 / 列表级各一项）；失效经
 * offerOperationCheck(update)；转移表单与 OF-R3 发送判定只读，经 offerReadContext。
 * BE-14b1（send.ts）：发送 / 重发经 runOfferWrite + offerOperationCheck(update)。
 * F-234BE（mail.ts）：查看 Offer 邮件只读，经 offerReadContext（object.view）+ loadOffer 的当前数据范围。
 */
import { bound, NONE, withNeeds } from './scopes.js';
import type { Evidence, Obligation, RequiredTable } from './types.js';

const BASE = '/api/tenant/offers';
const O = 'apps/api/src/modules/offer';
const ROUTES = `${O}/routes.ts`;
const TRANSITIONS = `${O}/transitions.ts`;
const SEND = `${O}/send.ts`;
const MAIL = `${O}/mail.ts`;
const CANDIDATES = `${O}/campus-candidates.ts`;
const CANDIDATES_ANCHOR = "const base = await objectContext(c, deps, OFFER_OBJECT, 'create')";
const CANDIDATES_BUTTON = "await button(deps, base, OFFER_OBJECT, 'create', 'list')";
const CTX = `${O}/context.ts`;
const MRA = 'apps/api/src/modules/permission/module-route-access.ts';
const OFFER = 'TenantBase.Offer';
const SETTINGS = 'TenantBase.EmploymentSettings';

const at = (method: string, path: string, anchor: string, file = ROUTES): Evidence => ({
  role: 'call',
  unit: `${file}#route:${method} ${path}`,
  anchor,
});
const OBJECT_CONTEXT: Evidence = {
  role: 'impl',
  unit: `${MRA}#objectContext`,
  anchor:
    'await requirePermission(deps.authorize, { ...ctx, action: `object.${operation}`, ' +
    'resource: objectCode, fields: [] })',
};
const OFFER_CONST: Evidence = {
  role: 'const',
  unit: 'packages/domain/src/offer/rules.ts#OFFER_OBJECT',
  anchor: "'TenantBase.Offer'",
};
const MRA_BUTTON: Evidence = {
  role: 'impl',
  unit: `${MRA}#button`,
  anchor: "action: 'object.button', resource: buttonResource(objectCode, code, level)",
};
const CANDIDATES_WRITE = at(
  'GET',
  '/campus-candidates',
  "await writeFields(deps, base, OFFER_OBJECT, 'create', ENTRY_PAYLOAD)",
  CANDIDATES,
);
const READ_CONTEXT: Evidence = {
  role: 'impl',
  unit: `${CTX}#offerReadContext`,
  anchor: "const base = await objectContext(c, deps, objectCode, 'view')",
};
const WRITE_CONTEXT: Evidence = {
  role: 'impl',
  unit: `${CTX}#runOfferWrite`,
  anchor: 'const base = await objectContext(c, deps, OFFER_OBJECT, operation, expectedRevision)',
};

const view = (anchor: string, path: string, viaReadContext: boolean, file = ROUTES): Obligation => ({
  perm: `obj:${OFFER}:view`,
  facts: viaReadContext ? ['object:objectContext'] : ['object:objectContext', `objectOp:${OFFER}:view`],
  at: [at('GET', path, anchor, file), ...(viaReadContext ? [READ_CONTEXT] : []), OBJECT_CONTEXT, OFFER_CONST],
});
const readView = (path: string, file = ROUTES) => [
  view('const ctx = await offerReadContext(c, deps)', path, true, file),
];

const offerWrite = (
  method: string,
  path: string,
  operation: 'create' | 'update' | 'delete',
  writes?: Evidence,
  file = ROUTES,
): Obligation[] => [
  {
    perm: `obj:${OFFER}:${operation}`,
    facts: writes ? ['object:objectContext', `objectOp:${OFFER}:${operation}`] : ['object:objectContext'],
    at: [
      at(method, path, 'return runOfferWrite(', file),
      WRITE_CONTEXT,
      OBJECT_CONTEXT,
      OFFER_CONST,
      ...(writes ? [writes] : []),
    ],
  },
];
/** 新建 / 复制按展开继承之后实际写入的字段校验编辑权（审查 #394 P2-01，checks.ts）。 */
const writesCheck = (name: string, anchor: string): Evidence => ({
  role: 'impl',
  unit: `${O}/checks.ts#${name}`,
  anchor,
});

const dictionaryWrite = (method: string, path: string, operation: 'create' | 'update'): Obligation[] =>
  withNeeds(
    [
      {
        perm: 'admin:other_settings',
        facts: ['admin:tenant.employment.configuration'],
        at: [
          at(method, path, 'return runDictionaryWrite('),
          {
            role: 'impl',
            unit: `${CTX}#runDictionaryWrite`,
            anchor:
              'await requirePermission(authorize, { ...ctx, action: CONFIGURATION_WRITE, ' +
              'resource: OFFER_DICTIONARY_OBJECT })',
          },
          { role: 'const', unit: `${CTX}#CONFIGURATION_WRITE`, anchor: "'tenant.employment.configuration.write'" },
        ],
      },
      {
        perm: `obj:${SETTINGS}:${operation}`,
        facts: ['object:requireObjectWrite（对象写操作权）'],
        at: [
          at(method, path, 'return runDictionaryWrite('),
          {
            role: 'impl',
            unit: `${CTX}#runDictionaryWrite`,
            anchor:
              'await requireObjectWrite(authorize, ctx, { objectCode: OFFER_DICTIONARY_OBJECT, operation, ' +
              'payload: fields })',
          },
          { role: 'const', unit: `${CTX}#OFFER_DICTIONARY_OBJECT`, anchor: "'TenantBase.EmploymentSettings'" },
        ],
      },
    ],
    { 'admin:other_settings': bound(NONE), [`obj:${SETTINGS}:${operation}`]: bound(NONE) },
  );

/** 转移状态：对象编辑（runOfferWrite → objectContext）+ 入口对应的一项按钮（offerTransferCheck → button()）。 */
const transferWrite = (path: string, ref: { readonly code: string; readonly level: string }, key: string) => {
  const entry: Evidence[] = [
    at('POST', path, `transferCommand(c, deps, OFFER_BUTTONS.${key})`, TRANSITIONS),
    { role: 'impl', unit: `${TRANSITIONS}#transferCommand`, anchor: 'return runOfferWrite(' },
  ];
  return [
    {
      perm: `obj:${OFFER}:update`,
      facts: ['object:objectContext'],
      at: [...entry, WRITE_CONTEXT, OBJECT_CONTEXT, OFFER_CONST],
    },
    {
      perm: `btn:${OFFER}#${ref.code}@${ref.level}`,
      facts: ['button:button()'],
      at: [
        ...entry,
        {
          role: 'impl',
          unit: `${CTX}#offerTransferCheck`,
          anchor: 'return button(deps, ctx, OFFER_OBJECT, ref.code, ref.level)',
        },
        {
          role: 'impl',
          unit: `${MRA}#button`,
          anchor: "action: 'object.button', resource: buttonResource(objectCode, code, level)",
        },
      ],
    },
  ] satisfies Obligation[];
};

/** 列表 / 详情的行操作披露（offerActionAccess）：五项判定只决定 rowActions / toolbarActions，不参与准入。
 * DEC-980：任一行操作实际披露时，来源 id 为该行全部动作的协议定位键。页面无 ID 列；空动作行和其他字段仍按字段权裁剪。
 */
const ACCESS = `${TRANSITIONS}#offerActionAccess`;
const BUTTONS_CONST: Evidence = {
  role: 'const',
  unit: 'packages/domain/src/offer/rules.ts#OFFER_BUTTONS',
  anchor: 'OfferLineOpStatusTransfer',
};
const actionDisclosure = (path: string, anchor: string): Obligation[] => {
  const route = at('GET', path, anchor);
  const button = (key: string, code: string, level: string, local: string): Obligation => ({
    perm: `btn:${OFFER}#${code}@${level}`,
    purpose: `disclosure:${key}`,
    need: NONE,
    facts: ['button:buttonResource', 'button:object.button'],
    note: `只决定 ${key === 'toolbarTransfer' ? 'toolbarActions' : '行操作 transfer'}，不拒绝请求`,
    at: [
      route,
      {
        role: 'impl',
        unit: ACCESS,
        anchor: `can('object.button', buttonResource(OFFER_OBJECT, ${local}.code, ${local}.level))`,
      },
      BUTTONS_CONST,
    ],
  });
  const operation = (key: string, op: string): Obligation => ({
    perm: `obj:${OFFER}:${op}`,
    purpose: `disclosure:${key}`,
    need: NONE,
    facts: ['object:object.* 动作'],
    note: '仅决定动作是否出现。DEC-980：有行操作时保留协议 id，页面无 ID 列，其余字段照旧裁剪',
    at: [route, { role: 'impl', unit: ACCESS, anchor: `can('object.${op}', OFFER_OBJECT)` }, OFFER_CONST],
  });
  return [
    button('rowTransfer', 'OfferLineOpStatusTransfer', 'list_row', 'row'),
    button('toolbarTransfer', 'Offer.StatusTransfer', 'list', 'list'),
    operation('rowUpdate', 'update'),
    operation('rowDelete', 'delete'),
    operation('rowCopy', 'create'),
  ];
};

/**
 * 同步待入职会走 createEmploymentBusiness 落地任职记录，落地前对联动记录按 DEC-178 复核（requireLinkedEmploymentRecord）。
 * Offer 同步以显式“系统全量”人员范围调用（sync.ts inboundEmploymentContext，F-201②），所以该复核对同步恒放行——
 * 谁能触发同步由 Offer 对象编辑开关与 Offer 自己的数据范围判定（上面的 obj:update 义务），不是人员范围；这里登记的是
 * 链路上存在这道复核、而不是它拦得住谁。守卫来自任职落地内核本身，不是误复用调动联动的检查。
 */
const syncLinkage = (path: string, anchor: string, file = TRANSITIONS, method = 'POST'): Obligation => ({
  perm: 'guard:employment.linkage',
  facts: ['guard:employment.linkage'],
  note: 'DEC-178：任职落地内核联动复核；Offer 同步以显式系统全量范围调用，对同步恒放行（F-201②）',
  at: [
    at(method, path, anchor, file),
    {
      role: 'impl',
      unit: 'apps/api/src/modules/employment/context.ts#requireLinkedEmploymentRecord',
      anchor: "throw new AppError('LINKED_RECORD_OUT_OF_SCOPE'",
    },
  ],
});
/** 新建响应的重聘提示（identity.ts）：按任职记录查看权裁剪后才附上，只决定响应是否带 rehireHint，不拒绝请求。 */
const rehireDisclosure = (): Obligation[] => [
  {
    perm: 'obj:TenantBase.EmploymentRecord:view',
    purpose: 'disclosure:rehireHint',
    need: NONE,
    facts: ['object:object.* 动作', 'objectOp:TenantBase.EmploymentRecord:view'],
    note: '只决定响应是否带 rehireHint，不拒绝请求（无权 / 范围外 / 字段不可见都当作没有命中）',
    at: [
      at('POST', '/', 'respond: (ctx, body) => withRehireHint(deps, ctx, body)'),
      {
        role: 'impl',
        unit: `${O}/identity.ts#visibleRehireHint`,
        anchor: "action: 'object.view', resource: EMPLOYMENT_OBJECT",
      },
      {
        role: 'const',
        unit: 'apps/api/src/modules/employment/context.ts#EMPLOYMENT_OBJECT',
        anchor: "'TenantBase.EmploymentRecord'",
      },
    ],
  },
];

const ESIGN_ROUTES = `${O}/esign-routes.ts`;
const ESIGN_RESULT = 'apps/api/src/modules/esign/source-command-result.ts';
const VARIABLES = 'apps/api/src/modules/esign/source-result-access.ts';
const RECORD = 'TenantBase.ESignRecord';
const OFFER_POINT = { scope: 'point', locator: 'offer.byId' } as const;
function esignUpdate(method: 'GET' | 'POST', path: string): Obligation {
  return {
    perm: `obj:${OFFER}:update`,
    need: OFFER_POINT,
    facts: [
      'object:objectContext',
      `objectOp:${OFFER}:update`,
      ...(method === 'POST' ? ['object:object.* 动作', 'object:requireObjectWrite（对象写操作权）'] : []),
    ],
    at: [
      at(method, path, "await objectContext(c, deps, OFFER_OBJECT, 'update'", ESIGN_ROUTES),
      at(method, path, 'await requireOfferSignSource(tx, deps, ctx, id)', ESIGN_ROUTES),
      OBJECT_CONTEXT,
      OFFER_CONST,
      {
        role: 'impl',
        unit: `${ESIGN_RESULT}#requireOfferSignSource`,
        anchor: "requireObjectWrite(authorize, ctx, { objectCode: OFFER_OBJECT, operation: 'update', payload: {} })",
      },
      {
        role: 'scope',
        unit: `${ESIGN_RESULT}#requireOfferSignSource`,
        anchor: 'scopeAllows(scope, { orgId: source.departmentId, creatorId: source.createdBy })',
      },
    ],
  };
}

export const OFFERS: RequiredTable = {
  [`GET ${BASE}/:id/esign-context`]: [esignUpdate('GET', '/:id/esign-context')],
  [`POST ${BASE}/:id/esign-tasks`]: [
    esignUpdate('POST', '/:id/esign-tasks'),
    {
      perm: 'guard:esign.offer.variableRead',
      at: [
        at('POST', '/:id/esign-tasks', 'await runSourceSignCommand(deps.db, deps, ctx, {', ESIGN_ROUTES),
        {
          role: 'impl',
          unit: 'apps/api/src/modules/esign/source-initiation.ts#runSourceSignCommand',
          anchor: 'await authorizeSignVariables(tx, deps, ctx, owner.employeeId, fields)',
        },
        {
          role: 'impl',
          unit: `${VARIABLES}#authorizeSignVariables`,
          anchor: 'if (viewable && fields.some((field) => !viewable.has(field))) throw forbidden()',
        },
      ],
    },
    {
      perm: 'obj:TenantBase.Employee:view',
      purpose: 'when:esign.offer.variableRead',
      at: [
        { role: 'impl', unit: `${VARIABLES}#authorizeSignVariables`, anchor: 'if (!fields.length) return' },
        {
          role: 'call',
          unit: `${VARIABLES}#authorizeSignVariables`,
          anchor: "action: 'object.view', resource: EMPLOYEE_OBJECT",
        },
        {
          role: 'scope',
          unit: `${VARIABLES}#authorizeSignVariables`,
          anchor: 'await requireEmployeeInScope(tx, { ...ctx, scope }, employeeId)',
        },
      ],
    },
  ],
  [`GET ${BASE}/:id/esign-records`]: [
    {
      ...view("await objectContext(c, deps, OFFER_OBJECT, 'view')", '/:id/esign-records', false, ESIGN_ROUTES),
      need: OFFER_POINT,
      at: [
        ...view("await objectContext(c, deps, OFFER_OBJECT, 'view')", '/:id/esign-records', false, ESIGN_ROUTES).at,
        {
          role: 'scope',
          unit: `${ESIGN_ROUTES}#listOfferSignRecords`,
          anchor: 'await loadOffer(tx, await currentOfferContext(tx, deps, ctx, `${OFFER_OBJECT}.detail`), sourceId)',
        },
        {
          role: 'scope',
          unit: `${CTX}#requireOfferInScope`,
          anchor: 'scopeAllows(ctx.scope, { orgId: offer.departmentId, creatorId: offer.createdBy })',
        },
      ],
    },
    {
      perm: `obj:${RECORD}:view`,
      need: { scope: 'list', predicate: 'esign.recordOwner' },
      facts: ['object:objectContext', `objectOp:${RECORD}:view`],
      at: [
        at(
          'GET',
          '/:id/esign-records',
          "await objectContext(c, deps, MODULE_OBJECTS.eSignRecord.code, 'view')",
          ESIGN_ROUTES,
        ),
        OBJECT_CONTEXT,
        {
          role: 'const',
          unit: 'apps/api/src/modules/esign/record-access.ts#RECORD_OBJECT',
          anchor: 'MODULE_OBJECTS.eSignRecord.code',
        },
        {
          role: 'scope',
          unit: `${ESIGN_ROUTES}#listOfferSignRecords`,
          anchor: 'eq(esignTasks.offerId, sourceId), recordScope(scope)',
        },
        {
          role: 'scope',
          unit: 'apps/api/src/modules/esign/record-access.ts#recordScope',
          anchor: 'scopeSql(scope, { person: sql`${esignTasks.employeeId}` })',
        },
      ],
    },
  ],
  [`GET ${BASE}/views`]: [view("await objectContext(c, deps, OFFER_OBJECT, 'view')", '/views', false)],
  [`GET ${BASE}/dictionaries/:kind`]: [
    view("const ctx = await objectContext(c, deps, OFFER_OBJECT, 'view')", '/dictionaries/:kind', false),
  ],
  [`POST ${BASE}/dictionaries/:kind`]: dictionaryWrite('POST', '/dictionaries/:kind', 'create'),
  [`PUT ${BASE}/dictionaries/:kind/:id`]: dictionaryWrite('PUT', '/dictionaries/:kind/:id', 'update'),
  [`GET ${BASE}`]: [
    ...readView('/'),
    ...actionDisclosure('/', 'const { allowed, toolbarActions } = await offerActionAccess(deps, ctx)'),
    {
      perm: 'guard:offer.filterFieldVisible',
      note: '带筛选而无该字段查看权 → 403 FILTER_FIELD_HIDDEN（字段级，只在带筛选时判定）',
      at: [
        at('GET', '/', "const { view, filters } = await listFilters(c, deps, ctx, c.req.query('view'))"),
        {
          role: 'impl',
          unit: `${ROUTES}#listFilters`,
          anchor:
            "throw new AppError('FORBIDDEN', '无权按该字段筛选', { reason: 'FILTER_FIELD_HIDDEN', fields: hidden })",
        },
      ],
    },
  ],
  [`GET ${BASE}/:id`]: [
    ...readView('/:id'),
    ...actionDisclosure('/:id', 'const { allowed } = await offerActionAccess(deps, ctx)'),
  ],
  // F-650a1 r2b P2-2：编辑用现值读取，按 object.update + 当前数据范围放行，不走冻结快照
  [`GET ${BASE}/:id/editing`]: [
    {
      perm: `obj:${OFFER}:update`,
      facts: ['object:objectContext', `objectOp:${OFFER}:update`],
      at: [
        at('GET', '/:id/editing', "const base = await objectContext(c, deps, OFFER_OBJECT, 'update')"),
        OBJECT_CONTEXT,
        OFFER_CONST,
      ],
    },
    ...actionDisclosure('/:id/editing', 'const { allowed } = await offerActionAccess(deps, ctx)'),
  ],
  // F-728：校招生提前实习的校招 Offer 候选，入口 = 对象新增开关 + 列表级 create 按钮 + 实习入口三字段编辑权（审查 r1 P2-1），
  // 范围同 POST（不带页面编码）
  [`GET ${BASE}/campus-candidates`]: [
    {
      perm: `obj:${OFFER}:create`,
      facts: ['object:objectContext', `objectOp:${OFFER}:create`],
      at: [
        at('GET', '/campus-candidates', CANDIDATES_ANCHOR, CANDIDATES),
        OBJECT_CONTEXT,
        OFFER_CONST,
        CANDIDATES_WRITE,
      ],
    },
    {
      perm: `btn:${OFFER}#create@list`,
      facts: ['button:button()'],
      at: [at('GET', '/campus-candidates', CANDIDATES_BUTTON, CANDIDATES), MRA_BUTTON],
    },
  ],
  [`POST ${BASE}`]: [
    ...offerWrite(
      'POST',
      '/',
      'create',
      writesCheck(
        'offerCreateCheck',
        "writeFields({ authorize }, ctx, OFFER_OBJECT, 'create', tx ? await writes(tx, ctx) : input)",
      ),
    ),
    ...rehireDisclosure(),
  ],
  // BE-14b3：编辑并同步 / OF-R4 关分支删除待入职 → 经任职落地内核的联动复核（同 send / sync，系统全量范围对其恒放行）
  [`PUT ${BASE}/:id`]: [
    ...offerWrite('PUT', '/:id', 'update'),
    syncLinkage('/:id', 'body: await updateOffer(tx, ctx, id, input, {', ROUTES, 'PUT'),
  ],
  [`DELETE ${BASE}/:id`]: offerWrite('DELETE', '/:id', 'delete'),
  // BE-14a3：单个 / 批量发起审批，与编辑同一判定（object.update + 范围），审批流转在同一事务内交审批中心
  [`POST ${BASE}/:id/approval`]: offerWrite('POST', '/:id/approval', 'update'),
  [`POST ${BASE}/batch-approvals`]: offerWrite('POST', '/batch-approvals', 'update'),
  [`POST ${BASE}/:id/copy`]: offerWrite(
    'POST',
    '/:id/copy',
    'create',
    writesCheck('offerCopyCheck', "writeFields({ authorize }, ctx, OFFER_OBJECT, 'create', tx ? offerCopyWrites"),
  ),
  [`GET ${BASE}/:id/transfer-form`]: readView('/:id/transfer-form', TRANSITIONS),
  [`GET ${BASE}/:id/send-check`]: readView('/:id/send-check', TRANSITIONS),
  [`GET ${BASE}/:id/mail`]: readView('/:id/mail', MAIL),
  [`POST ${BASE}/:id/transfer`]: transferWrite(
    '/:id/transfer',
    { code: 'OfferLineOpStatusTransfer', level: 'list_row' },
    'lineStatusTransfer',
  ),
  [`POST ${BASE}/:id/toolbar-transfer`]: transferWrite(
    '/:id/toolbar-transfer',
    { code: 'Offer.StatusTransfer', level: 'list' },
    'statusTransfer',
  ),
  // BE-14b3：失效时同事务删除待入职，经任职内核的联动复核
  [`POST ${BASE}/:id/invalidate`]: [
    ...offerWrite('POST', '/:id/invalidate', 'update', undefined, TRANSITIONS),
    syncLinkage('/:id/invalidate', 'body: await invalidateOffer(tx, ctx, id, input)'),
  ],
  // BE-14b2：立即同步 / 关联在职实习生，都按对象编辑开关（runOfferWrite → objectContext），Offer 自己的数据范围裁剪
  [`POST ${BASE}/:id/sync`]: [
    ...offerWrite('POST', '/:id/sync', 'update', undefined, TRANSITIONS),
    syncLinkage('/:id/sync', 'body: await syncOfferNow(tx, ctx, id)'),
  ],
  [`POST ${BASE}/:id/link-employee`]: offerWrite('POST', '/:id/link-employee', 'update', undefined, TRANSITIONS),
  [`POST ${BASE}/:id/send`]: [
    ...offerWrite('POST', '/:id/send', 'update', undefined, SEND),
    // 时机 = 发送时：发送路由的事务回调里同步待入职（BE-14b2），同样经任职落地内核的联动复核
    syncLinkage('/:id/send', 'const synced = await syncOfferWhenDue(tx, ctx, id)', SEND),
  ],
};
