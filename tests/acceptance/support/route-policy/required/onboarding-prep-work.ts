import type { Evidence, Need, Obligation, RequiredTable } from './types.js';

const ROUTES = 'apps/api/src/modules/onboarding/preparation-work-routes.ts';
const ACCESS = 'apps/api/src/modules/onboarding/preparation-work-access.ts';
const VIEW = 'apps/api/src/modules/onboarding/preparation-work-view.ts';
const READ = 'apps/api/src/modules/onboarding/preparation-launch-read.ts';
const WORK = 'apps/api/src/modules/onboarding/preparation-work.ts';
const WRITEBACK = 'apps/api/src/modules/employment/entry-writeback.ts';
const EDIT = 'apps/api/src/modules/employment/record-edit.ts';
const FORWARD = 'apps/api/src/modules/employment/forward-update.ts';
const RECORD = 'TenantBase.EmploymentRecord';
const PREP = 'TenantBase.OnboardingPreparation';
const TARGET = 'onboarding.requirePreparationTarget';
const ASSIGNEE = 'onboarding.requirePreparationAssignee';
const BASE = '/api/tenant/onboarding';

const evidence = (role: Evidence['role'], file: string, name: string, anchor: string): Evidence => ({
  role,
  unit: `${file}#${name}`,
  anchor,
});
const objectFacts = ['object:object.* 动作'];
const writeFacts = ['object:requireObjectWrite（对象写操作权）'];
const buttonFacts = ['button:object.button', 'button:buttonResource'];
const entryScope: Need = { scope: 'guard', guard: TARGET };
const mineScope: Need = { scope: 'guard', guard: ASSIGNEE };

const entryScoped = [
  evidence(
    'scope',
    ACCESS,
    'requirePreparationTarget',
    'loadEmploymentBusiness(tx, ctx.tenantId, id, today, scope, access)',
  ),
  evidence(
    'scope',
    ACCESS,
    'requirePreparationTarget',
    'loadEmploymentBusiness(tx, ctx.tenantId, id, today, ownScope, access)',
  ),
];
const viewImpl = (object: 'EMPLOYMENT_OBJECT' | 'PREPARATION') =>
  evidence('impl', ACCESS, 'requireEntryView', `action: 'object.view', resource: ${object}`);
const viaTarget = evidence('call', ACCESS, 'requirePreparationTarget', 'await requireEntryView(tx, deps, ctx)');

function entryReads(at: readonly Evidence[]): Obligation[] {
  return [
    {
      perm: `obj:${RECORD}:view`,
      need: entryScope,
      facts: [...objectFacts, `objectOp:${RECORD}:view`],
      at: [...at, viaTarget, viewImpl('EMPLOYMENT_OBJECT'), ...entryScoped],
    },
    {
      perm: `obj:${PREP}:view`,
      need: entryScope,
      facts: [...objectFacts, `objectOp:${PREP}:view`],
      at: [...at, viaTarget, viewImpl('PREPARATION'), ...entryScoped],
    },
    { perm: `guard:${TARGET}`, at: [...at, ...entryScoped] },
  ];
}

/** 入职详情读取附带发起 / 催办按钮的可用性（披露，不作准入）：与写入口同一套按钮权校验。 */
function entryActions(at: readonly Evidence[]): Obligation[] {
  const via = evidence('call', ROUTES, 'readEntry', 'await entryPreparationActions(tx, deps, ctx, id, pending)');
  const viaWrite = evidence(
    'call',
    ACCESS,
    'entryPreparationActions',
    "requirePreparationTarget(tx, deps, ctx, id, 'write', false)",
  );
  const actionImpl = [
    evidence(
      'impl',
      ACCESS,
      'requirePreparationEntryWrite',
      "await requireObjectWrite(authorize, ctx, { objectCode, operation: 'update', payload: {} })",
    ),
  ];
  // 与写入口同判定：任职记录、准备事项两个对象的更新权，加上双对象写范围（不加锁）
  const head = [
    ...[RECORD, PREP].map((object) => ({
      perm: `obj:${object}:update`,
      purpose: 'disclosure:availableActions' as const,
      need: entryScope,
      facts: [],
      at: [...at, via, ...actionImpl, viaWrite, ...entryScoped],
    })),
    {
      perm: `guard:${TARGET}`,
      purpose: 'disclosure:availableActions' as const,
      need: entryScope,
      at: [...at, via, viaWrite, ...entryScoped],
    },
  ];
  const buttons = (['PreparationStart', 'PreparationRemind'] as const).map((code) => ({
    perm: `btn:${RECORD}#BE16.${code}@detail`,
    purpose: 'disclosure:availableActions' as const,
    need: entryScope,
    facts: buttonFacts,
    at: [
      ...at,
      via,
      evidence(
        'impl',
        ACCESS,
        'entryPreparationActions',
        `start: await allowed(() => requirePreparationEntryWrite(tx, deps, ctx, 'start'))`,
      ),
      evidence(
        'impl',
        ACCESS,
        'requirePreparationEntryWrite',
        "action: 'object.button',\n    resource: buttonResource(button.object, button.code, button.level)",
      ),
      evidence('const', ACCESS, 'PREPARATION_BUTTONS', `'BE16.${code}'`),
      ...entryScoped,
    ],
  }));
  return [...head, ...buttons];
}

function entryWrite(path: string, code: 'PreparationStart' | 'PreparationRemind'): Obligation[] {
  const at = [
    evidence(
      'call',
      ROUTES,
      `route:POST ${path}`,
      `entryCommand(c, deps, '${path.endsWith('start') ? 'start' : 'remind'}')`,
    ),
    evidence('call', ROUTES, 'entryCommand', 'await requirePreparationEntryWrite(tx, deps, ctx, action)'),
    evidence('call', ROUTES, 'entryCommand', "target = await requirePreparationTarget(tx, deps, ctx, id, 'write')"),
  ];
  const write = evidence(
    'impl',
    ACCESS,
    'requirePreparationEntryWrite',
    "await requireObjectWrite(authorize, ctx, { objectCode, operation: 'update', payload: {} })",
  );
  const viaEntryWrite = evidence(
    'call',
    ACCESS,
    'requirePreparationEntryWrite',
    'await requireEntryView(tx, deps, ctx)',
  );
  const reads = entryReads(at).map((ob) => ({ ...ob, at: [...ob.at, viaEntryWrite] }));
  return [
    ...reads,
    ...[RECORD, PREP].map((object) => ({
      perm: `obj:${object}:update`,
      need: entryScope,
      facts: writeFacts,
      at: [...at, write, ...entryScoped],
    })),
    {
      perm: `btn:${RECORD}#BE16.${code}@detail`,
      facts: buttonFacts,
      at: [
        ...at,
        evidence(
          'impl',
          ACCESS,
          'requirePreparationEntryWrite',
          "action: 'object.button',\n    resource: buttonResource(button.object, button.code, button.level)",
        ),
        evidence('const', ACCESS, 'PREPARATION_BUTTONS', `'BE16.${code}'`),
      ],
    },
  ];
}

const readEntryAt = [
  evidence('call', ROUTES, `route:GET /entries/:businessId/preparations`, 'readEntry(c, deps)'),
  evidence('call', ROUTES, 'readEntry', "await requirePreparationTarget(tx, deps, ctx, id, 'read')"),
];

function mineRead(path: string, call: string): Obligation[] {
  const at = [
    evidence('call', ROUTES, `route:GET ${path}`, call),
    evidence('call', ROUTES, 'readMine', 'await requirePreparationView(tx, deps, ctx)'),
    evidence('impl', ACCESS, 'requirePreparationView', "action: 'object.view', resource: PREPARATION"),
  ];
  const assignee = evidence(
    'call',
    ROUTES,
    'readMine',
    'const rows = await listMyPreparations(tx, ctx.tenantId, ctx.userId, page, taskId)',
  );
  return [
    {
      perm: `obj:${PREP}:view`,
      need: mineScope,
      facts: [...objectFacts, `objectOp:${PREP}:view`],
      at: [...at, assignee, evidence('scope', READ, 'listMyPreparations', 'AND a.user_id=')],
    },
    {
      perm: `guard:${ASSIGNEE}`,
      at: [...at, assignee, evidence('scope', READ, 'listMyPreparations', 'AND a.user_id=')],
    },
    ...mineActions(at),
  ];
}

/** 本人待办读取附带办理 / 批量办理按钮的可用性（披露，不作准入）：与办理写入口同一套按钮权校验。 */
function mineActions(at: readonly Evidence[]): Obligation[] {
  const via = evidence('call', ROUTES, 'readMine', 'await myPreparationActions(tx, deps, ctx)');
  const buttons = (
    [
      ['PreparationComplete', 'detail', 'complete'],
      ['PreparationCompleteBatch', 'list', 'completeBatch'],
    ] as const
  ).map(([code, level, action]) => ({
    perm: `btn:${PREP}#BE16.${code}@${level}`,
    purpose: 'disclosure:availableActions' as const,
    need: mineScope,
    facts: buttonFacts,
    at: [
      ...at,
      via,
      evidence('impl', ACCESS, 'myPreparationActions', `actions.push('${action}')`),
      evidence(
        'impl',
        ACCESS,
        'requirePreparationHandler',
        "action: 'object.button',\n    resource: buttonResource(button.object, button.code, button.level)",
      ),
      evidence('const', ACCESS, 'PREPARATION_BUTTONS', `'BE16.${code}'`),
      evidence('scope', READ, 'listMyPreparations', 'AND a.user_id='),
    ],
  }));
  const scoped = evidence('scope', READ, 'listMyPreparations', 'AND a.user_id=');
  const head = [
    {
      perm: `obj:${PREP}:update`,
      purpose: 'disclosure:availableActions' as const,
      need: mineScope,
      facts: [],
      at: [
        ...at,
        via,
        evidence('impl', ACCESS, 'requirePreparationHandler', "objectCode: PREPARATION,\n    operation: 'update',"),
        scoped,
      ],
    },
    {
      perm: `guard:${ASSIGNEE}`,
      purpose: 'disclosure:availableActions' as const,
      need: mineScope,
      at: [...at, via, scoped],
    },
  ];
  return [...head, ...buttons];
}

function mineWrite(path: string, action: 'complete' | 'batch', code: string): Obligation[] {
  const level = action === 'batch' ? 'list' : 'detail';
  const handler = action === 'batch' ? 'completeBatch(c, deps)' : 'completeOne(c, deps)';
  const fn = action === 'batch' ? 'completeBatch' : 'completeOne';
  // 批量办理的权限校验经钩子传入，逐项事务内的受托人上下文叫 actor（preparation-batch.ts）
  const actor = action === 'batch' ? 'actor' : 'ctx';
  const at = [
    evidence('call', ROUTES, `route:POST ${path}`, handler),
    evidence('call', ROUTES, fn, `requirePreparationHandler(tx, deps, ${actor}, '${action}', input.values)`),
  ];
  const locate = evidence('scope', WORK, 'locate', 'AND a.user_id=');
  const completeCall = evidence('call', ROUTES, fn, 'completePreparation(');
  const scoped = [completeCall, evidence('call', WORK, 'completePreparation', 'await locate(tx, ctx, taskId)'), locate];
  return [
    {
      perm: `obj:${PREP}:view`,
      need: mineScope,
      facts: [...objectFacts, `objectOp:${PREP}:view`],
      at: [
        ...at,
        evidence('impl', ACCESS, 'requirePreparationHandler', "action: 'object.view', resource: PREPARATION"),
        ...scoped,
      ],
    },
    {
      perm: `obj:${PREP}:update`,
      need: mineScope,
      facts: writeFacts,
      at: [
        ...at,
        evidence('impl', ACCESS, 'requirePreparationHandler', "objectCode: PREPARATION,\n    operation: 'update',"),
        ...scoped,
      ],
    },
    {
      perm: `btn:${PREP}#BE16.${code}@${level}`,
      facts: buttonFacts,
      at: [
        ...at,
        evidence(
          'impl',
          ACCESS,
          'requirePreparationHandler',
          "action: 'object.button',\n    resource: buttonResource(button.object, button.code, button.level)",
        ),
        evidence('const', ACCESS, 'PREPARATION_BUTTONS', `'BE16.${code}'`),
        ...scoped,
      ],
    },
    { perm: `guard:${ASSIGNEE}`, at: [...at, ...scoped] },
    linkage(at, completeCall),
  ];
}

/**
 * 工号回写走任职编辑（forwardUpdate:false 不联动后续记录），但编辑链静态上仍含联动范围复核（DEC-178）；
 * 登记为已审定的守卫，运行时不触发，改成向后联动时仍按联动范围拒绝。
 */
function linkage(at: readonly Evidence[], completeCall: Evidence): Obligation {
  const via = (file: string, name: string, anchor: string) => evidence('impl', file, name, anchor);
  return {
    perm: 'guard:employment.linkage',
    facts: ['guard:employment.linkage'],
    note: '工号回写调用任职编辑并关闭向后联动；联动范围复核（DEC-178）仅在联动开启时执行',
    at: [
      ...at,
      completeCall,
      via(WORK, 'completePreparation', 'const result = await writeBack(tx, bizCtx, locked, at.businessId, values)'),
      via(WORK, 'writeBack', 'await assignEmployeeCode(tx, ctx, businessId,'),
      via(WRITEBACK, 'assignEmployeeCode', 'await editEmploymentRecord(tx, ctx, recordId,'),
      via(EDIT, 'editEmploymentRecord', 'await forwardUpdateEmployment(tx, ctx, {'),
      via(FORWARD, 'forwardUpdateEmployment', 'if (changes.length) await linked(target.values.fields.departmentId);'),
    ],
  };
}

export const ONBOARDING_PREP_WORK: RequiredTable = {
  [`GET ${BASE}/entries/:businessId/preparations`]: [
    ...entryReads(readEntryAt).map((ob) => ({
      ...ob,
      at: [
        ...ob.at,
        evidence('call', ROUTES, 'readEntry', 'await listEntryPreparations(tx, deps, ctx, stage.id, actions)'),
        evidence('impl', VIEW, 'listEntryPreparations', 'getModuleViewableFieldsInTransaction'),
      ],
    })),
    ...entryActions(readEntryAt),
  ],
  [`POST ${BASE}/entries/:businessId/preparations/start`]: entryWrite(
    '/entries/:businessId/preparations/start',
    'PreparationStart',
  ),
  [`POST ${BASE}/entries/:businessId/preparations/remind`]: entryWrite(
    '/entries/:businessId/preparations/remind',
    'PreparationRemind',
  ),
  [`GET ${BASE}/my/preparations`]: mineRead('/my/preparations', 'readMine(c, deps)'),
  [`GET ${BASE}/my/preparations/:id`]: mineRead('/my/preparations/:id', 'readMine(c, deps)'),
  [`POST ${BASE}/my/preparations/:id/complete`]: mineWrite(
    '/my/preparations/:id/complete',
    'complete',
    'PreparationComplete',
  ),
  [`POST ${BASE}/my/preparations/complete-batch`]: mineWrite(
    '/my/preparations/complete-batch',
    'batch',
    'PreparationCompleteBatch',
  ),
};
