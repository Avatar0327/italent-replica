/**
 * 必需项表：人员信息（modules/personnel/routes.ts、subset-routes.ts、request-routes.ts、order-code-routes.ts）。
 * 对象操作与按钮经 access → authorize（requirePermission / requireObjectWrite；按钮 create / submit 为 list，其余 detail）；
 * 子集对象按 :kind 取 SUBSETS[kind].objectCode；目标人员范围经 preflight → requirePerson（404）；列表筛选 / 排序字段
 * 须可查看（listOptions → 403）；子集记录须属于该员工（loadSubset → 404）；本人申请经 requireSelf（绑定本人）。
 * R3-T02 P0 契约：子集写入经 saveSubset 调按子集登记的落地前复核，自助申请经 createChange 调自助申请准入
 * （subset-policy.ts；未登记的子集不调用）。
 */
import { bound, list, SCOPE_AT, withNeeds } from './scopes.js';
import { QL_POLICY, QL_REQUEST_EVIDENCE, QL_SAVE, QL_SAVE_EVIDENCE } from './qualification-subset-evidence.js';
import type { Evidence, Obligation, RequiredTable } from './types.js';

const ROUTES = 'apps/api/src/modules/personnel/routes.ts';
const SUBSET_ROUTES = 'apps/api/src/modules/personnel/subset-routes.ts';
const ATTACHMENT_ROUTES = 'apps/api/src/modules/personnel/subset-attachment-routes.ts';
const ACCESS = 'apps/api/src/modules/personnel/access.ts';
const PERSON = 'TenantBase.EmployeeInformation';
const PROFILE_WRITE = 'apps/api/src/modules/personnel/employee-write.ts';
const PROFILE_VIEW: Evidence = {
  role: 'impl',
  unit: `${ACCESS}#trimWithFields`,
  anchor: 'key === NATIVE_REGION_FIELD.code',
};
const SUBSET =
  '{TenantBase.Awards,TenantBase.Certificate,TenantBase.Education,TenantBase.EstimationResult,TenantBase.Family,' +
  'TenantBase.Languageability,TenantBase.ProfessionalTechnicalPostInfo,TenantBase.ProjectExperience,' +
  'TenantBase.Punish,TenantBase.Qualification,TenantBase.Skill,TenantBase.Training,' +
  'TenantBase.VocationalQualificationInfo,TenantBase.jobhistory}';
const ACCESS_IMPL: Evidence = {
  role: 'impl',
  unit: `${ACCESS}#access`,
  anchor: 'await authorize(deps.authorize, ctx, operation, payload, button)',
};
const AUTHORIZE: Evidence[] = [
  ACCESS_IMPL,
  {
    role: 'impl',
    unit: `${ACCESS}#authorize`,
    anchor: 'await requireObjectWrite(authorizer, ctx, { objectCode: ctx.objectCode, operation, payload })',
  },
  {
    role: 'impl',
    unit: `${ACCESS}#authorize`,
    anchor:
      'else await requirePermission(authorizer, { ...ctx, action: `object.${operation}`, resource: ctx.objectCode })',
  },
];
const BUTTON: Evidence[] = [
  ACCESS_IMPL,
  {
    role: 'impl',
    unit: `${ACCESS}#authorize`,
    anchor:
      "resource: buttonResource(ctx.objectCode, button, ['create', 'submit'].includes(button) ? 'list' : 'detail')",
  },
];
const PERSON_CONST: Evidence = {
  role: 'const',
  unit: 'packages/domain/src/personnel/catalog.ts#PERSONNEL_OBJECT',
  anchor: "'TenantBase.EmployeeInformation'",
};
const SUBSET_CONST: Evidence = {
  role: 'const',
  unit: 'packages/domain/src/personnel/fields.ts#SUBSETS',
  anchor: "objectCode: 'TenantBase.Education'",
};
const POLICY = 'apps/api/src/modules/personnel/subset-policy.ts';
const subsetPolicy = (at: Evidence): Obligation => ({
  perm: 'guard:personnel.subsetPolicy',
  facts: ['guard:personnel.subsetPolicy'],
  at: [
    at,
    {
      role: 'impl',
      unit: 'apps/api/src/modules/personnel/subsets.ts#saveSubset',
      anchor: 'await runSubsetSavePolicy(tx, ctx, kind, { before, row, deleted, source })',
    },
    {
      role: 'impl',
      unit: `${POLICY}#runSubsetSavePolicy`,
      anchor: 'await POLICIES.get(kind)?.beforeSave?.(tx, ctx, input)',
    },
    ...QL_SAVE_EVIDENCE,
  ],
});
/**
 * qualification 子集的新引用校验（assertRefs）向授权器问类别 / 级别的对象查看权：只在人工来源带来新引用时才问
 * （条件语义见 guard-inner.ts 的 qualification.newCategoryRef / newLevelRef）。HR 新增、更换引用的 PATCH 会产生；
 * 删除、只改日期的 PATCH 不产生。
 */
const QL_REF_OBJECTS = [
  ['Qualification.EmploymentCategory', 'qualification.newCategoryRef', "['category', refs.categoryIds]"],
  ['Qualification.EmploymentLevel', 'qualification.newLevelRef', "['level', refs.levelIds]"],
] as const;
const qualificationRefs = (at: Evidence): Obligation[] =>
  QL_REF_OBJECTS.map(([object, condition, pair]): Obligation => ({
    perm: `obj:${object}:view`,
    purpose: 'guard:personnel.subsetPolicy',
    inner: { role: 'when', condition },
    at: [
      at,
      QL_SAVE('if (human) await assertRefs(tx, ctx, newRefs(before, row));'),
      { role: 'impl', unit: `${QL_POLICY}#assertRefs`, anchor: pair },
      {
        role: 'impl',
        unit: `${QL_POLICY}#assertRefs`,
        anchor: "action: 'object.view', resource: code,",
      },
      {
        role: 'const',
        unit: 'apps/api/src/modules/qualification/access.ts#codeOf',
        anchor: 'QUALIFICATION_OBJECTS[object].code',
      },
    ],
  }));
const call = (file: string, method: string, path: string, anchor: string): Evidence => ({
  role: 'call',
  unit: `${file}#route:${method} /api/tenant/personnel${path}`,
  anchor,
});
const person = (method: string, path: string) => (anchor: string) => call(ROUTES, method, `/employees${path}`, anchor);
const subset = (method: string, path: string) => (anchor: string) =>
  call(SUBSET_ROUTES, method, `/employees/:employeeId/subsets/:kind${path}`, anchor);

function op(
  at: (anchor: string) => Evidence,
  perm: string,
  anchor: string,
  facts: readonly string[],
  constant: Evidence,
  ...projectionOrWrite: Evidence[]
): Obligation {
  return { perm, facts, at: [at(anchor), ...AUTHORIZE, constant, ...projectionOrWrite] };
}
function btn(at: (anchor: string) => Evidence, perm: string, anchor: string, constant: Evidence): Obligation {
  return { perm, facts: ['button:personnel access(button)'], at: [at(anchor), ...BUTTON, constant] };
}
const viewableFilters = (at: Evidence): Obligation => ({
  perm: 'guard:personnel.viewableFilters',
  facts: ['guard:personnel.viewableFilters'],
  at: [
    at,
    {
      role: 'impl',
      unit: 'apps/api/src/modules/personnel/lists.ts#listOptions',
      anchor: "throw new AppError('FORBIDDEN', '员工排序或筛选字段不可查看')",
    },
  ],
});
const byId = (at: (anchor: string) => Evidence, anchor: string): Obligation => ({
  perm: 'guard:personnel.subset.byId',
  at: [
    at(anchor),
    {
      role: 'impl',
      unit: 'apps/api/src/modules/personnel/subsets.ts#loadSubset',
      anchor: 'WHERE tenant_id=',
    },
  ],
});
const PERSON_FACTS = ['object:personnel access', `objectOp:${PERSON}:view`];
const SUBSET_OP = (op: string) => `objectOp:${SUBSET.slice(1, -1).split(',').join('|')}:${op}`;
const orderCode = (method: 'GET' | 'PUT' | 'POST'): Obligation => ({
  perm: 'admin:other_settings',
  facts: ['admin:tenant.settings.*'],
  at: [
    method === 'GET'
      ? call(
          'apps/api/src/modules/personnel/order-code-routes.ts',
          'GET',
          '/order-code/settings',
          "await requirePermission(deps.authorize, { ...ctx, action: 'tenant.settings.read', resource })",
        )
      : {
          role: 'call',
          unit: 'apps/api/src/modules/personnel/order-code-routes.ts#registerOrderCodeRoutes',
          anchor:
            "const permission = { ...ctx, action: 'tenant.settings.write', " +
            'resource }; await requirePermission(deps.authorize, permission)',
        },
    {
      role: 'const',
      unit: 'packages/domain/src/permission/module-actions.ts#actions',
      anchor: "'tenant.settings.read': tenantConfiguration, 'tenant.settings.write': tenantConfiguration",
    },
  ],
});
/**
 * F-479 §10（F-361②）人员子集附件的 HR 入口（subset-attachment-routes.ts）：写入口经 entry → access 复核子集对象 update，
 * 再在统一守卫 subsetAttachmentGuard 的事务内（含命令台账 guard.before）重算范围并复核人员点、人员主对象 update 与登记字段的编辑权；读入口复核
 * 子集对象查看权、人员点范围、记录归属与附件字段查看权。
 */
const CONTENT_PATH = '/api/tenant/personnel/employees/:employeeId/subsets/:kind/:id/attachments/:fileId/content';
const attachment = (method: string, path: string) => (anchor: string) =>
  call(ATTACHMENT_ROUTES, method, `/employees/:employeeId/subsets/:kind${path}`, anchor);
const EDIT_CHECK: Evidence[] = [
  {
    role: 'impl',
    unit: `${ATTACHMENT_ROUTES}#subsetAttachmentGuard`,
    anchor: "await authorize(authorizer, { ...fresh, objectCode: PERSONNEL_OBJECT }, 'update', {})",
  },
  {
    role: 'impl',
    unit: `${ATTACHMENT_ROUTES}#subsetAttachmentGuard`,
    anchor: "await authorize(authorizer, fresh, 'update', { [field]: null })",
  },
  {
    role: 'impl',
    unit: `${ATTACHMENT_ROUTES}#attachmentWrite`,
    anchor: 'const check = subsetAttachmentGuard(deps, ctx, target)',
  },
  ...AUTHORIZE,
];
const attachmentWrite = (method: string, path: string, handlerAnchor: string): Obligation[] => {
  const at = attachment(method, path);
  return [
    {
      ...op(
        at,
        `obj:${SUBSET}:update`,
        'const { kind, employeeId, ctx } = await entry(c, deps,',
        ['object:personnel access', SUBSET_OP('update')],
        SUBSET_CONST,
      ),
    },
    // fieldEdit 守卫 = 事务内重算范围 + 人员主对象 update + 登记字段编辑权（subsetAttachmentGuard；命令台账 guard.before 里重放时再复核）
    { perm: 'guard:personnel.subsetAttachment.fieldEdit', at: [at(handlerAnchor), ...EDIT_CHECK, PERSON_CONST] },
  ];
};

const VIEW_LIST = "const ctx = await access(c, deps, SUBSETS[kind].objectCode, 'view', {}, undefined, 0, 'list')";

export const PERSONNEL: RequiredTable = {
  'GET /api/tenant/personnel/order-code/settings': [orderCode('GET')],
  'PUT /api/tenant/personnel/order-code/settings': [orderCode('PUT')],
  'POST /api/tenant/personnel/order-code/recompute': [orderCode('POST')],
  'GET /api/tenant/personnel/custom-field-definitions': [
    op(
      (anchor) =>
        call('apps/api/src/modules/personnel/custom-field-routes.ts', 'GET', '/custom-field-definitions', anchor),
      `obj:${PERSON}:view`,
      "const ctx = await access(c, deps, PERSONNEL_OBJECT, 'view', {}, undefined, 0, 'list')",
      PERSON_FACTS,
      PERSON_CONST,
    ),
  ],
  'GET /api/tenant/personnel/employees': [
    op(
      person('GET', ''),
      `obj:${PERSON}:view`,
      "const ctx = await access(c, deps, PERSONNEL_OBJECT, 'view', {}, undefined, 0, 'list')",
      PERSON_FACTS,
      PERSON_CONST,
    ),
    viewableFilters(person('GET', '')('const options = await listOptions(c, deps, ctx)')),
  ],
  'GET /api/tenant/personnel/employees/:id': [
    op(
      person('GET', '/:id'),
      `obj:${PERSON}:view`,
      "const ctx = await access(c, deps, PERSONNEL_OBJECT, 'view')",
      PERSON_FACTS,
      PERSON_CONST,
      person('GET', '/:id')('const result = await trim(deps, ctx, PERSONNEL_OBJECT, employee)'),
      PROFILE_VIEW,
    ),
    {
      perm: 'obj:{mapper:personnel.nestedSubsets}:view',
      purpose: 'disclosure:nestedSubsets',
      need: list('personnel.personScope'),
      facts: ['object:object.* 动作'],
      note: 'includeSubsets=true 时逐子集 object.view，无权的子集跳过（不拒绝请求）',
      at: [
        person(
          'GET',
          '/:id',
        )("if (c.req.query('includeSubsets') === 'true') result.subsets = await nestedSubsets(deps, ctx, id)"),
        {
          role: 'impl',
          unit: `${ROUTES}#nestedSubsets`,
          anchor: "if (!(await deps.authorize({ ...ctx, action: 'object.view', resource: objectCode }))) continue",
        },
        SUBSET_CONST,
        ...SCOPE_AT['personnel.personScope(nested)'],
      ],
    },
  ],
  'PATCH /api/tenant/personnel/employees/:id': [
    op(
      person('PATCH', '/:id'),
      `obj:${PERSON}:update`,
      "const ctx = await access(c, deps, PERSONNEL_OBJECT, 'update', presetPayload(input), 'update', revision(c))",
      ['object:personnel access', `objectOp:${PERSON}:update`],
      PERSON_CONST,
      person('PATCH', '/:id')('const input = employeeInput(await body(c), { allowNativeRegion: true })'),
      person('PATCH', '/:id')('await appendEmployee(tx, ctx, id, input)'),
      {
        role: 'impl',
        unit: `${PROFILE_WRITE}#appendEmployee`,
        anchor: 'await validateProvinceCode(tx, patch.nativeRegionCode, NATIVE_REGION_FIELD.code)',
      },
      {
        role: 'impl',
        unit: 'apps/api/src/modules/personnel/http.ts#write',
        anchor: 'return c.json(await trim(deps, ctx, ctx.objectCode, value), result.status)',
      },
      PROFILE_VIEW,
    ),
    btn(
      person('PATCH', '/:id'),
      `btn:${PERSON}#update@detail`,
      "const ctx = await access(c, deps, PERSONNEL_OBJECT, 'update', presetPayload(input), 'update', revision(c))",
      PERSON_CONST,
    ),
  ],
  'POST /api/tenant/personnel/employees/:id/attachments': [
    op(
      person('POST', '/:id/attachments'),
      `obj:${PERSON}:update`,
      "const ctx = await access(c, deps, PERSONNEL_OBJECT, 'update', {}, 'update', revision(c))",
      ['object:personnel access', `objectOp:${PERSON}:update`],
      PERSON_CONST,
    ),
    btn(
      person('POST', '/:id/attachments'),
      `btn:${PERSON}#update@detail`,
      "const ctx = await access(c, deps, PERSONNEL_OBJECT, 'update', {}, 'update', revision(c))",
      PERSON_CONST,
    ),
  ],
  'GET /api/tenant/personnel/employees/:id/tenure': [
    op(
      person('GET', '/:id/tenure'),
      `obj:${PERSON}:view`,
      "const ctx = await access(c, deps, PERSONNEL_OBJECT, 'view')",
      PERSON_FACTS,
      PERSON_CONST,
    ),
  ],
  'GET /api/tenant/personnel/employees/:id/history': [
    op(
      person('GET', '/:id/history'),
      `obj:${PERSON}:view`,
      "const ctx = await access(c, deps, PERSONNEL_OBJECT, 'view', {}, 'history')",
      PERSON_FACTS,
      PERSON_CONST,
      person('GET', '/:id/history')('items: items.map((r) => trimWithFields(r, fields))'),
      PROFILE_VIEW,
    ),
    btn(
      person('GET', '/:id/history'),
      `btn:${PERSON}#history@detail`,
      "const ctx = await access(c, deps, PERSONNEL_OBJECT, 'view', {}, 'history')",
      PERSON_CONST,
    ),
  ],
  // 同一查看权由两个承载节点提供：列表按 personScope 过滤（need），preflight 另做 employeeId 点校验（requirePerson）
  'GET /api/tenant/personnel/employees/:employeeId/subsets/:kind': withNeeds(
    [
      op(
        subset('GET', ''),
        `obj:${SUBSET}:view`,
        VIEW_LIST,
        ['object:personnel access', SUBSET_OP('view')],
        SUBSET_CONST,
      ),
      viewableFilters(subset('GET', '')('const options = await listOptions(c, deps, ctx)')),
    ],
    { [`obj:${SUBSET}:view`]: bound(list('personnel.personScope'), SCOPE_AT['personnel.personScope(subsets)']) },
  ),
  'GET /api/tenant/personnel/subsets/:kind': [
    op(
      (anchor) => call(SUBSET_ROUTES, 'GET', '/subsets/:kind', anchor),
      `obj:${SUBSET}:view`,
      VIEW_LIST,
      ['object:personnel access', SUBSET_OP('view')],
      SUBSET_CONST,
    ),
    viewableFilters(call(SUBSET_ROUTES, 'GET', '/subsets/:kind', 'const options = await listOptions(c, deps, ctx)')),
  ],
  'GET /api/tenant/personnel/employees/:employeeId/subsets/:kind/:id': [
    op(
      subset('GET', '/:id'),
      `obj:${SUBSET}:view`,
      "const ctx = await access(c, deps, SUBSETS[kind].objectCode, 'view')",
      ['object:personnel access', SUBSET_OP('view')],
      SUBSET_CONST,
    ),
    byId(subset('GET', '/:id'), 'loadSubset(tx, ctx, employeeId, kind, uuidParam(c))'),
  ],
  'GET /api/tenant/personnel/employees/:employeeId/subsets/:kind/:id/history': [
    op(
      subset('GET', '/:id/history'),
      `obj:${SUBSET}:view`,
      "const ctx = await access(c, deps, SUBSETS[kind].objectCode, 'view', {}, 'history')",
      ['object:personnel access', SUBSET_OP('view')],
      SUBSET_CONST,
    ),
    btn(
      subset('GET', '/:id/history'),
      `btn:${SUBSET}#history@detail`,
      "const ctx = await access(c, deps, SUBSETS[kind].objectCode, 'view', {}, 'history')",
      SUBSET_CONST,
    ),
    byId(subset('GET', '/:id/history'), 'await loadSubset(tx, ctx, employeeId, kind, id, true)'),
  ],
  'POST /api/tenant/personnel/employees/:employeeId/subsets/:kind': [
    op(
      subset('POST', ''),
      `obj:${SUBSET}:create`,
      "const ctx = await access(c, deps, SUBSETS[kind].objectCode, 'create', input, 'create', revision(c))",
      ['object:personnel access', SUBSET_OP('create')],
      SUBSET_CONST,
    ),
    btn(
      subset('POST', ''),
      `btn:${SUBSET}#create@list`,
      "const ctx = await access(c, deps, SUBSETS[kind].objectCode, 'create', input, 'create', revision(c))",
      SUBSET_CONST,
    ),
    subsetPolicy(subset('POST', '')('saveSubset(tx, ctx, employeeId, kind, input)')),
    ...qualificationRefs(subset('POST', '')('saveSubset(tx, ctx, employeeId, kind, input)')),
  ],
  'PATCH /api/tenant/personnel/employees/:employeeId/subsets/:kind/:id': [
    op(
      subset('PATCH', '/:id'),
      `obj:${SUBSET}:update`,
      "const ctx = await access(c, deps, SUBSETS[kind].objectCode, 'update', input, 'update', revision(c))",
      ['object:personnel access', SUBSET_OP('update')],
      SUBSET_CONST,
    ),
    btn(
      subset('PATCH', '/:id'),
      `btn:${SUBSET}#update@detail`,
      "const ctx = await access(c, deps, SUBSETS[kind].objectCode, 'update', input, 'update', revision(c))",
      SUBSET_CONST,
    ),
    subsetPolicy(subset('PATCH', '/:id')('saveSubset(tx, ctx, employeeId, kind, input, id)')),
    ...qualificationRefs(subset('PATCH', '/:id')('saveSubset(tx, ctx, employeeId, kind, input, id)')),
  ],
  'DELETE /api/tenant/personnel/employees/:employeeId/subsets/:kind/:id': [
    op(
      subset('DELETE', '/:id'),
      `obj:${SUBSET}:delete`,
      "const ctx = await access(c, deps, SUBSETS[kind].objectCode, 'delete', {}, 'delete', revision(c))",
      ['object:personnel access', SUBSET_OP('delete')],
      SUBSET_CONST,
    ),
    btn(
      subset('DELETE', '/:id'),
      `btn:${SUBSET}#delete@detail`,
      "const ctx = await access(c, deps, SUBSETS[kind].objectCode, 'delete', {}, 'delete', revision(c))",
      SUBSET_CONST,
    ),
    subsetPolicy(subset('DELETE', '/:id')('saveSubset(tx, ctx, employeeId, kind, {}, id, true)')),
  ],
  'POST /api/tenant/personnel/employees/:employeeId/subsets/:kind/attachments': attachmentWrite(
    'POST',
    '/attachments',
    'return attachmentWrite(',
  ),
  'POST /api/tenant/personnel/employees/:employeeId/subsets/:kind/attachments/:fileId/upload': attachmentWrite(
    'POST',
    '/attachments/:fileId/upload',
    'return attachmentWrite(c, deps, ctx, target, { id, ...input }, 200',
  ),
  'DELETE /api/tenant/personnel/employees/:employeeId/subsets/:kind/attachments/:fileId': attachmentWrite(
    'DELETE',
    '/attachments/:fileId',
    'return attachmentWrite(c, deps, ctx, target, { id }, 200',
  ),
  'GET /api/tenant/personnel/employees/:employeeId/subsets/:kind/:id/attachments/:fileId/content': [
    op(
      attachment('GET', '/:id/attachments/:fileId/content'),
      `obj:${SUBSET}:view`,
      "const ctx = await access(c, deps, SUBSETS[kind].objectCode, 'view')",
      ['object:personnel access', SUBSET_OP('view')],
      SUBSET_CONST,
    ),
    byId(
      attachment('GET', '/:id/attachments/:fileId/content'),
      'const record = await loadSubset(tx, ctx, employeeId, kind, uuidParam(c));',
    ),
    {
      perm: 'guard:personnel.subsetAttachment.fieldView',
      at: [
        attachment(
          'GET',
          '/:id/attachments/:fileId/content',
        )('const viewable = await getModuleViewableFields(deps, ctx, ctx.objectCode)'),
        {
          role: 'impl',
          unit: `${ATTACHMENT_ROUTES}#route:GET ${CONTENT_PATH}`,
          anchor: '.filter((field) => viewable === undefined || viewable.has(field))',
        },
      ],
    },
  ],
  'POST /api/tenant/personnel/change-requests': [
    {
      perm: 'self',
      facts: ['self:requireSelf'],
      at: [
        call('apps/api/src/modules/personnel/request-routes.ts', 'POST', '/change-requests', 'await requireSelf(tx, {'),
        {
          role: 'impl',
          unit: 'apps/api/src/modules/personnel/change-requests.ts#requireSelf',
          anchor: "if (!link) throw new AppError('NOT_FOUND', '个人信息不存在')",
        },
      ],
    },
    {
      perm: 'btn:self#self-service-submit@list',
      facts: ['button:buttonResource', 'button:object.button'],
      note: '按钮对象是 TenantBase.PersonalInformationChange（声明的本人节点不带对象）',
      at: [
        call(
          'apps/api/src/modules/personnel/request-routes.ts',
          'POST',
          '/change-requests',
          "resource: buttonResource(PERSONNEL_REQUEST_OBJECT, 'self-service-submit', 'list')",
        ),
      ],
    },
    {
      perm: 'guard:personnel.selfServiceFields',
      facts: ['guard:personnel.selfServiceFields'],
      at: [
        call(
          'apps/api/src/modules/personnel/request-routes.ts',
          'POST',
          '/change-requests',
          'await assertSelfServiceFields(tx, tenant.tenantId, kind, Object.keys(input.values))',
        ),
        {
          role: 'impl',
          unit: 'apps/api/src/modules/personnel/change-requests.ts#assertSelfServiceFields',
          anchor: "throw new AppError('FORBIDDEN', '字段不在员工自助修改清单内')",
        },
      ],
    },
    {
      perm: 'guard:personnel.subsetRequestPolicy',
      facts: ['guard:personnel.subsetRequestPolicy'],
      at: [
        call(
          'apps/api/src/modules/personnel/request-routes.ts',
          'POST',
          '/change-requests',
          'const created = await createChange(tx, { ...ctx, commandId }, input)',
        ),
        {
          role: 'impl',
          unit: 'apps/api/src/modules/personnel/change-requests.ts#createChange',
          anchor: 'await runSubsetRequestPolicy(tx, ctx, input.subset',
        },
        {
          role: 'impl',
          unit: `${POLICY}#runSubsetRequestPolicy`,
          anchor: 'await POLICIES.get(kind)?.beforeRequest?.(tx, ctx, input)',
        },
        ...QL_REQUEST_EVIDENCE,
      ],
    },
  ],
  'GET /api/tenant/personnel/change-requests/:id': [
    {
      perm: 'obj:TenantBase.PersonalInformationChange:view',
      facts: ['object:personnel access', 'objectOp:TenantBase.PersonalInformationChange:view'],
      at: [
        call(
          'apps/api/src/modules/personnel/request-routes.ts',
          'GET',
          '/change-requests/:id',
          "const ctx = await access(c, deps, PERSONNEL_REQUEST_OBJECT, 'view')",
        ),
        ...AUTHORIZE,
      ],
    },
    {
      perm: 'self',
      facts: ['self:requireSelf'],
      at: [
        call(
          'apps/api/src/modules/personnel/request-routes.ts',
          'GET',
          '/change-requests/:id',
          'await requireSelf(tx, ctx, String(row.employeeId))',
        ),
        {
          role: 'impl',
          unit: 'apps/api/src/modules/personnel/change-requests.ts#requireSelf',
          anchor: "if (!link) throw new AppError('NOT_FOUND', '个人信息不存在')",
        },
      ],
    },
  ],
};
