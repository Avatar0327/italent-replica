/**
 * 必需项表：组织调整申请（modules/org-adjustment/routes.ts，R2-T08 BE-10b1 头字段与调整范围）。对象操作经
 * module-route-access.objectContext（对象 TenantBase.OrganizationApproval）；按钮经 button；字段权经 writeFields。
 * 主体组织（OrganizationApproval 范围）与调整范围所选组织（组织对象范围）经 authorizeHead 在命令事务内判定（守卫
 * orgAdjustment.head；作废 / 校验不写字段，走 authorizeHeadAction；改头 / 作废 / 校验经 authorizeStored 对锁住的现值再判），范围外与不存在同为 404。
 * 组织明细（BE-10b2，路由 4～6、8～9）：路由层判主对象 update、入口 / 行按钮、`orgItems.*` 字段；命令守卫经 itemCommand →
 * authorizeItem 再判同一按钮、主体组织与行涉及的组织（守卫 orgAdjustment.item）。
 * 提交 / 撤回（BE-10c，路由 10 / 11）：命令守卫经 authorizeStored → authorizeOwnerAction（提交，含按钮）/ authorizeWithdraw
 * （撤回，没有按钮）判主对象 update、主体组织与调整范围（守卫 orgAdjustment.head）；提交另按新建口径判全部明细涉及的组织
 * （守卫 orgAdjustment.item）。
 * 读取（BE-10d，路由 12～15）：列表经 objectContext 判 view，主体组织范围在 SQL 里过滤；详情 / 明细 / 预览经
 * read-routes → disclosure.orgAdjustmentDisclosure（HR 读权 + 范围，或可打开最新审批实例），都不是 404。
 * 架构图导出（BE-10e，路由 28）与预览同一判定（DEC-650①）。
 */
import type { Evidence, Obligation, RequiredTable } from './types.js';

const BASE = '/api/tenant/org-adjustment/adjustments';
const ROUTES = 'apps/api/src/modules/org-adjustment/routes.ts';
const ACCESS = 'apps/api/src/modules/permission/module-route-access.ts';
const OBJ = 'TenantBase.OrganizationApproval';
const OBJECT_CONST: Evidence[] = [
  { role: 'const', unit: `${ROUTES}#OBJECT`, anchor: 'ORG_ADJUSTMENT_OBJECT_CODE' },
  {
    role: 'const',
    unit: 'packages/domain/src/org-adjustment/fields.ts#ORG_ADJUSTMENT_OBJECT_CODE',
    anchor: "'TenantBase.OrganizationApproval'",
  },
];
const CONTEXT: Evidence = {
  role: 'impl',
  unit: `${ACCESS}#objectContext`,
  anchor:
    'await requirePermission(deps.authorize, { ...ctx, action: ' +
    '`object.${operation}`, resource: objectCode, fields: [] })',
};
const BUTTON: Evidence = {
  role: 'impl',
  unit: `${ACCESS}#button`,
  anchor: "action: 'object.button', resource: buttonResource(objectCode, code, level)",
};
const AUTH = 'apps/api/src/modules/org-adjustment/access.ts';
type Entry = 'authorizeHead' | 'authorizeHeadAction' | 'authorizeOwnerAction' | 'authorizeWithdraw';
/**
 * 命令事务内的入口：authorizeHead（带字段）、authorizeHeadAction（不带字段）、authorizeOwnerAction（提交）先判按钮、再判范围；
 * authorizeWithdraw（撤回）没有按钮，只判范围。
 */
const entry = (fn: Entry, anchor: string): Evidence => ({ role: 'impl', unit: `${AUTH}#${fn}`, anchor });
const SCOPES: Evidence = {
  role: 'impl',
  unit: `${AUTH}#requireScopes`,
  anchor:
    "if (!scopeAllows(main, { orgId: input.subjectOrgId })) throw new AppError('NOT_FOUND', '组织调整申请不存在')",
};
/** 命令事务内按同一按钮再判一次（首次与重放都经过）。 */
const HEAD_BUTTON: Evidence[] = [
  { role: 'impl', unit: `${AUTH}#requireButtons`, anchor: 'resource: buttonResource(OBJECT, buttonCode, buttonLevel)' },
  { role: 'const', unit: `${AUTH}#OBJECT`, anchor: 'ORG_ADJUSTMENT_OBJECT_CODE' },
];
const STORED: Evidence = {
  role: 'impl',
  unit: `${ROUTES}#authorizeStored`,
  anchor: 'await judge(stored.approvalSubjectOrgId, stored.adjustmentRange)',
};
const call = (method: string, path: string, anchor: string): Evidence => ({
  role: 'call',
  unit: `${ROUTES}#route:${method} ${path}`,
  anchor,
});

/** 写头字段的入口另在命令事务内经 authorizeHead 判对象写操作权与字段编辑权（首次与重放都经过）。 */
const HEAD_WRITE: Evidence[] = [
  {
    role: 'impl',
    unit: `${AUTH}#authorizeHead`,
    anchor: 'await requireObjectWrite(bound.authorize, ctx, {',
  },
  {
    role: 'impl',
    unit: 'apps/api/src/modules/permission/object-write.ts#requireObjectWrite',
    anchor: 'action: `object.${write.operation}`',
  },
];
/** 提交 / 撤回在命令事务内经 authorizeOwnerAction / authorizeWithdraw 判对象写操作权（首次与重放都经过）。 */
const ownerWrite = (fn: 'authorizeOwnerAction' | 'authorizeWithdraw'): Evidence[] => [
  entry(fn, "await requireObjectWrite(bound.authorize, ctx, { objectCode: OBJECT, operation: 'update', payload: {} })"),
  HEAD_WRITE[1]!,
];
function op(
  method: string,
  path: string,
  operation: 'create' | 'update',
  anchor?: string,
  writes: false | Evidence[] | true = false,
): Obligation {
  const writeAt = writes === true ? HEAD_WRITE : writes || [];
  return {
    perm: `obj:${OBJ}:${operation}`,
    facts: [
      'object:objectContext',
      `objectOp:${OBJ}:${operation}`,
      ...(writes ? ['object:requireObjectWrite（对象写操作权）'] : []),
    ],
    at: [
      call(method, path, anchor ?? `const ctx = await objectContext(c, deps, OBJECT, '${operation}', revision(c))`),
      CONTEXT,
      ...OBJECT_CONST,
      ...writeAt,
    ],
  };
}
function btn(
  method: string,
  path: string,
  code: string,
  level: 'list' | 'list_row' | 'detail',
  fn: Entry = 'authorizeHead',
): Obligation {
  return {
    perm: `btn:${OBJ}#${code}@${level}`,
    facts: ['button:button()', 'button:buttonResource', 'button:object.button'],
    at: [
      call(method, path, `await button(deps, ctx, OBJECT, '${code}', '${level}')`),
      BUTTON,
      ...OBJECT_CONST,
      entry(fn, 'await requireButtons(bound, ctx, input)'),
      ...HEAD_BUTTON,
    ],
  };
}
const head = (
  method: string,
  path: string,
  anchor: string,
  fn: Entry = 'authorizeHead',
  stored = true,
): Obligation => ({
  perm: 'guard:orgAdjustment.head',
  facts: ['guard:orgAdjustment.head'],
  at: [
    call(method, path, anchor),
    ...(stored ? [STORED] : []),
    entry(fn, 'await requireScopes(tx, bound, ctx, input)'),
    SCOPES,
  ],
});

/** 明细行涉及的组织逐个在组织对象范围（提交按新建口径）。 */
const ORG_ROWS: Evidence = {
  role: 'impl',
  unit: `${AUTH}#orgScopeAuthorizer`,
  anchor: 'for (const orgId of orgIds) await authorizeOrgResult(tx, scoped, orgScope, orgId, false)',
};

// ---- 组织明细（BE-10b2）----------------------------------------------------------------------------------------
const DETAIL_OBJ = 'TenantBase.OrganizationApprovalDetail';
const ITEMS = `${BASE}/:id/org-items`;
const ENTRY_FILE = 'packages/domain/src/org-adjustment/entry-buttons.ts#ORG_ITEM_ENTRY_BUTTONS';
const ITEM_GUARD: Evidence[] = [
  {
    role: 'impl',
    unit: `${ROUTES}#itemCommand`,
    anchor: 'await authorizeItem(tx, deps, ctx, input)',
  },
];
/** authorizeItem 先按命令登记的同一按钮再判一次（首次与重放都经过）。 */
const ITEM_BUTTON: Evidence = {
  role: 'impl',
  unit: `${AUTH}#authorizeItem`,
  anchor: "action: 'object.button',",
};
const ITEM_OP = (method: string, path: string) => op(method, path, 'update');
/** 新增 / 编辑明细在命令事务内经 authorizeFields → authorizeOrgFields 判组织对象写操作权（B1b，首次与重放都经过）。 */
const ITEM_ORG_WRITE = (method: string, path: string, anchor: string): Evidence[] => [
  call(method, path, anchor),
  {
    role: 'impl',
    unit: `${AUTH}#authorizeOrgFields`,
    anchor: 'await requireObjectWrite(bound.authorize, ctx, write);',
  },
  HEAD_WRITE[1]!,
];
function itemBtn(
  method: string,
  path: string,
  object: string,
  code: string,
  level: 'list' | 'list_row' | 'detail' | 'app_page',
  anchor: string,
  extra: Partial<Obligation> = {},
): Obligation {
  return {
    perm: `btn:${object}#${code}@${level}`,
    facts: ['button:button()', 'button:buttonResource', 'button:object.button'],
    at: [call(method, path, anchor), BUTTON, ...ITEM_GUARD, ITEM_BUTTON],
    ...extra,
  };
}
const itemScope = (method: string, path: string, anchor = 'return itemCommand('): Obligation => ({
  perm: 'guard:orgAdjustment.item',
  facts: ['guard:orgAdjustment.item'],
  at: [
    call(method, path, anchor),
    ...ITEM_GUARD,
    { role: 'impl', unit: `${AUTH}#authorizeItem`, anchor: 'await requireScopes(tx, bound, ctx, {' },
    SCOPES,
  ],
});
const ROW = (code: string) => (method: string, path: string, anchor: string) =>
  itemBtn(method, path, DETAIL_OBJ, code, 'list_row', anchor);
const ENTRIES = [
  ['editor.sub', OBJ, 'AddSubOrgApprovalDetails', 'app_page'],
  ['editor.peer', OBJ, 'AddPeerOrgApprovalDetail', 'app_page'],
  ['editor.create', OBJ, 'AddOrgBtn', 'app_page'],
  ['editor.change', OBJ, 'ChangeOrgBtn', 'app_page'],
  ['editor.drag', OBJ, 'DragToGenerateOrgApprovalDetails', 'app_page'],
  ['editor.stop', OBJ, 'StopOrgBtn', 'app_page'],
  ['detail.create', DETAIL_OBJ, 'OrgAjustDetailCreate', 'list'],
  ['detail.change', DETAIL_OBJ, 'OrgAdjustDetailChange', 'list'],
  ['detail.stop', DETAIL_OBJ, 'orgAdjustDetailStop', 'list'],
] as const;

// ---- 调动明细（BE-11c-b，路由 16～18）--------------------------------------------------------------------------
const TRANSFER_ROUTES = 'apps/api/src/modules/org-adjustment/transfer-routes.ts';
const TRANSFERS = `${BASE}/:id/transfer-items`;
const transferCall = (method: string, path: string, anchor: string): Evidence => ({
  role: 'call',
  unit: `${TRANSFER_ROUTES}#route:${method} ${path}`,
  anchor,
});
/** 命令守卫（首次与重放都经过）：transferCommand 的 check 走保存 / 删行链，链内 authorizeChange 先判按钮与主体组织范围。 */
const TRANSFER_CHECK: Evidence = {
  role: 'impl',
  unit: `${TRANSFER_ROUTES}#transferCommand`,
  anchor: 'await command.check(tx, stored)',
};
const TA = 'apps/api/src/modules/org-adjustment/transfer-access.ts';
const SUBMISSION = 'apps/api/src/modules/org-adjustment/submission.ts';
/** 提交 / 重提 / 重放与整单校验共用的逐行重判（submission.ts）：调动、职位、编制三类明细行按新建口径逐行判。 */
const DETAIL_ROWS: Evidence = {
  role: 'impl',
  unit: `${SUBMISSION}#authorizeDetailRows`,
  anchor: 'await authorizeTransferRows(tx, deps, ctx, stored)',
};
const TRF = 'apps/api/src/modules/transfer';
const rowAt = (fn: string, anchor: string): Evidence => ({ role: 'impl', unit: `${TA}#${fn}`, anchor });
/** 增 / 改走 saveRow，删行走 removeRow；两条链都先 authorizeChange（新旧两侧共用的前置），提交重判走 saveRow。 */
const rowFn = (method: string) => (method === 'DELETE' ? 'removeRow' : 'saveRow');
const TRANSFER_GUARD = (fn: string): Evidence[] => [
  TRANSFER_CHECK,
  rowAt(fn, 'const access = await authorizeChange(tx, env, view,'),
  rowAt('authorizeChange', 'await authorizeItem(tx, env.deps, env.base, {'),
];
/** 调动写权：authorizeChange 判组织调整对象的更新写权与字段写权；保存链再判任职字段写权与联动写权。 */
const OBJECT_WRITE: Evidence[] = [
  rowAt('authorizeChange', 'await requireObjectWrite(ctx.authorize!, env.base, {'),
  HEAD_WRITE[1]!,
];
const transferOp = (method: string, path: string): Obligation => ({
  perm: `obj:${OBJ}:update`,
  facts: [
    'object:objectContext',
    `objectOp:${OBJ}:update`,
    'object:object.* 动作',
    'object:requireObjectWrite（对象写操作权）',
  ],
  at: [
    transferCall(method, path, "const ctx = await objectContext(c, deps, OBJECT, 'update', revision(c))"),
    CONTEXT,
    ...OBJECT_CONST,
    ...TRANSFER_GUARD(rowFn(method)),
    ...OBJECT_WRITE,
  ],
});
/**
 * 删行的任职对象创建权：removeRow 先取 employment(tx, env)（requirePermission object.create 任职对象），
 * 再按旧联动判合同 / 职责转交的写权；归在来源员工守卫之下（同一个任职上下文）。
 */
const RECORD_CREATE_FACT = 'objectOp:TenantBase.EmploymentRecord:create';
const transferDeleteRecord = (path: string): Obligation => ({
  perm: 'obj:TenantBase.EmploymentRecord:create',
  purpose: 'guard:transfer.source',
  inner: { role: 'required' },
  facts: ['object:object.* 动作', RECORD_CREATE_FACT],
  at: [
    transferCall('DELETE', path, 'return transferCommand('),
    TRANSFER_CHECK,
    rowAt('removeRow', 'const ctx = await employment(tx, env)'),
    rowAt('employment', "action: 'object.create', resource: EMPLOYMENT_OBJECT, fields: []"),
  ],
});
/** 来源员工入口按钮（HR 发起人）：与人工调动同一条 requireTransferSource → requireTransferButton。 */
const sourceAnchor = (fn: string) =>
  fn === 'removeRow'
    ? 'await requireTransferSource(tx, ctx, row.employeeId, INITIATOR)'
    : 'await requireTransferSource(tx, ctx, employeeId, INITIATOR)';
const TRANSFER_SOURCE_BUTTON = (fn: string): Evidence[] => [
  rowAt(fn, sourceAnchor(fn)),
  {
    role: 'impl',
    unit: `${TRF}/access.ts#requireTransferSource`,
    anchor: 'await requireTransferButton(ctx, initiator)',
  },
  {
    role: 'impl',
    unit: `${TRF}/access.ts#requireTransferButton`,
    anchor: "buttonResource(EMPLOYMENT_OBJECT, ROLE_BUTTONS[initiator], 'detail')",
  },
];
const transferBtn = (method: string, path: string): Obligation => ({
  perm: `btn:${OBJ}#EditAdjustOrgDetailBtn@detail`,
  facts: ['button:button()', 'button:buttonResource', 'button:object.button', 'button:requireTransferButton'],
  at: [
    transferCall(method, path, 'await button(deps, ctx, OBJECT, ...HEAD_BUTTONS.update)'),
    BUTTON,
    ...TRANSFER_GUARD(rowFn(method)),
    ITEM_BUTTON,
    ...TRANSFER_SOURCE_BUTTON(rowFn(method)),
  ],
});
/** 主体组织范围（authorizeItem，含新旧目标部门）。 */
const transferScope = (method: string, path: string, anchor = 'return transferCommand('): Obligation => ({
  perm: 'guard:orgAdjustment.item',
  facts: ['guard:orgAdjustment.item'],
  at: [
    transferCall(method, path, anchor),
    ...TRANSFER_GUARD(rowFn(method)),
    { role: 'impl', unit: `${AUTH}#authorizeItem`, anchor: 'await requireScopes(tx, bound, ctx, {' },
    SCOPES,
  ],
});
/** 来源员工范围（transfer.source）：保存链 / 删行 / 提交重判 / 重放都先 requireTransferSource。 */
const transferSourceGuard = (fn: string, ...entries: Evidence[]): Obligation => ({
  perm: 'guard:transfer.source',
  facts: ['guard:transfer.source'],
  at: [
    ...entries,
    rowAt(fn, sourceAnchor(fn)),
    {
      role: 'impl',
      unit: `${TRF}/access.ts#requireTransferSource`,
      anchor: "throw new AppError('NOT_FOUND', '员工不存在')",
    },
  ],
});
/**
 * 保存链上的任职对象创建权：saveRow 先取 employment(tx, env)（object.create 任职对象），
 * 归在来源员工守卫之下（同一个任职上下文）；增 / 改 / 提交 / 刷新重判都经 saveRow。
 */
const saveRecordCreate = (...entries: Evidence[]): Obligation => ({
  perm: 'obj:TenantBase.EmploymentRecord:create',
  purpose: 'guard:transfer.source',
  inner: { role: 'required' },
  facts: ['object:object.* 动作', RECORD_CREATE_FACT],
  at: [
    ...entries,
    rowAt('saveRow', 'const ctx = await employment(tx, env)'),
    rowAt('employment', "action: 'object.create', resource: EMPLOYMENT_OBJECT, fields: []"),
  ],
});
/**
 * 不登记 transfer.direct：保存链走 previewTransferChecked（不计算 allowedActions），组织调整的调动行由审批后的受信
 * 执行端口落地（§8.3），不消费“直接调动”开关；真实授权是 authorizeChange 的对象 / 字段写权、保存链的任职字段写权
 * 与联动写权（第 2 轮 P2-4，探测器也不再观测到该守卫）。
 */
const transferGuards = (method: string, path: string, anchor = 'return transferCommand('): Obligation[] => {
  const entries = [transferCall(method, path, anchor), ...TRANSFER_GUARD(rowFn(method))];
  return [
    transferSourceGuard(rowFn(method), ...entries),
    linkageGuard(rowFn(method), ...entries),
    ...(method === 'DELETE' ? [] : [saveRecordCreate(...entries)]),
  ];
};
/**
 * 职责转交下属的任职范围（第 3 轮 P1-2b）：authorizeChange 对新旧两侧的下属逐个 requireLinkedEmploymentRecord
 * （与人工转交同一函数，范围外 404 LINKED_RECORD_OUT_OF_SCOPE）；增 / 改 / 删 / 提交 / 刷新重判都经 authorizeChange。
 */
const linkageGuard = (fn: string, ...entries: Evidence[]): Obligation => ({
  perm: 'guard:employment.linkage',
  facts: ['guard:employment.linkage'],
  at: [
    ...entries,
    rowAt(fn, 'const access = await authorizeChange(tx, env, view,'),
    rowAt(
      'authorizeChange',
      'await authorizeDutySubordinates(tx, ctx, before?.linkage ?? null, after?.linkage ?? null)',
    ),
    rowAt(
      'authorizeDutySubordinates',
      'await requireLinkedEmploymentRecord(tx, ctx, id, record.fields.departmentId, record.id)',
    ),
    {
      role: 'impl',
      unit: 'apps/api/src/modules/employment/context.ts#requireLinkedEmploymentRecord',
      anchor: "throw new AppError('LINKED_RECORD_OUT_OF_SCOPE'",
    },
  ],
});
const withFacts = (obligation: Obligation, extra: readonly string[], at: readonly Evidence[]): Obligation => ({
  ...obligation,
  facts: [...(obligation.facts ?? []), ...extra],
  at: [...obligation.at, ...at],
});
/** 提交按新建口径逐行重判调动行：authorizeTransferRows → transferGate.rejudge → saveRow（来源员工、写权、联动授权）。 */
const TRANSFER_SUBMIT: Evidence[] = [
  rowAt(
    'authorizeTransferRows',
    "await transferGate(deps, ctx, 'applicant', undefined, record).rejudge(tx, view, rows)",
  ),
  rowAt('transferGate', 'await saveRow(tx, env, view, row.employeeId, row, previous?.[index] ?? null)'),
  rowAt('saveRow', 'const access = await authorizeChange(tx, env, view,'),
];
// 刷新基线（路由 8 section = transfer / 路由 9）：调动行先按申请人当前权限走保存链重判（新建口径），再取新基线
const REBASE_ITEM = `${BASE}/:id/items/:section/:itemId/rebase`;
const REBASE_ALL = `${BASE}/:id/rebase`;
const REBASE_OP_FACTS = ['object:object.* 动作', 'object:requireObjectWrite（对象写操作权）'];
const REBASE_ITEM_CHAIN: Evidence[] = [
  call('POST', REBASE_ITEM, "if (c.req.param('section') === 'transfer') return rebaseTransferRoute(c, deps)"),
  { role: 'impl', unit: `${TRANSFER_ROUTES}#rebaseTransferRoute`, anchor: 'return transferCommand(' },
  TRANSFER_CHECK,
  { role: 'impl', unit: `${TRANSFER_ROUTES}#rebaseTransferRoute`, anchor: 'await gate.rejudge(tx, view, [row])' },
  rowAt('transferGate', 'await saveRow(tx, env, view, row.employeeId, row, previous?.[index] ?? null)'),
  rowAt('saveRow', 'const access = await authorizeChange(tx, env, view,'),
];
const REBASE_ALL_CHAIN: Evidence[] = [
  call('POST', REBASE_ALL, 'await authorizeDetailRows(tx, deps, ctx, view)'),
  DETAIL_ROWS,
  rowAt(
    'authorizeTransferRows',
    "await transferGate(deps, ctx, 'applicant', undefined, record).rejudge(tx, view, rows)",
  ),
  rowAt('transferGate', 'await saveRow(tx, env, view, row.employeeId, row, previous?.[index] ?? null)'),
  rowAt('saveRow', 'const access = await authorizeChange(tx, env, view,'),
];
const SUBMIT_CHECK = call('POST', `${BASE}/:id/submit`, 'await authorizeTransferRows(tx, deps, ctx, stored)');
const submitGuards = [
  transferSourceGuard('saveRow', SUBMIT_CHECK, ...TRANSFER_SUBMIT),
  linkageGuard('saveRow', SUBMIT_CHECK, ...TRANSFER_SUBMIT),
  saveRecordCreate(SUBMIT_CHECK, ...TRANSFER_SUBMIT),
];
/** 提交的调动行重判：组织调整对象写权（authorizeChange → requireObjectWrite）与来源员工入口按钮。 */
const SUBMIT_WRITE: Evidence[] = [SUBMIT_CHECK, ...TRANSFER_SUBMIT, ...OBJECT_WRITE];
const SUBMIT_BUTTON: Evidence[] = [SUBMIT_CHECK, ...TRANSFER_SUBMIT, ...TRANSFER_SOURCE_BUTTON('saveRow')];

// ---- 换负责人生成调动行（BE-11c2-a）：组织明细写入后在同一命令事务里经 TransferGate 保存 / 删除生成行 ----------
const ORG_ITEMS = 'apps/api/src/modules/org-adjustment/org-items.ts';
const HEAD_CHANGE = 'apps/api/src/modules/org-adjustment/head-change.ts';
const unitAt = (file: string, fn: string, anchor: string): Evidence => ({
  role: 'impl',
  unit: `${file}#${fn}`,
  anchor,
});
/** 生成行的保存链：组织明细写入后 syncHeadRows → generate → 生成门禁 save → saveRow（与人工调动行同一条授权链，不再要求调动行按钮）。 */
const GENERATED_SAVE = rowAt('generatedGate', 'saveRow(tx, env, view, employeeId, draft, before, GENERATED_TOUCHED)');
const generatedSave = (method: string, path: string, ...writers: Evidence[]): Evidence[] => [
  call(method, path, 'return itemCommand('),
  ...writers,
  unitAt(HEAD_CHANGE, 'syncHeadRows', 'created.push(...(await generate(tx, ctx, world, gate, after, BOTH, rows)))'),
  unitAt(HEAD_CHANGE, 'generate', 'await generated.save(tx, view, entry.employeeId, draft, null)'),
  GENERATED_SAVE,
];
/** 生成行的删除链：删组织明细前 syncHeadRows → dropGenerated → dropRows → 生成门禁 remove → removeRow（按调动行删除口径授权）。 */
const generatedRemove = (path: string): Evidence[] => [
  call('DELETE', path, 'return itemCommand('),
  unitAt(
    ORG_ITEMS,
    'deleteOrgItem',
    'const generated = await syncHeadRows(tx, ctx, { ...world, items: rest }, gate, lead, null, items)',
  ),
  unitAt(
    HEAD_CHANGE,
    'syncHeadRows',
    'const dropped = await dropGenerated(tx, ctx, world, gate, new Set([source.id]))',
  ),
  unitAt(HEAD_CHANGE, 'dropGenerated', 'return dropRows(tx, ctx, world, gate, rows)'),
  unitAt(HEAD_CHANGE, 'dropRows', 'await gate.generated().remove(tx, world.view, row)'),
  rowAt('generatedGate', 'remove: (tx, view, row) => removeRow(tx, env, view, row)'),
];
const GENERATED_ADD = (path: string) =>
  generatedSave('POST', path, unitAt(ORG_ITEMS, 'addOrgItem', 'const generated = await syncHeadRows('));
const GENERATED_PATCH = (path: string) =>
  generatedSave(
    'PATCH',
    path,
    unitAt(ORG_ITEMS, 'patchOrgItem', 'await rewrite(tx, ctx, world, before, after, Object.keys(patch), gate)'),
    unitAt(
      ORG_ITEMS,
      'rewrite',
      'const generated = await syncHeadRows(tx, ctx, { ...world, items }, gate, before, after, world.items)',
    ),
  );
/** 生成行的来源员工范围、联动写权与任职创建权；来源员工入口按钮（requireTransferButton）归在来源员工守卫之下。 */
function generatedGuards(chain: Evidence[], fn: 'saveRow' | 'removeRow'): Obligation[] {
  const source = transferSourceGuard(fn, ...chain);
  const record: Obligation = {
    perm: 'obj:TenantBase.EmploymentRecord:create',
    purpose: 'guard:transfer.source',
    inner: { role: 'required' },
    facts: ['object:object.* 动作', RECORD_CREATE_FACT],
    at: [
      ...chain,
      rowAt(fn, 'const ctx = await employment(tx, env)'),
      rowAt('employment', "action: 'object.create', resource: EMPLOYMENT_OBJECT, fields: []"),
    ],
  };
  return [
    withFacts(source, ['button:requireTransferButton'], TRANSFER_SOURCE_BUTTON(fn)),
    linkageGuard(fn, ...chain),
    record,
  ];
}

// ---- 读取（BE-10d，路由 12～15）---------------------------------------------------------------------------------
const READ = 'apps/api/src/modules/org-adjustment/read-routes.ts';
const DISC = 'apps/api/src/modules/org-adjustment/disclosure.ts';
const QUERIES = 'apps/api/src/modules/org-adjustment/queries.ts';
const readCall = (path: string, anchor: string): Evidence => ({
  role: 'call',
  unit: `${READ}#route:GET ${path}`,
  anchor,
});
const READ_OBJECT: Evidence[] = [{ role: 'const', unit: `${READ}#OBJECT`, anchor: 'ORG_ADJUSTMENT_OBJECT_CODE' }];
/** 路由 12：对象查看权（objectContext，无权 403）；主体组织按 OrganizationApproval 范围在 SQL 里先过滤再分页。 */
const LIST: Obligation[] = [
  {
    perm: `obj:${OBJ}:view`,
    facts: ['object:objectContext', `objectOp:${OBJ}:view`],
    need: { scope: 'list', predicate: 'orgAdjustment.subjectScope' },
    at: [
      readCall(BASE, "const ctx = await objectContext(c, deps, OBJECT, 'view')"),
      CONTEXT,
      ...READ_OBJECT,
      ...OBJECT_CONST.slice(1),
      {
        role: 'scope',
        unit: `${READ}#route:GET ${BASE}`,
        anchor: 'const scope = await resolveModuleScopeInTransaction(bound, ctx, tx, OBJECT)',
      },
      {
        role: 'scope',
        unit: `${QUERIES}#listAdjustments`,
        anchor: 'scopeSql(scope, { org: sql`a.approval_subject_org_id`, creator: sql`a.created_by` })',
      },
    ],
  },
];
const DISCLOSURE_ENTRY: Evidence = {
  role: 'impl',
  unit: `${DISC}#orgAdjustmentDisclosure`,
  anchor: 'await hrDisclosure(tx, bound, ctx, view)',
};
// F-476 P5：openDetail 提到审批共用的 frozen-read.ts（改名 openApprovalDetail），实现不变
const OPEN_DETAIL = 'apps/api/src/modules/approval/frozen-read.ts#openApprovalDetail';
const DISC_OBJECT: Evidence = { role: 'const', unit: `${DISC}#OBJECT`, anchor: 'ORG_ADJUSTMENT_OBJECT_CODE' };
const CAN_OPEN_CALL: Evidence = {
  role: 'impl',
  unit: `${DISC}#orgAdjustmentDisclosure`,
  anchor: 'const data = instance ? await openApprovalDetail(tx, bound, ctx, instance) : null;',
};
/**
 * 路由 13～15 共用 orgAdjustmentDisclosure：HR（对象查看权 + 主体组织在 OrganizationApproval 范围），或可打开最新审批实例
 * （发起人 / 参与人 / 范围内的实例管理员，同审批中心 assertCanOpen）；都不是 → 404，与不存在同文案。
 */
function reader(path: string, anchor: string): Obligation[] {
  const call = readCall(path, anchor);
  return [
    {
      perm: `obj:${OBJ}:view`,
      or: 'reader:hr',
      facts: ['object:object.* 动作', 'or:orgAdjustment.disclosure'],
      note: 'HR 路径：对象查看权为假时不拒绝，转去判审批实例；两条都不通过 404',
      at: [
        call,
        DISCLOSURE_ENTRY,
        {
          role: 'impl',
          unit: `${DISC}#hrDisclosure`,
          anchor: "const request = { ...ctx, action: 'object.view', resource: OBJECT, fields: [] }",
        },
        DISC_OBJECT,
        ...OBJECT_CONST.slice(1),
      ],
    },
    {
      perm: 'guard:orgAdjustment.disclosure',
      or: 'reader:hr',
      note: '主体组织在 OrganizationApproval 范围；范围外与不存在同为 404',
      at: [
        call,
        DISCLOSURE_ENTRY,
        {
          role: 'impl',
          unit: `${DISC}#hrDisclosure`,
          anchor:
            'if (!scopeAllows(main, { orgId: view.approvalSubjectOrgId, creatorId: view.createdBy })) return null',
        },
      ],
    },
    {
      perm: 'rel:orgAdjustment.approvalCanOpen',
      or: 'reader:approver',
      note: '审批人路径：字段 = 查看人所在节点 formFields ∩ 字段查看权（disclosedFieldNames）',
      at: [
        call,
        CAN_OPEN_CALL,
        {
          role: 'impl',
          unit: OPEN_DETAIL,
          anchor: 'return await readDetail(tx, command, instance.id, viewer, false)',
        },
        {
          role: 'impl',
          unit: 'apps/api/src/modules/approval/disclosure.ts#assertCanOpen',
          anchor: "throw new AppError('NOT_FOUND', '审批实例不存在')",
        },
      ],
    },
    ...(['adminTransfer', 'adminIntervene'] as const).map((code): Obligation => ({
      perm: `btn:TenantBase.ApprovalInstance#${code}@detail`,
      purpose: 'guard:orgAdjustment.approvalCanOpen',
      facts: ['button:buttonResource', 'button:object.button'],
      inner: { role: 'or', group: 'canOpen', alt: code },
      note: '范围内的实例管理员也能打开（assertCanOpen 的管理员分支），与审批中心详情同口径',
      at: [
        call,
        CAN_OPEN_CALL,
        {
          role: 'impl',
          unit: OPEN_DETAIL,
          anchor: "if (!(await bound.authorize({ ...ctx, action: 'object.button', resource }))) return null;",
        },
      ],
    })),
  ];
}
const READER_ANCHOR = 'await orgAdjustmentDisclosure(tx, deps, ctx, id)';

const POSITIONS = `${BASE}/:id/position-items`;
const POSITION_ROUTES = 'apps/api/src/modules/org-adjustment/position-routes.ts';
const POSITION_ITEMS = 'apps/api/src/modules/org-adjustment/position-items.ts';
const positionAnchor = (anchor: string): Evidence => unitAt(POSITION_ROUTES, 'positionCommand', anchor);
const positionWrite = (method: string, path: string, operation: string): Obligation[] => {
  const route: Evidence = {
    role: 'call',
    unit: `${POSITION_ROUTES}#route:${method} ${path}`,
    anchor: `positionCommand(c, deps, '${operation}')`,
  };
  const judge = positionAnchor('await authorizePosition(tx, deps, ctx, view, { before, after })');
  return [
    {
      perm: `obj:${OBJ}:update`,
      facts: ['object:objectContext', `objectOp:${OBJ}:update`, 'object:requireObjectWrite（对象写操作权）'],
      at: [
        route,
        positionAnchor("objectContext(c, deps, OBJECT, 'update', revision(c))"),
        CONTEXT,
        { role: 'const', unit: `${POSITION_ROUTES}#OBJECT`, anchor: 'ORG_ADJUSTMENT_OBJECT_CODE' },
        ...OBJECT_CONST.slice(1),
        judge,
        unitAt(POSITION_ITEMS, 'authorizePositionWrites', 'objectCode: POSITION'),
        HEAD_WRITE[1]!,
      ],
    },
    {
      perm: `btn:${OBJ}#EditAdjustOrgDetailBtn@detail`,
      facts: ['button:button()', 'button:buttonResource', 'button:object.button'],
      at: [
        route,
        positionAnchor('await button(deps, ctx, OBJECT, ...HEAD_BUTTONS.update)'),
        BUTTON,
        judge,
        ITEM_BUTTON,
      ],
    },
    {
      perm: 'guard:orgAdjustment.item',
      facts: ['guard:orgAdjustment.item'],
      at: [
        route,
        judge,
        unitAt(POSITION_ITEMS, 'positionButton', 'await authorizeItem(tx, deps, ctx,'),
        unitAt(
          POSITION_ITEMS,
          'positionAnchors',
          'await anchorsReachable(tx, deps, ctx, view, POSITION, lists.flat())',
        ),
        unitAt(POSITION_ITEMS, 'anchorsReachable', 'scopeAllows(scope, { orgId })'),
        SCOPES,
      ],
    },
  ];
};

// ---- 编制明细（BE-11e，路由 25～27）----------------------------------------------------------------------------
const ESTABLISHMENTS = `${BASE}/:id/establishment-items`;
const EST_ROUTES = 'apps/api/src/modules/org-adjustment/establishment-routes.ts';
const EST_ITEMS = 'apps/api/src/modules/org-adjustment/establishment-items.ts';
const estAnchor = (anchor: string): Evidence => unitAt(EST_ROUTES, 'establishmentCommand', anchor);
const establishmentWrite = (method: string, path: string, operation: string, code: string): Obligation[] => {
  const route: Evidence = {
    role: 'call',
    unit: `${EST_ROUTES}#route:${method} ${path}`,
    anchor: `establishmentCommand(c, deps, '${operation}')`,
  };
  const apply = estAnchor('applyEstablishment(tx, deps, { ...ctx, commandId }');
  const judge = unitAt(
    EST_ROUTES,
    'applyEstablishment',
    'await authorizeEstablishment(tx, deps, ctx, view, { before, after }, rowButton)',
  );
  return [
    {
      perm: `obj:${OBJ}:update`,
      facts: ['object:objectContext', `objectOp:${OBJ}:update`, 'object:requireObjectWrite（对象写操作权）'],
      at: [
        route,
        estAnchor("objectContext(c, deps, OBJECT, 'update', revision(c))"),
        CONTEXT,
        { role: 'const', unit: `${EST_ROUTES}#OBJECT`, anchor: 'ORG_ADJUSTMENT_OBJECT_CODE' },
        ...OBJECT_CONST.slice(1),
        apply,
        judge,
        unitAt(EST_ITEMS, 'authorizeEstablishment', 'objectCode: OBJECT'),
        HEAD_WRITE[1]!,
      ],
    },
    {
      perm: `btn:${DETAIL_OBJ}#${code}@list_row`,
      facts: ['button:button()', 'button:buttonResource', 'button:object.button'],
      at: [
        route,
        estAnchor('await button(deps, ctx, rowButton[0], rowButton[1], rowButton[2])'),
        BUTTON,
        apply,
        judge,
        ITEM_BUTTON,
      ],
    },
    {
      perm: 'guard:orgAdjustment.item',
      facts: ['guard:orgAdjustment.item'],
      at: [
        route,
        apply,
        judge,
        unitAt(EST_ITEMS, 'authorizeEstablishment', 'establishmentAnchors(tx, deps, ctx, view, [change])'),
        unitAt(POSITION_ITEMS, 'anchorsReachable', 'await authorizeItem(tx, deps, ctx,'),
        unitAt(POSITION_ITEMS, 'anchorsReachable', 'scopeAllows(scope, { orgId })'),
        SCOPES,
      ],
    },
  ];
};

export const ORG_ADJUSTMENT: RequiredTable = {
  [`POST ${ESTABLISHMENTS}`]: establishmentWrite('POST', ESTABLISHMENTS, 'add', 'AddOrgEstApprovalOfOrgApprovalDetail'),
  [`PATCH ${ESTABLISHMENTS}/:itemId`]: establishmentWrite(
    'PATCH',
    `${ESTABLISHMENTS}/:itemId`,
    'patch',
    'EditOrgEstApprovalOfOrgApprovalDetail',
  ),
  [`DELETE ${ESTABLISHMENTS}/:itemId`]: establishmentWrite(
    'DELETE',
    `${ESTABLISHMENTS}/:itemId`,
    'delete',
    'DelOrgEstApprovalOfOrgApprovalDetail',
  ),
  [`POST ${POSITIONS}`]: positionWrite('POST', POSITIONS, 'add'),
  [`PATCH ${POSITIONS}/:itemId`]: positionWrite('PATCH', `${POSITIONS}/:itemId`, 'patch'),
  [`DELETE ${POSITIONS}/:itemId`]: positionWrite('DELETE', `${POSITIONS}/:itemId`, 'delete'),
  [`POST ${BASE}`]: [
    op('POST', BASE, 'create', undefined, true),
    btn('POST', BASE, 'AddAdjustOrgApprovalBtn', 'list'),
    head('POST', BASE, 'before: (tx) => authorizeHead(tx, deps, ctx, head)', 'authorizeHead', false),
  ],
  [`PATCH ${BASE}/:id`]: [
    op('PATCH', `${BASE}/:id`, 'update', undefined, true),
    btn('PATCH', `${BASE}/:id`, 'EditAdjustOrgDetailBtn', 'detail'),
    head('PATCH', `${BASE}/:id`, 'authorizeHead(tx, deps, ctx, {'),
  ],
  [`POST ${BASE}/:id/void`]: [
    op('POST', `${BASE}/:id/void`, 'update'),
    btn('POST', `${BASE}/:id/void`, 'OrganizationApprovalDelete', 'list_row', 'authorizeHeadAction'),
    head('POST', `${BASE}/:id/void`, 'authorizeHeadAction(tx, deps, ctx, {', 'authorizeHeadAction'),
  ],
  [`POST ${BASE}/:id/check`]: [
    withFacts(
      op('POST', `${BASE}/:id/check`, 'update', "const ctx = await objectContext(c, deps, OBJECT, 'update')"),
      ['object:object.* 动作'],
      [],
    ),
    btn('POST', `${BASE}/:id/check`, 'EditAdjustOrgDetailBtn', 'detail', 'authorizeHeadAction'),
    head('POST', `${BASE}/:id/check`, 'authorizeHeadAction(tx, deps, ctx, {', 'authorizeHeadAction'),
    {
      perm: 'guard:employment.linkage',
      facts: ['guard:employment.linkage'],
      note:
        'DEC-178：整单校验复用职责转交内容判断（F-804），调用时不带操作人任职范围，这道复核只核下属属于本租户、' +
        '对范围恒放行；结果只给统一提示（DEC-1634），这里登记的是链路上存在这道复核，不是它拦得住谁',
      at: [
        call('POST', `${BASE}/:id/check`, 'await checkAdjustment(tx, ctx, stored, deps.clock())'),
        {
          role: 'impl',
          unit: 'apps/api/src/modules/org-adjustment/service.ts#checkAdjustment',
          anchor: 'return checkWorld(tx, await loadWorld(tx, ctx.tenantId, view, ctx), now)',
        },
        {
          role: 'impl',
          unit: 'apps/api/src/modules/org-adjustment/service.ts#checkWorld',
          anchor: 'await checkTransferItems(tx, world, now)',
        },
        {
          role: 'impl',
          unit: 'apps/api/src/modules/org-adjustment/transfer-check.ts#checkTransferItems',
          anchor: 'await transferContentIssues(tx, world, now, rows)',
        },
        {
          role: 'impl',
          unit: `${TRF}/linkage/validation.ts#requireReportingSubordinate`,
          anchor: 'await requireLinkedEmploymentRecord(tx, ctx, subordinateId, record.fields.departmentId, record.id)',
        },
      ],
    },
  ],
  [`POST ${BASE}/:id/submit`]: [
    withFacts(
      op('POST', `${BASE}/:id/submit`, 'update', undefined, ownerWrite('authorizeOwnerAction')),
      ['object:object.* 动作', 'object:requireObjectWrite（对象写操作权）'],
      SUBMIT_WRITE,
    ),
    withFacts(
      btn('POST', `${BASE}/:id/submit`, 'EditAdjustOrgDetailBtn', 'detail', 'authorizeOwnerAction'),
      ['button:requireTransferButton'],
      SUBMIT_BUTTON,
    ),
    head('POST', `${BASE}/:id/submit`, 'authorizeOwnerAction(tx, deps, ctx, {', 'authorizeOwnerAction'),
    {
      perm: 'guard:orgAdjustment.item',
      facts: ['guard:orgAdjustment.item'],
      note:
        '全部明细（含暂存行）涉及的组织按新建口径逐个在组织对象范围（§6.3 路由 10，before = null）；' +
        '组织对象字段写权（含停用的 enabled）与锚点随首提回执保存，重放用现权先判原范围再判原字段（DEC-1206）；' +
        '调动行逐行再走保存链',
      at: [
        call('POST', `${BASE}/:id/submit`, 'await authorizeSubmissionScope(tx, deps, ctx, stored)'),
        {
          role: 'impl',
          unit: `${SUBMISSION}#authorizeSubmissionScope`,
          anchor: 'await orgScopeAuthorizer(deps, ctx)(tx, orgIds);',
        },
        ORG_ROWS,
        call('POST', `${BASE}/:id/submit`, 'await authorizeSubmissionFields(tx, deps, ctx, orgScope)'),
        {
          role: 'impl',
          unit: `${SUBMISSION}#authorizeSubmissionFields`,
          anchor: 'await authorizeStoredOrgFields(tx, deps, ctx, items);',
        },
        {
          role: 'impl',
          unit: `${SUBMISSION}#authorizeStoredOrgFields`,
          anchor: "if (rows.some((row) => row.adjustType === 3)) keys.add('enabled');",
        },
        {
          role: 'impl',
          unit: `${SUBMISSION}#authorizeStoredOrgFields`,
          anchor: 'await authorizeOrgFields(tx, deps, ctx, operation, [...keys]);',
        },
        {
          role: 'impl',
          unit: `${AUTH}#authorizeOrgFields`,
          anchor: 'await requireObjectWrite(bound.authorize, ctx, write);',
        },
        call('POST', `${BASE}/:id/submit`, 'await rejudgeScope(tx, deps, ctx, view, orgBasis);'),
        unitAt(
          'apps/api/src/modules/org-adjustment/judged-basis.ts',
          'rejudgeScope',
          'await asAdjustmentMissing(() => orgScopeAuthorizer(deps, ctx)(tx, basis.anchors));',
        ),
        call('POST', `${BASE}/:id/submit`, 'await rejudgeWrites(tx, deps, ctx, orgBasis);'),
        unitAt(
          'apps/api/src/modules/org-adjustment/judged-basis.ts',
          'rejudgeWrites',
          'await requireObjectWrite(authorize, ctx, { objectCode: write.objectCode, ' +
            'operation: write.operation, payload });',
        ),
      ],
    },
    ...submitGuards,
  ],
  [`POST ${BASE}/:id/withdraw`]: [
    op('POST', `${BASE}/:id/withdraw`, 'update', undefined, ownerWrite('authorizeWithdraw')),
    {
      perm: 'guard:orgAdjustment.head',
      facts: ['guard:orgAdjustment.head'],
      note: '撤回没有按钮（§6.3 路由 11），authorizeWithdraw 只判主对象 update 与主体组织 + 调整范围',
      at: [
        call('POST', `${BASE}/:id/withdraw`, 'authorizeWithdraw(tx, deps, ctx, { subjectOrgId, rangeOrgIds })'),
        STORED,
        entry(
          'authorizeWithdraw',
          "await requireScopes(tx, bound, ctx, { ...owner, actor: 'applicant', operation: 'update' })",
        ),
        SCOPES,
      ],
    },
  ],
  [`POST ${ITEMS}`]: [
    op(
      'POST',
      ITEMS,
      'update',
      undefined,
      ITEM_ORG_WRITE(
        'POST',
        ITEMS,
        "await authorizeOrgFields(tx, deps, ctx, input.adjustType === 1 ? 'create' : 'update', Object.keys(input));",
      ),
    ),
    ...ENTRIES.map(([entry, object, code, level]) =>
      itemBtn(
        'POST',
        ITEMS,
        object,
        code,
        level,
        'await button(deps, ctx, entry.objectCode, entry.code, entry.level)',
        {
          or: `entry:${entry}`,
          at: [
            call('POST', ITEMS, 'await button(deps, ctx, entry.objectCode, entry.code, entry.level)'),
            { role: 'const', unit: ENTRY_FILE, anchor: `'${entry}': { objectCode:` },
            BUTTON,
            ...ITEM_GUARD,
            ITEM_BUTTON,
          ],
        },
      ),
    ),
    itemScope('POST', ITEMS),
    ...generatedGuards(GENERATED_ADD(ITEMS), 'saveRow'),
  ],
  [`PATCH ${ITEMS}/:itemId`]: [
    op(
      'PATCH',
      `${ITEMS}/:itemId`,
      'update',
      undefined,
      ITEM_ORG_WRITE(
        'PATCH',
        `${ITEMS}/:itemId`,
        "await authorizeOrgFields(tx, deps, ctx, row.adjustType === 1 ? 'create' : 'update', Object.keys(input));",
      ),
    ),
    ROW('EditOrgApprovalDetail')('PATCH', `${ITEMS}/:itemId`, 'await button(deps, ctx, ...ROW_EDIT)'),
    itemScope('PATCH', `${ITEMS}/:itemId`),
    ...generatedGuards(GENERATED_PATCH(`${ITEMS}/:itemId`), 'saveRow'),
  ],
  [`DELETE ${ITEMS}/:itemId`]: [
    withFacts(
      ITEM_OP('DELETE', `${ITEMS}/:itemId`),
      ['object:requireObjectWrite（对象写操作权）'],
      [...generatedRemove(`${ITEMS}/:itemId`), ...OBJECT_WRITE],
    ),
    ROW('DelteOrgApprovalDetail')('DELETE', `${ITEMS}/:itemId`, 'await button(deps, ctx, ...rowDelete)'),
    itemScope('DELETE', `${ITEMS}/:itemId`, 'return itemCommand('),
    ...generatedGuards(generatedRemove(`${ITEMS}/:itemId`), 'removeRow'),
  ],
  [`POST ${TRANSFERS}`]: [
    transferOp('POST', TRANSFERS),
    transferBtn('POST', TRANSFERS),
    transferScope('POST', TRANSFERS),
    ...transferGuards('POST', TRANSFERS),
  ],
  [`PATCH ${TRANSFERS}/:itemId`]: [
    transferOp('PATCH', `${TRANSFERS}/:itemId`),
    transferBtn('PATCH', `${TRANSFERS}/:itemId`),
    transferScope('PATCH', `${TRANSFERS}/:itemId`),
    ...transferGuards('PATCH', `${TRANSFERS}/:itemId`),
  ],
  [`DELETE ${TRANSFERS}/:itemId`]: [
    transferOp('DELETE', `${TRANSFERS}/:itemId`),
    transferBtn('DELETE', `${TRANSFERS}/:itemId`),
    transferScope('DELETE', `${TRANSFERS}/:itemId`),
    ...transferGuards('DELETE', `${TRANSFERS}/:itemId`),
    transferDeleteRecord(`${TRANSFERS}/:itemId`),
  ],
  [`POST ${BASE}/:id/items/:section/:itemId/rebase`]: [
    withFacts(ITEM_OP('POST', REBASE_ITEM), REBASE_OP_FACTS, [...REBASE_ITEM_CHAIN, ...OBJECT_WRITE]),
    // section = org 的按钮链只有明细对象 EditOrgApprovalDetail@list_row：组织行不走保存链，没有来源员工 / 联动证据（第 4 轮 P2-4）
    { ...ROW('EditOrgApprovalDetail')('POST', REBASE_ITEM, 'await button(deps, ctx, ...ROW_EDIT)'), or: 'section:org' },
    // section = transfer 的按钮链：rebaseTransferRoute 先判主对象 EditAdjustOrgDetailBtn@detail（第 3 轮 P2-4）
    {
      perm: `btn:${OBJ}#EditAdjustOrgDetailBtn@detail`,
      or: 'section:transfer',
      facts: ['button:button()', 'button:buttonResource', 'button:object.button', 'button:requireTransferButton'],
      at: [
        REBASE_ITEM_CHAIN[0]!,
        {
          role: 'impl',
          unit: `${TRANSFER_ROUTES}#rebaseTransferRoute`,
          anchor: 'await button(deps, ctx, OBJECT, ...HEAD_BUTTONS.update)',
        },
        BUTTON,
        ...REBASE_ITEM_CHAIN.slice(1),
        ITEM_BUTTON,
        ...TRANSFER_SOURCE_BUTTON('saveRow'),
      ],
    },
    itemScope('POST', REBASE_ITEM),
    // 来源员工与联动授权只在 section = transfer 分支（rebaseTransferRoute → gate.rejudge → saveRow）
    { ...transferSourceGuard('saveRow', ...REBASE_ITEM_CHAIN), or: 'section:transfer' },
    { ...linkageGuard('saveRow', ...REBASE_ITEM_CHAIN), or: 'section:transfer' },
    saveRecordCreate(...REBASE_ITEM_CHAIN),
  ],
  [`POST ${BASE}/:id/rebase`]: [
    withFacts(ITEM_OP('POST', REBASE_ALL), REBASE_OP_FACTS, [...REBASE_ALL_CHAIN, ...OBJECT_WRITE]),
    withFacts(
      itemBtn(
        'POST',
        REBASE_ALL,
        OBJ,
        'EditAdjustOrgDetailBtn',
        'detail',
        'await button(deps, ctx, OBJECT, code, level)',
      ),
      ['button:requireTransferButton'],
      [...REBASE_ALL_CHAIN, ...TRANSFER_SOURCE_BUTTON('saveRow')],
    ),
    itemScope('POST', REBASE_ALL),
    transferSourceGuard('saveRow', ...REBASE_ALL_CHAIN),
    linkageGuard('saveRow', ...REBASE_ALL_CHAIN),
    saveRecordCreate(...REBASE_ALL_CHAIN),
  ],
  [`GET ${BASE}`]: LIST,
  [`GET ${BASE}/:id`]: reader(`${BASE}/:id`, READER_ANCHOR),
  [`GET ${BASE}/:id/items/:section`]: reader(`${BASE}/:id/items/:section`, READER_ANCHOR),
  [`GET ${BASE}/:id/preview`]: reader(`${BASE}/:id/preview`, READER_ANCHOR),
  [`GET ${BASE}/:id/preview/export`]: reader(`${BASE}/:id/preview/export`, READER_ANCHOR),
};
