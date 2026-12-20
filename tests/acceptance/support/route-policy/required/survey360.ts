/**
 * 必需项表：360 度评估管理端（modules/survey360/*.ts，挂在 /api/tenant/survey360 子应用）与作答 / 确认链接
 * （answering.ts，挂在 /api/survey360/link）。管理端每个路由经 context.read / write → routeNeed：objectContext
 * （对象.操作）+ 按钮（显式按钮，或对象目录里与操作同名的按钮，buttonOf），命令事务内 requireNeed 按同一对象 / 按钮
 * 重验；资源守卫（options.guard）、载荷引用（refs）、隐式写入的人员（also → routeNeed）、命令前员工信息查看权
 * （preflight → routeEmployeeScope）逐个绑判定处。链接入口不经成员中间件，令牌在每个处理函数里解析（linkTenant + resolve）。
 */
import { type Binding, bound, list, NONE, point, SCOPE_AT, withNeeds } from './scopes.js';
import type { Evidence, Inner, Obligation, Purpose, RequiredTable } from './types.js';

const S = 'apps/api/src/modules/survey360';
const CONTEXT = `${S}/context.ts`;
const CATALOG = 'packages/domain/src/survey360/catalog.ts';
const BASE = '/api/tenant/survey360';
const EMPLOYEE = 'TenantBase.EmployeeInformation';

type Key = 'activity' | 'relation' | 'result' | 'answer' | 'questionnaire' | 'person' | 'settings';
type Operation = 'view' | 'create' | 'update' | 'delete';
const NAMES: Readonly<Record<Key, string>> = {
  activity: 'Activity',
  relation: 'Relation',
  result: 'Result',
  answer: 'Answer',
  questionnaire: 'Questionnaire',
  person: 'Person',
  settings: 'Settings',
};
const code = (key: Key) => `Survey360.${NAMES[key]}`;
const call = (unit: string, anchor: string): Evidence => ({ role: 'call', unit, anchor });
const objectConst = (key: Key): Evidence => ({
  role: 'const',
  unit: `${CATALOG}#SURVEY360_OBJECTS>${key}`,
  anchor: `object( '${NAMES[key]}'`,
});

const ROUTE_NEED: Evidence = {
  role: 'impl',
  unit: `${CONTEXT}#routeNeed`,
  anchor: "const ctx = await objectContext(c, deps, code, need.operation ?? 'view')",
};
const ROUTE_BUTTON: Evidence[] = [
  {
    role: 'impl',
    unit: `${CONTEXT}#routeNeed`,
    anchor: 'if (buttonCode) await button(deps, ctx, code, buttonCode, levelOf(need.object, buttonCode))',
  },
  {
    role: 'impl',
    unit: `${CONTEXT}#buttonOf`,
    anchor: 'return buttons.some((b) => b.code === operation) ? operation : undefined',
  },
];
const IN_TRANSACTION: Evidence = {
  role: 'impl',
  unit: `${CONTEXT}#requireNeed`,
  anchor: 'if (!(await can(tx, deps, tenant, need.object, need.operation, buttonOf(need))))',
};
const READ: Evidence = {
  role: 'impl',
  unit: `${CONTEXT}#read`,
  anchor: 'const route = await routeNeed(c, deps, need)',
};
const WRITE: Evidence = {
  role: 'impl',
  unit: `${CONTEXT}#write`,
  anchor: 'const route = await routeNeed(c, deps, options.need)',
};
/** 按钮在对象目录里的登记（层级取自这里，levelOf）。 */
const CRUD_BUTTONS: Readonly<Record<string, string>> = {
  create: "button('create', 'list', 'create')",
  update: "button('update', 'detail', 'update')",
  delete: "button('delete', 'detail', 'delete')",
};
const BUTTON_ANCHORS: Readonly<Record<string, string>> = {
  enable: "button('enable', 'detail', 'update')",
  disable: "button('disable', 'detail', 'update')",
  import: "button('import', 'list', 'create')",
  autoAdd: "button('autoAdd', 'list', 'create')",
  invite: "button('invite', 'list', 'update')",
  sync: "button(SURVEY360_BUTTONS.sync, 'list')",
  finePermission: "button(SURVEY360_BUTTONS.finePermission, 'list', 'update')",
  editOthers: "button(SURVEY360_BUTTONS.editOthers, 'detail', 'update')",
  block: "button('block', 'detail', 'update')",
  reanswer: "button('reanswer', 'detail', 'update')",
  generateReport: "button('generateReport', 'list', 'update')",
  forwardReport: "button('forwardReport', 'list', 'update')",
};
function buttonConst(key: Key, button: string): Evidence {
  // 活动 / 评价关系 / 套卷的增删改按钮来自公共 crud 常量；人员与设置在各自对象里逐个登记
  if (CRUD_BUTTONS[button] && ['activity', 'relation', 'questionnaire'].includes(key)) {
    return { role: 'const', unit: `${CATALOG}#crud`, anchor: CRUD_BUTTONS[button]! };
  }
  return {
    role: 'const',
    unit: `${CATALOG}#SURVEY360_OBJECTS>${key}`,
    anchor: BUTTON_ANCHORS[button] ?? CRUD_BUTTONS[button]!,
  };
}
const LEVELS: Readonly<Record<string, string>> = {
  create: 'list',
  update: 'detail',
  delete: 'detail',
  enable: 'detail',
  disable: 'detail',
  import: 'list',
  autoAdd: 'list',
  invite: 'list',
  sync: 'list',
  finePermission: 'list',
  editOthers: 'detail',
  block: 'detail',
  reanswer: 'detail',
  generateReport: 'list',
  forwardReport: 'list',
};

interface Route {
  readonly file: string;
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly path: string;
  readonly key: Key;
  readonly operation?: Operation;
  /** 显式按钮或与操作同名的按钮；查看不要按钮。 */
  readonly button?: string;
  /** 路由处理函数里的 need 原文（read / write 的入参）。 */
  readonly need: string;
  /** need 是文件内常量（VIEW / SYNC / EDIT）时的登记。 */
  readonly needConst?: Evidence;
  /** 探测器取不到对象.操作事实（need 是内联字面量且不是标准写法）时为 false。 */
  readonly opFact?: boolean;
  /** POST 的只读接口（read()，如转发预览）：不经 write / 命令事务。 */
  readonly readOnly?: boolean;
  readonly extra?: (entry: Evidence) => Obligation[];
  /** 范围绑定（B-03）：含多个承载节点的备选里 obj: 准入义务按权限键登记 need。 */
  readonly needs?: Readonly<Record<string, Binding>>;
}

const unitOf = (r: Pick<Route, 'file' | 'method' | 'path'>) => `${S}/${r.file}#route:${r.method} ${r.path}`;

function obligations(r: Route): Obligation[] {
  const operation = r.operation ?? 'view';
  const entry = call(unitOf(r), r.need);
  const write = !r.readOnly && (operation !== 'view' || r.method !== 'GET');
  const common = [entry, ...(r.needConst ? [r.needConst] : []), write ? WRITE : READ];
  const out: Obligation[] = [
    {
      perm: `obj:${code(r.key)}:${operation}`,
      facts: [
        'object:survey360 read/write(need)',
        ...(r.opFact === false ? [] : [`objectOp:${code(r.key)}:${operation}`]),
      ],
      at: [...common, ROUTE_NEED, ...(write ? [IN_TRANSACTION] : []), objectConst(r.key)],
    },
  ];
  if (r.button) {
    out.push({
      perm: `btn:${code(r.key)}#${r.button}@${LEVELS[r.button]}`,
      facts: ['button:survey360 need button'],
      at: [...common, ...ROUTE_BUTTON, ...(write ? [IN_TRANSACTION] : []), buttonConst(r.key, r.button)],
    });
  }
  const activity = r.path.startsWith('/activities/:id')
    ? activityScope(entry, activityCall(r), write ? 'write' : 'read')
    : [];
  const all = [...out, ...(r.extra?.(entry) ?? []), ...activity];
  return r.needs ? withNeeds(all, r.needs) : all;
}

// ---- 守卫 ---------------------------------------------------------------------------------------------------------
const OPTION_GUARD: Evidence = { role: 'impl', unit: `${CONTEXT}#write`, anchor: 'await options.guard?.(tx, admin)' };
const OPTION_REFS: Evidence = {
  role: 'impl',
  unit: `${CONTEXT}#write`,
  anchor: 'if (refs) await withTenant(deps.db, tenant.tenantId, (tx) => refs(tx, admin, input))',
};
const OPTION_PREFLIGHT: Evidence = {
  role: 'impl',
  unit: `${CONTEXT}#write`,
  anchor: 'await options.preflight?.(admin)',
};
const REQUIRE_ACTIVITY: Evidence = {
  role: 'impl',
  unit: `${S}/access.ts#requireActivity`,
  anchor: "if (!row) fail('NOT_FOUND', '活动不存在')",
};

const VISIBLE_OBJECT: Evidence = {
  role: 'impl',
  unit: `${S}/access.ts#requireVisibleObject`,
  anchor: "fail('NOT_FOUND', '评价对象不存在')",
};
const GUARDED: Evidence = {
  role: 'impl',
  unit: `${S}/activities.ts#guarded`,
  anchor: 'void (await requireActivity(tx, admin, id))',
};
const OBJECT_GUARD: Evidence = {
  role: 'impl',
  unit: `${S}/relations.ts#objectGuard`,
  anchor: 'await requireVisibleObject(tx, admin, id, objectId, false, removed)',
};
const resource = (entry: Evidence, anchor: string, impls: readonly Evidence[]): Obligation => ({
  perm: 'guard:survey360.resourceGuard',
  at: [{ ...entry, anchor }, OPTION_GUARD, ...impls],
});
const activityGuard = (entry: Evidence) => resource(entry, 'guard: guarded(id)', [GUARDED, REQUIRE_ACTIVITY]);
const objectGuard = (entry: Evidence, anchor = 'guard: objectGuard(id, objectId)') =>
  resource(entry, anchor, [OBJECT_GUARD, REQUIRE_ACTIVITY, VISIBLE_OBJECT]);
/** 创建人本人直接放行，非创建人才判 editOthers（editableBy：row.createdBy === admin.userId 即 return）。 */
const NOT_CREATOR: Inner = { role: 'when', condition: 'questionnaire.notCreatedBySelf' };
/** 改 / 删他人创建的套卷：本人创建，或持 editOthers 按钮（守卫内部义务）。 */
function editableBy(entry: Evidence, anchor: string): Obligation[] {
  const impl: Evidence = {
    role: 'impl',
    unit: `${S}/questionnaires.ts#editableBy`,
    anchor: "if (!(await can(tx, deps, tenant, 'questionnaire', 'update', BUTTONS.editOthers)))",
  };
  return [
    resource(entry, anchor, [impl]),
    {
      perm: `btn:${code('questionnaire')}#editOthers@detail`,
      purpose: 'guard:survey360.resourceGuard',
      inner: NOT_CREATOR,
      note: '本人创建的套卷不要求该按钮',
      at: [{ ...entry, anchor }, impl, buttonConst('questionnaire', 'editOthers')],
    },
    {
      perm: `obj:${code('questionnaire')}:update`,
      purpose: 'guard:survey360.resourceGuard',
      inner: NOT_CREATOR,
      note: 'editOthers 按 can(questionnaire, update, editOthers) 判定：数据操作与按钮同时要求',
      at: [{ ...entry, anchor }, impl],
    },
  ];
}
const refs = (entry: Evidence, anchor: string, impl: Evidence): Obligation => ({
  perm: 'guard:survey360.payloadRefs',
  at: [{ ...entry, anchor }, OPTION_REFS, impl],
});
const PERSON_REFS: Evidence = {
  role: 'impl',
  unit: `${S}/relations.ts#personRefs`,
  anchor: 'void (await referencedPerson(tx, admin, ref))',
};
const REQUIRE_SUPERIOR: Evidence = { role: 'impl', unit: `${S}/people.ts#requireSuperior`, anchor: 'if (id === self)' };
/** 录入 person 才隐式新建人员（personAlso：ref.person 为空则无 also）。 */
const PAYLOAD_PERSON = (): Inner => ({ role: 'when', condition: 'payload.person' });
/** 导入：新建始终判；选择“同步”时只新建，不同步才另判更新（importAlso）。 */
const IMPORT_INNER = (operation: 'create' | 'update'): Inner =>
  operation === 'create' ? { role: 'required' } : { role: 'when', condition: 'import.notSync' };
/** 隐式写入的 360 人员：also → routeFields → routeNeed（人员的数据操作 + 同名按钮 + 字段），命令事务内 requireNeed 重验。 */
function also(
  entry: Evidence,
  anchor: string,
  operations: readonly ('create' | 'update')[],
  inner: (operation: 'create' | 'update') => Inner,
  impl?: Evidence,
) {
  const routeFields: Evidence = {
    role: 'impl',
    unit: `${CONTEXT}#routeFields`,
    anchor: 'const ctx = await routeNeed(c, deps, extra.need)',
  };
  const inTx: Evidence = {
    role: 'impl',
    unit: `${CONTEXT}#write`,
    anchor: 'for (const extra of also) await requireNeed(tx, deps, tenant, extra.need)',
  };
  const at = [{ ...entry, anchor }, ...(impl ? [impl] : []), routeFields, inTx];
  return [
    { perm: 'guard:survey360.alsoObjects', at },
    ...operations.flatMap((operation): Obligation[] => [
      {
        perm: `obj:${code('person')}:${operation}`,
        purpose: 'guard:survey360.alsoObjects',
        inner: inner(operation),
        at: [...at, ROUTE_NEED, objectConst('person')],
      },
      {
        perm: `btn:${code('person')}#${operation}@${LEVELS[operation]}`,
        purpose: 'guard:survey360.alsoObjects',
        inner: inner(operation),
        at: [...at, ...ROUTE_BUTTON, buttonConst('person', operation)],
      },
    ]),
  ];
}
const PERSON_ALSO: Evidence = {
  role: 'impl',
  unit: `${S}/relations.ts#personAlso`,
  anchor: "ref.person ? [{ need: { object: 'person', operation: 'create' }, fields: Object.keys(ref.person) }] : []",
};
const IMPORT_ALSO: Evidence = {
  role: 'impl',
  unit: `${S}/relations.ts#importAlso`,
  anchor: "{ need: { object: 'person', operation: 'update' }, fields: fields.filter((f) => f !== 'email') }",
};
const preflight = (entry: Evidence, anchor: string): Obligation => ({
  perm: 'guard:survey360.preflight',
  at: [{ ...entry, anchor }, OPTION_PREFLIGHT],
});
const UNRESTRICTED_IMPL: Evidence = {
  role: 'impl',
  unit: `${S}/people.ts#requireUnrestricted`,
  anchor: "fail('FORBIDDEN', '开启精细化权限后，同步冲突与关联日志只由系统管理员处理', 'FINE_PERMISSION_RESTRICTED')",
};
const unrestricted = (entry: Evidence, anchor: string): Obligation => ({
  perm: 'guard:survey360.unrestricted',
  facts: ['guard:survey360.unrestricted'],
  at: [{ ...entry, anchor }, UNRESTRICTED_IMPL],
});

// ---- allActivities（F-073）：按实际用途分别登记，不整体 optional ------------------------------------------------------
// 全允许探测在每个经 loadAdmin 的 read() / write() 路由上问到两个授权请求：Activity 查看权 + 全部活动按钮 viewAll
// （context.ts allActivitiesOf → can，先判查看权、通过才判按钮）。它决定 admin.allActivities / admin.people：
// 活动可见、人员可见、受限管理员的 403、列表与同步结果的范围广度。
const VIEW_ALL = 'btn:Survey360.Activity#viewAll@list';
const LOAD_ADMIN: Readonly<Record<'read' | 'write', Evidence>> = {
  read: {
    role: 'impl',
    unit: `${CONTEXT}#read`,
    anchor: 'const admin = await loadAdmin(tx, deps, tenant, people, adminMode);',
  },
  write: {
    role: 'impl',
    unit: `${CONTEXT}#write`,
    anchor: 'const admin = await loadAdmin(tx, deps, tenant, people, options.admin);',
  },
};
const ALL_ACTIVITIES_CHAIN: Evidence[] = [
  {
    role: 'impl',
    unit: `${CONTEXT}#allActivitiesOf`,
    anchor: "return can(tx, deps, tenant, 'activity', 'view', BUTTONS.allActivities);",
  },
  {
    role: 'impl',
    unit: `${CONTEXT}#loadAdmin`,
    anchor: 'const allActivities = await allActivitiesOf(tx, deps, tenant);',
  },
];
const CAN_VIEW: Evidence = {
  role: 'impl',
  unit: `${CONTEXT}#can`,
  anchor:
    'if (!(await authorize({ ...tenant, action: `object.${operation}`, resource: code, fields: [] }))) return false;',
};
const CAN_BUTTON: Evidence = {
  role: 'impl',
  unit: `${CONTEXT}#can`,
  anchor: "return authorize({ ...tenant, action: 'object.button', resource });",
};
const VIEW_ALL_CONST: Evidence[] = [
  { role: 'const', unit: `${CATALOG}#SURVEY360_BUTTONS`, anchor: "allActivities: 'viewAll'" },
  {
    role: 'const',
    unit: `${CATALOG}#SURVEY360_OBJECTS>activity`,
    anchor: "button(SURVEY360_BUTTONS.allActivities, 'list')",
  },
];
const FINE_OFF: Evidence = {
  role: 'impl',
  unit: `${CONTEXT}#loadAdmin`,
  anchor:
    'if (allActivities || !(await finePermission(tx))) return { userId: tenant.userId, allActivities, people: null };',
};
/** 人员数据范围为全部（scope.all）同样让 admin.people 为 null：内部“或”的第三支，数据态（#178 第 2 轮 P2-1）。 */
const PEOPLE_ALL: Evidence = {
  role: 'impl',
  unit: `${CONTEXT}#loadAdmin`,
  anchor: 'return { userId: tenant.userId, allActivities, people: scope.all ? null : scope };',
};

/** allActivities 的两个授权请求，按给定用途登记（守卫内部备选 / 披露）。 */
function allActivitiesPerms(
  purpose: Purpose,
  entry: Evidence,
  load: 'read' | 'write',
  extra: Pick<Obligation, 'inner' | 'need'>,
  effect: readonly Evidence[] = [],
): Obligation[] {
  const base = [entry, LOAD_ADMIN[load], ...ALL_ACTIVITIES_CHAIN, ...effect];
  return [
    { perm: `obj:${code('activity')}:view`, purpose, ...extra, at: [...base, CAN_VIEW, objectConst('activity')] },
    { perm: VIEW_ALL, purpose, ...extra, at: [...base, CAN_BUTTON, ...VIEW_ALL_CONST] },
  ];
}

/** 活动可见 = allActivities 或 本人创建 / 被授权（access.ts requireActivity，不可见 404）。 */
const ACTIVITY_VISIBLE: Evidence = {
  role: 'impl',
  unit: `${S}/access.ts#activityVisibleSql`,
  anchor: 'if (admin.allActivities) return sql`true`;',
};
function activityScope(entry: Evidence, call: Evidence, load: 'read' | 'write'): Obligation[] {
  return [
    { perm: 'guard:survey360.activityScope', at: [call, REQUIRE_ACTIVITY, ACTIVITY_VISIBLE] },
    ...allActivitiesPerms(
      'guard:survey360.activityScope',
      entry,
      load,
      { inner: { role: 'or', group: 'activityVisible', alt: 'allActivities' } },
      [ACTIVITY_VISIBLE],
    ),
  ];
}
/** 路由处理函数里调 requireActivity 的位置：命令入口（写）/ 读取回调（读）；报告生成与转发经 reports.ts 的共用 command。 */
/**
 * F-060：报告详情 / 报告 PDF 下载共用 registerReportViewRoutes 的 detail，报表 / 报表 PNG 下载共用 scoreTables，
 * requireActivity 在这两个函数里调用（不在路由处理函数里）。
 */
const REPORT_DETAIL: Evidence = {
  role: 'call',
  unit: `${S}/reports.ts#registerReportViewRoutes>detail`,
  anchor: 'const activity = await requireActivity(tx, admin, uuidParam(c));',
};
const SCORE_TABLES: Evidence = {
  role: 'call',
  unit: `${S}/tables.ts#scoreTables`,
  anchor: 'const activity = await requireActivity(tx, admin, id);',
};
const VIA: Readonly<Record<string, Evidence>> = {
  '/activities/:id/reports/:reportId': REPORT_DETAIL,
  '/activities/:id/reports/:reportId/download': REPORT_DETAIL,
  '/activities/:id/score-tables': SCORE_TABLES,
  '/activities/:id/score-tables/download': SCORE_TABLES,
};
function activityCall(r: Route): Evidence {
  const via = VIA[r.path];
  if (via) return via;
  if (r.path.endsWith('/reports/generate') || r.path.endsWith('/reports/forward')) {
    return {
      role: 'call',
      unit: `${S}/reports.ts#registerReportRoutes>command`,
      anchor: 'run(tx, ctx, await requireActivity(tx, ctx.admin, id, true), input as never)',
    };
  }
  const read = r.method === 'GET' || r.readOnly;
  return {
    role: 'call',
    unit: unitOf(r),
    anchor: read ? 'requireActivity(tx, admin, uuidParam(c)' : 'requireActivity(tx, ctx.admin, id, true)',
  };
}

/** 人员可见（visiblePerson）：不受精细化限制（全部活动 / 精细化关闭 / 人员数据范围为全部），否则人员须在范围内。 */
function personVisible(entry: Evidence, anchor: string, load: 'read' | 'write'): Obligation[] {
  const impl: Evidence[] = [
    {
      role: 'impl',
      unit: `${S}/people.ts#visiblePerson`,
      anchor: "if (!(await personVisible(tx, admin, person))) fail('NOT_FOUND', message)",
    },
    { role: 'impl', unit: `${S}/people.ts#personVisible`, anchor: 'if (!admin.people) return true;' },
    FINE_OFF,
    PEOPLE_ALL,
  ];
  return [
    { perm: 'guard:survey360.personVisible', at: [{ ...entry, anchor }, ...impl] },
    ...allActivitiesPerms(
      'guard:survey360.personVisible',
      entry,
      load,
      { inner: { role: 'or', group: 'personVisible', alt: 'allActivities' } },
      impl,
    ),
  ];
}
/** 受限管理员的 403（requireUnrestricted / requireCreatable）：全部活动 / 精细化关闭 / 人员数据范围为全部才放行。 */
function unrestrictedInner(carrier: string, entry: Evidence, load: 'read' | 'write', effect: Evidence): Obligation[] {
  return allActivitiesPerms(
    `guard:${carrier}`,
    entry,
    load,
    { inner: { role: 'or', group: 'unrestricted', alt: 'allActivities' } },
    [effect, FINE_OFF, PEOPLE_ALL],
  );
}
const REQUIRE_CREATABLE: Evidence = {
  role: 'impl',
  unit: `${S}/people.ts#requireCreatable`,
  anchor:
    "if (admin.people) fail('FORBIDDEN', '开启精细化权限后只能选择可见的人员，不能新建人员', 'PERSON_NOT_AVAILABLE')",
};
const REQUIRE_UNRESTRICTED_IMPL: Evidence = {
  role: 'impl',
  unit: `${S}/people.ts#requireUnrestricted`,
  anchor: 'if (admin.people)',
};
/** 列表范围披露 / 写范围与披露：同一判定只决定结果范围的广度，不拒绝请求（optional.allActivities）。 */
function allActivitiesDisclosure(entry: Evidence, load: 'read' | 'write', effect: readonly Evidence[]): Obligation[] {
  return allActivitiesPerms('disclosure:allActivities', entry, load, { need: NONE }, effect);
}

/** 员工信息查看权（routeEmployeeScope：objectContext(PERSONNEL_OBJECT, 'view')；事务内 syncAccess 无查看权 403）。 */
const ROUTE_EMPLOYEE: Evidence = {
  role: 'impl',
  unit: `${S}/sync.ts#routeEmployeeScope`,
  anchor: "const ctx = await objectContext(c, deps, PERSONNEL_OBJECT, 'view')",
};
const SYNC_ACCESS: Evidence = {
  role: 'impl',
  unit: `${S}/sync.ts#syncAccess`,
  anchor: "if (!scope) fail('FORBIDDEN', '无权查看组织员工信息', 'NO_EMPLOYEE_ACCESS')",
};
const EMPLOYEE_CONST: Evidence = {
  role: 'const',
  unit: 'packages/domain/src/personnel/catalog.ts#PERSONNEL_OBJECT',
  anchor: "'TenantBase.EmployeeInformation'",
};
const employeeView = (calls: readonly Evidence[], facts: readonly string[]): Obligation => ({
  perm: `obj:${EMPLOYEE}:view`,
  facts,
  at: [...calls, ROUTE_EMPLOYEE, SYNC_ACCESS, EMPLOYEE_CONST],
});
const ROUTE_EMPLOYEE_FACTS = ['object:objectContext', `objectOp:${EMPLOYEE}:view`, 'object:object.* 动作'];
/** 人员同步三个入口：360 人员按 personScope 过滤，员工信息按 employeeScope 过滤。 */
const PEOPLE_SYNC_NEEDS: Readonly<Record<string, Binding>> = {
  'obj:Survey360.Person:view': bound(list('survey360.personScope'), SCOPE_AT['survey360.personScope']),
  [`obj:${EMPLOYEE}:view`]: bound(list('survey360.employeeScope'), SCOPE_AT['survey360.employeeScope']),
};

const VIEW = (file: string, key: Key): Evidence => ({
  role: 'const',
  unit: `${S}/${file}#VIEW`,
  anchor: `{ object: '${key}' }`,
});
const SYNC_NEED: Evidence = {
  role: 'const',
  unit: `${S}/sync.ts#SYNC`,
  anchor: "{ object: 'person', button: BUTTONS.sync }",
};
const EDIT_NEED: Evidence = {
  role: 'const',
  unit: `${S}/activities.ts#registerGrants>EDIT`,
  anchor: "{ object: 'activity', operation: 'update' }",
};

const ROUTES: readonly Route[] = [
  // ---- settings.ts ------------------------------------------------------------------------------------------------
  {
    file: 'settings.ts',
    method: 'GET',
    path: '/settings',
    key: 'settings',
    need: 'read(c, deps, VIEW',
    needConst: VIEW('settings.ts', 'settings'),
  },
  {
    file: 'settings.ts',
    method: 'PUT',
    path: '/settings',
    key: 'settings',
    operation: 'update',
    button: 'finePermission',
    need: "need: { object: 'settings', operation: 'update', button: BUTTONS.finePermission }",
  },
  {
    file: 'settings.ts',
    method: 'GET',
    path: '/roles',
    key: 'settings',
    need: 'read(c, deps, VIEW',
    needConst: VIEW('settings.ts', 'settings'),
  },
  {
    file: 'settings.ts',
    method: 'POST',
    path: '/roles',
    key: 'settings',
    operation: 'create',
    button: 'create',
    need: "need: { object: 'settings', operation: 'create' }",
  },
  {
    file: 'settings.ts',
    method: 'PUT',
    path: '/roles/:id',
    key: 'settings',
    operation: 'update',
    button: 'update',
    need: "need: { object: 'settings', operation: 'update' }",
  },
  // ---- sync.ts ----------------------------------------------------------------------------------------------------
  {
    file: 'sync.ts',
    method: 'GET',
    path: '/people/sync-conflicts',
    key: 'person',
    button: 'sync',
    needs: PEOPLE_SYNC_NEEDS,
    need: 'read( c, deps, SYNC',
    needConst: SYNC_NEED,
    extra: (entry) => [
      unrestricted(entry, 'requireUnrestricted(admin)'),
      ...unrestrictedInner('survey360.unrestricted', entry, 'read', REQUIRE_UNRESTRICTED_IMPL),
      employeeView(
        [{ ...entry, anchor: 'await syncAccess(tx, deps, tenant, `${PERSONNEL_OBJECT}.list`)' }],
        ['object:object.* 动作'],
      ),
    ],
  },
  {
    file: 'sync.ts',
    method: 'POST',
    path: '/people/sync',
    key: 'person',
    button: 'sync',
    needs: PEOPLE_SYNC_NEEDS,
    need: 'need: SYNC',
    needConst: SYNC_NEED,
    extra: (entry) => {
      const anchor = 'preflight: async () => void (await routeEmployeeScope(c, deps))';
      return [
        preflight(entry, anchor),
        employeeView([{ ...entry, anchor }], ROUTE_EMPLOYEE_FACTS),
        // 写范围与披露：受限（精细化生效）时只新建 / 更新范围内员工、不改邮箱、冲突与跳过项按范围裁剪，不拒绝请求
        ...allActivitiesDisclosure(entry, 'write', [
          { ...entry, anchor: 'return syncView(viewer, employees, body, after);' },
          { role: 'impl', unit: `${S}/sync.ts#changesOf`, anchor: 'const keepEmail = !!ctx.admin.people;' },
          { role: 'impl', unit: `${S}/sync.ts#syncUnlinked`, anchor: 'if (ctx.admin.people) {' },
          {
            role: 'impl',
            unit: `${S}/sync.ts#syncView`,
            anchor:
              'conflicts: admin.people ? [] : ' +
              "body.conflicts.filter((id) => inScope.has(conflictEmployee.get(id) ?? '')),",
          },
        ]),
      ];
    },
  },
  {
    file: 'sync.ts',
    method: 'POST',
    path: '/people/sync-conflicts/:id/resolve',
    key: 'person',
    button: 'sync',
    needs: PEOPLE_SYNC_NEEDS,
    need: 'need: SYNC',
    needConst: SYNC_NEED,
    extra: (entry) => [
      resource(entry, 'guard: async (_tx, admin) => requireUnrestricted(admin)', [UNRESTRICTED_IMPL]),
      refs(entry, 'refs: (tx, admin, input) => linkTargetRefs(tx, admin, id, input)', {
        role: 'impl',
        unit: `${S}/sync.ts#linkTargetRefs`,
        anchor: 'linkTargetRefs',
      }),
      preflight(entry, 'const scope = await routeEmployeeScope(c, deps)'),
      unrestricted(entry, 'guard: async (_tx, admin) => requireUnrestricted(admin)'),
      ...unrestrictedInner('survey360.unrestricted', entry, 'write', REQUIRE_UNRESTRICTED_IMPL),
      employeeView([{ ...entry, anchor: 'const scope = await routeEmployeeScope(c, deps)' }], ROUTE_EMPLOYEE_FACTS),
    ],
  },
  // ---- people.ts --------------------------------------------------------------------------------------------------
  {
    file: 'people.ts',
    method: 'GET',
    path: '/people',
    key: 'person',
    need: 'read( c, deps, VIEW',
    needConst: VIEW('people.ts', 'person'),
    // 列表范围披露：受限（精细化生效）时只列挂接员工在范围内的人员（personFilter），不拒绝请求
    extra: (entry) =>
      allActivitiesDisclosure(entry, 'read', [
        { ...entry, anchor: 'const scope = personFilter(admin) ?? sql`true`;' },
        { role: 'impl', unit: `${S}/people.ts#personFilter`, anchor: 'if (!admin.people) return null;' },
      ]),
  },
  {
    file: 'people.ts',
    method: 'GET',
    path: '/people/:id',
    key: 'person',
    need: 'read(c, deps, VIEW',
    needConst: VIEW('people.ts', 'person'),
    extra: (entry) => personVisible(entry, 'visiblePerson(tx, admin, uuidParam(c))', 'read'),
  },
  {
    file: 'people.ts',
    method: 'GET',
    path: '/people/:id/link-logs',
    key: 'person',
    button: 'sync',
    need: "{ object: 'person', button: BUTTONS.sync }",
    opFact: false,
    extra: (entry) => [
      unrestricted(entry, 'requireUnrestricted(admin)'),
      ...unrestrictedInner('survey360.unrestricted', entry, 'read', REQUIRE_UNRESTRICTED_IMPL),
    ],
  },
  {
    file: 'people.ts',
    method: 'POST',
    path: '/people',
    key: 'person',
    operation: 'create',
    button: 'create',
    need: "need: { object: 'person', operation: 'create' }",
    extra: (entry) => [
      resource(entry, 'guard: async (_tx, admin) => requireCreatable(admin)', [REQUIRE_CREATABLE]),
      {
        perm: 'guard:survey360.personCreatable',
        at: [
          { ...entry, anchor: 'guard: async (_tx, admin) => requireCreatable(admin)' },
          REQUIRE_CREATABLE,
          FINE_OFF,
          PEOPLE_ALL,
        ],
      },
      ...unrestrictedInner('survey360.personCreatable', entry, 'write', REQUIRE_CREATABLE),
      refs(
        entry,
        'refs: (tx, admin, input) => requireSuperior(tx, input.superiorPersonId, undefined, admin)',
        REQUIRE_SUPERIOR,
      ),
    ],
  },
  {
    file: 'people.ts',
    method: 'PUT',
    path: '/people/:id',
    key: 'person',
    operation: 'update',
    button: 'update',
    need: "need: { object: 'person', operation: 'update' }",
    extra: (entry) => [
      resource(entry, 'guard: async (tx, admin) => void (await visiblePerson(tx, admin, id))', [
        {
          role: 'impl',
          unit: `${S}/people.ts#visiblePerson`,
          anchor: "if (!(await personVisible(tx, admin, person))) fail('NOT_FOUND', message)",
        },
      ]),
      ...personVisible(entry, 'guard: async (tx, admin) => void (await visiblePerson(tx, admin, id))', 'write'),
      refs(
        entry,
        'requireSuperior(tx, input.superiorPersonId, id, admin, (await loadPerson(tx, id)).superiorPersonId)',
        REQUIRE_SUPERIOR,
      ),
    ],
  },
  // ---- questionnaires.ts ------------------------------------------------------------------------------------------
  {
    file: 'questionnaires.ts',
    method: 'GET',
    path: '/questionnaires',
    key: 'questionnaire',
    need: 'read(c, deps, VIEW',
    needConst: VIEW('questionnaires.ts', 'questionnaire'),
  },
  {
    file: 'questionnaires.ts',
    method: 'GET',
    path: '/questionnaires/:id',
    key: 'questionnaire',
    need: 'read(c, deps, VIEW',
    needConst: VIEW('questionnaires.ts', 'questionnaire'),
  },
  {
    file: 'questionnaires.ts',
    method: 'POST',
    path: '/questionnaires',
    key: 'questionnaire',
    operation: 'create',
    button: 'create',
    need: "need: { object: 'questionnaire', operation: 'create' }",
  },
  {
    file: 'questionnaires.ts',
    method: 'PUT',
    path: '/questionnaires/:id',
    key: 'questionnaire',
    operation: 'update',
    button: 'update',
    need: "need: { object: 'questionnaire', operation: 'update' }",
    extra: (entry) => editableBy(entry, 'guard: editableBy(deps, tenantOf(c), id, false, template)'),
  },
  {
    file: 'questionnaires.ts',
    method: 'POST',
    path: '/questionnaires/:id/enable',
    key: 'questionnaire',
    operation: 'update',
    button: 'enable',
    need: "need: { object: 'questionnaire', operation: 'update', button: 'enable' }",
    extra: (entry) => editableBy(entry, 'guard: editableBy(deps, tenantOf(c), id)'),
  },
  {
    file: 'questionnaires.ts',
    method: 'DELETE',
    path: '/questionnaires/:id',
    key: 'questionnaire',
    operation: 'delete',
    button: 'delete',
    need: "need: { object: 'questionnaire', operation: 'delete' }",
    extra: (entry) => editableBy(entry, 'guard: editableBy(deps, tenantOf(c), id, true, template)'),
  },
  // ---- activities.ts ----------------------------------------------------------------------------------------------
  {
    file: 'activities.ts',
    method: 'GET',
    path: '/activities',
    key: 'activity',
    need: 'read(c, deps, VIEW',
    needConst: VIEW('activities.ts', 'activity'),
    // 列表范围披露：全部活动看全部，其余只列本人创建与被授权的（activityVisibleSql），不拒绝请求
    extra: (entry) =>
      allActivitiesDisclosure(entry, 'read', [{ ...entry, anchor: 'activityVisibleSql(admin)' }, ACTIVITY_VISIBLE]),
  },
  {
    file: 'activities.ts',
    method: 'GET',
    path: '/activities/:id',
    key: 'activity',
    need: 'read(c, deps, VIEW',
    needConst: VIEW('activities.ts', 'activity'),
  },
  {
    file: 'activities.ts',
    method: 'POST',
    path: '/activities',
    key: 'activity',
    operation: 'create',
    button: 'create',
    need: "need: { object: 'activity', operation: 'create' }",
  },
  {
    file: 'activities.ts',
    method: 'PUT',
    path: '/activities/:id',
    key: 'activity',
    operation: 'update',
    button: 'update',
    need: "need: { object: 'activity', operation: 'update' }",
    extra: (entry) => [activityGuard(entry)],
  },
  {
    file: 'activities.ts',
    method: 'DELETE',
    path: '/activities/:id',
    key: 'activity',
    operation: 'delete',
    button: 'delete',
    need: "need: { object: 'activity', operation: 'delete' }",
    extra: (entry) => [
      resource(entry, 'guard: deletable(id)', [
        {
          role: 'impl',
          unit: `${S}/activities.ts#deletable`,
          anchor: 'void (await requireActivity(tx, admin, id, false, true))',
        },
        REQUIRE_ACTIVITY,
      ]),
    ],
  },
  ...(['enable', 'disable'] as const).map((action): Route => ({
    file: 'activities.ts',
    method: 'POST',
    path: `/activities/:id/${action}`,
    key: 'activity',
    operation: 'update',
    button: action,
    need: "need: { object: 'activity', operation: 'update', button: action }",
    extra: (entry) => [activityGuard(entry)],
  })),
  {
    file: 'activities.ts',
    method: 'GET',
    path: '/activities/:id/objects/:objectId/scores',
    key: 'result',
    need: "read(c, deps, { object: 'result' }",
    opFact: false,
  },
  {
    file: 'activities.ts',
    method: 'GET',
    path: '/activities/:id/grants',
    key: 'activity',
    need: 'read( c, deps, VIEW',
    needConst: VIEW('activities.ts', 'activity'),
  },
  ...(['POST /activities/:id/grants', 'DELETE /activities/:id/grants/:userId'] as const).map((key): Route => {
    const [method, path] = key.split(' ') as ['POST' | 'DELETE', string];
    return {
      file: 'activities.ts',
      method,
      path,
      key: 'activity',
      operation: 'update',
      button: 'update',
      need: 'need: EDIT',
      needConst: EDIT_NEED,
      extra: (entry) => [activityGuard(entry)],
    };
  }),
  // ---- relations.ts -----------------------------------------------------------------------------------------------
  {
    file: 'relations.ts',
    method: 'GET',
    path: '/activities/:id/objects',
    key: 'relation',
    need: 'read( c, deps, VIEW',
    needConst: VIEW('relations.ts', 'relation'),
  },
  {
    file: 'relations.ts',
    method: 'POST',
    path: '/activities/:id/objects',
    key: 'relation',
    operation: 'create',
    button: 'create',
    need: "need: { object: 'relation', operation: 'create' }",
    extra: (entry) => [
      activityGuard(entry),
      refs(entry, 'refs: personRefs', PERSON_REFS),
      ...also(entry, 'also: personAlso', ['create'], PAYLOAD_PERSON, PERSON_ALSO),
    ],
  },
  {
    file: 'relations.ts',
    method: 'PUT',
    path: '/activities/:id/objects/:objectId/questionnaires',
    key: 'relation',
    operation: 'update',
    button: 'update',
    need: "need: { object: 'relation', operation: 'update' }",
    extra: (entry) => [objectGuard(entry)],
  },
  {
    file: 'relations.ts',
    method: 'DELETE',
    path: '/activities/:id/objects/:objectId',
    key: 'relation',
    operation: 'delete',
    button: 'delete',
    need: "need: { object: 'relation', operation: 'delete' }",
    extra: (entry) => [objectGuard(entry, 'guard: objectGuard(id, objectId, true)')],
  },
  {
    file: 'relations.ts',
    method: 'GET',
    path: '/activities/:id/objects/:objectId/appraisers',
    key: 'relation',
    need: 'read( c, deps, VIEW',
    needConst: VIEW('relations.ts', 'relation'),
  },
  {
    file: 'relations.ts',
    method: 'POST',
    path: '/activities/:id/objects/:objectId/appraisers',
    key: 'relation',
    operation: 'create',
    button: 'create',
    need: "need: { object: 'relation', operation: 'create' }",
    extra: (entry) => [
      objectGuard(entry),
      refs(entry, 'refs: personRefs', PERSON_REFS),
      ...also(entry, 'also: personAlso', ['create'], PAYLOAD_PERSON, PERSON_ALSO),
    ],
  },
  {
    file: 'relations.ts',
    method: 'DELETE',
    path: '/activities/:id/objects/:objectId/appraisers/:relationId',
    key: 'relation',
    operation: 'delete',
    button: 'delete',
    need: "need: { object: 'relation', operation: 'delete' }",
    extra: (entry) => [objectGuard(entry, 'await objectGuard(id, objectId, true)(tx, admin)')],
  },
  {
    file: 'relations.ts',
    method: 'POST',
    path: '/activities/:id/objects/:objectId/appraisers/auto',
    key: 'relation',
    operation: 'create',
    button: 'autoAdd',
    needs: {
      'obj:Survey360.Relation:create': bound(point('survey360.object.byId'), SCOPE_AT['survey360.object.byId']),
      [`obj:${EMPLOYEE}:view`]: bound(list('survey360.employeeScope'), SCOPE_AT['survey360.employeeScope(auto)']),
    },
    need: "need: { object: 'relation', operation: 'create', button: 'autoAdd' }",
    extra: (entry) => [
      objectGuard(entry),
      ...also(
        entry,
        "also: () => [{ need: { object: 'person', operation: 'create' }, fields: SYNCED_PERSON_FIELDS }]",
        ['create'],
        () => ({ role: 'required' }),
      ),
      preflight(entry, 'employees = await routeEmployeeScope(c, deps)'),
      employeeView([{ ...entry, anchor: 'employees = await routeEmployeeScope(c, deps)' }], ROUTE_EMPLOYEE_FACTS),
    ],
  },
  {
    file: 'relations.ts',
    method: 'POST',
    path: '/activities/:id/appraisers/import',
    key: 'relation',
    operation: 'create',
    button: 'import',
    need: "need: { object: 'relation', operation: 'create', button: 'import' }",
    extra: (entry) => {
      const sync = 'if (body?.sync === true) await routeEmployeeScope(c, deps)';
      return [
        activityGuard(entry),
        refs(entry, 'refs: importRefs(id)', {
          role: 'impl',
          unit: `${S}/relations.ts#importRefs`,
          anchor: 'importRefs',
        }),
        ...also(entry, 'also: importAlso', ['create', 'update'], IMPORT_INNER, IMPORT_ALSO),
        preflight(entry, 'preflight: async () => {'),
        {
          perm: 'guard:survey360.syncEmployees',
          facts: ['guard:survey360.syncEmployees'],
          at: [{ ...entry, anchor: sync }],
        },
        {
          ...employeeView(
            [
              { ...entry, anchor: sync },
              { ...entry, anchor: '(access ??= await syncAccess(tx, deps, ctx))' },
            ],
            ROUTE_EMPLOYEE_FACTS,
          ),
          purpose: 'when:survey360.syncEmployees',
          note: 'body.sync === true 才要求（命令前 preflight 与命令内 syncAccess 同一条件）',
        },
      ];
    },
  },
  {
    file: 'relations.ts',
    method: 'POST',
    path: '/activities/:id/objects/:objectId/confirmation',
    key: 'relation',
    operation: 'update',
    button: 'invite',
    need: "need: { object: 'relation', operation: 'update', button: 'invite' }",
    extra: (entry) => [objectGuard(entry)],
  },
];

// ---- PR-B（docs/08_设计/R3-T03_360度评估PR-B_路由声明.md）----------------------------------------------------------
const VISIBLE_RELATION: Evidence = {
  role: 'impl',
  unit: `${S}/progress.ts#visibleRelation`,
  anchor: "if (!state) fail('NOT_FOUND', '评价关系不存在')",
};
const VISIBLE_SHEET: Evidence = {
  role: 'impl',
  unit: `${S}/sheets.ts#visibleSheet`,
  anchor: "if (!sheet) fail('NOT_FOUND', '答卷不存在')",
};
/** DEC-358②：逐份卡片的查看人（持“全部活动”或活动创建者，兼任者除外）。 */
const sheetCards = (calls: readonly Evidence[]): Obligation => ({
  perm: 'guard:survey360.sheetCards',
  note: '逐份答卷卡片只给持“全部活动”者或活动创建者，兼任被评价人 / 评价者除外（DEC-358②）',
  at: [
    ...calls,
    {
      role: 'impl',
      unit: `${S}/anonymous.ts#requireCardViewer`,
      anchor: "fail('FORBIDDEN', '只有持“全部活动”权限的管理员或活动创建者可以查看逐份答卷', 'SHEET_CARDS_RESTRICTED')",
    },
    // 匿名投影层（DEC-364①）：卡片与审计出口共用的查看人谓词
    { role: 'impl', unit: `${S}/anonymous.ts#cardViewer`, anchor: 'participates(viewer.userId)' },
  ],
});
const INVITE_NEED: Evidence = {
  role: 'const',
  unit: `${S}/todos.ts#registerTodoRoutes>INVITE`,
  anchor: "{ object: 'relation', operation: 'update', button: 'invite' }",
};
const BLOCK_NEED: Evidence = {
  role: 'const',
  unit: `${S}/sheets.ts#BLOCK`,
  anchor: "{ object: 'answer', operation: 'update', button: 'block' }",
};
/** 报告生成 / 转发共用的命令处理函数（reports.ts command 工厂）：need 的按钮来自注册处实参。 */
const REPORT_COMMAND: Evidence = {
  role: 'impl',
  unit: `${S}/reports.ts#registerReportRoutes>command`,
  anchor: "need: { object: 'result', operation: 'update', button }",
};
const REPORT_COMMAND_GUARD: Evidence = {
  role: 'impl',
  unit: `${S}/reports.ts#registerReportRoutes>command`,
  anchor: 'await requireActivity(tx, admin, id)',
};
const FULL_REPORT_IMPL: Evidence = {
  role: 'impl',
  unit: `${S}/reports.ts#requireFullReportView`,
  anchor: "fail('FORBIDDEN', '对报告内容没有完整的查看权限，不能转发', 'REPORT_FIELDS_RESTRICTED')",
};
const fullReport = (calls: readonly Evidence[]): Obligation => ({
  perm: 'guard:survey360.fullReportView',
  note: '转发与预览另要对报告正文涉及的全部结果字段有查看权（第 2 轮 P2-5）',
  at: [...calls, FULL_REPORT_IMPL],
});
const ACTIVITY_GUARD = 'guard: async (tx, admin) => void (await requireActivity(tx, admin, id))';
const LOAD_SOURCE: Evidence = {
  role: 'impl',
  unit: `${S}/questionnaires.ts#questionnaireRow`,
  anchor: "if (!row) fail('NOT_FOUND', template ? '套卷模板不存在' : '套卷不存在')",
};
/** 套卷模板与套卷共用同一套处理函数（questionnaires.ts for…of [QUESTIONNAIRES, TEMPLATES]）。 */
function templateRoutes(): Route[] {
  const base = '/questionnaire-templates';
  const routes: Omit<Route, 'file' | 'key'>[] = [
    { method: 'GET', path: base, need: 'read(c, deps, VIEW', needConst: VIEW('questionnaires.ts', 'questionnaire') },
    {
      method: 'GET',
      path: `${base}/:id`,
      need: 'read(c, deps, VIEW',
      needConst: VIEW('questionnaires.ts', 'questionnaire'),
    },
    {
      method: 'POST',
      path: base,
      operation: 'create',
      button: 'create',
      need: "need: { object: 'questionnaire', operation: 'create' }",
    },
    {
      method: 'PUT',
      path: `${base}/:id`,
      operation: 'update',
      button: 'update',
      need: "need: { object: 'questionnaire', operation: 'update' }",
      extra: (entry: Evidence) => editableBy(entry, 'guard: editableBy(deps, tenantOf(c), id, false, template)'),
    },
    {
      method: 'DELETE',
      path: `${base}/:id`,
      operation: 'delete',
      button: 'delete',
      need: "need: { object: 'questionnaire', operation: 'delete' }",
      extra: (entry: Evidence) => editableBy(entry, 'guard: editableBy(deps, tenantOf(c), id, true, template)'),
    },
    ...['/questionnaires/:id/save-as-template', `${base}/:id/instantiate`].map((path) => ({
      method: 'POST' as const,
      path,
      operation: 'create' as const,
      button: 'create',
      need: "need: { object: 'questionnaire', operation: 'create' }",
      extra: (entry: Evidence) => [
        resource(entry, 'guard: async (tx) => void (await loadQuestionnaire(tx, id, false, fromTemplate))', [
          LOAD_SOURCE,
        ]),
      ],
    })),
  ];
  return routes.map((r) => ({ file: 'questionnaires.ts', key: 'questionnaire' as const, ...r }));
}

const PR_B_ROUTES: readonly Route[] = [
  // progress.ts
  {
    file: 'progress.ts',
    method: 'GET',
    path: '/activities/:id/progress',
    key: 'relation',
    need: 'read(c, deps, VIEW',
    needConst: VIEW('progress.ts', 'relation'),
  },
  {
    file: 'progress.ts',
    method: 'GET',
    path: '/activities/:id/progress/:personId',
    key: 'relation',
    need: 'read( c, deps, VIEW',
    needConst: VIEW('progress.ts', 'relation'),
  },
  {
    file: 'progress.ts',
    method: 'POST',
    path: '/activities/:id/relations/:relationId/reanswer',
    key: 'answer',
    operation: 'update',
    button: 'reanswer',
    need: "need: { object: 'answer', operation: 'update', button: 'reanswer' }",
    extra: (entry) => [
      resource(entry, 'await visibleRelation(tx, (await requireActivity(tx, admin, id)).id, admin, relationId)', [
        REQUIRE_ACTIVITY,
        VISIBLE_RELATION,
      ]),
    ],
  },
  // todos.ts：发送 / 取消待办、邮件邀请
  ...['/todos', '/todos/cancel', '/invitations'].map((path): Route => ({
    file: 'todos.ts',
    method: 'POST',
    path: `/activities/:id${path}`,
    key: 'relation',
    operation: 'update',
    button: 'invite',
    need: 'need: INVITE',
    needConst: INVITE_NEED,
    extra: (entry) => [resource(entry, ACTIVITY_GUARD, [REQUIRE_ACTIVITY])],
  })),
  // sheets.ts：原始数据、屏蔽 / 取消屏蔽、屏蔽疑似、恢复
  {
    file: 'sheets.ts',
    method: 'GET',
    path: '/activities/:id/sheets',
    key: 'answer',
    need: "read(c, deps, { object: 'answer' }",
    opFact: false,
    extra: (entry) => [sheetCards([{ ...entry, anchor: 'await requireCardViewer(tx, admin, activity)' }])],
  },
  ...['block', 'unblock'].map((action): Route => ({
    file: 'sheets.ts',
    method: 'POST',
    path: `/activities/:id/sheets/:sheetId/${action}`,
    key: 'answer',
    operation: 'update',
    button: 'block',
    need: 'need: BLOCK',
    needConst: BLOCK_NEED,
    extra: (entry) => [
      resource(entry, 'await visibleSheet(tx, activity.id, admin, sheetId)', [REQUIRE_ACTIVITY, VISIBLE_SHEET]),
      sheetCards([
        { ...entry, anchor: 'await requireCardViewer(tx, admin, activity)' },
        { ...entry, anchor: 'await requireCardViewer(tx, ctx.admin, activity)' },
      ]),
    ],
  })),
  ...['block-suspected', 'unblock-all'].map((path): Route => ({
    file: 'sheets.ts',
    method: 'POST',
    path: `/activities/:id/sheets/${path}`,
    key: 'answer',
    operation: 'update',
    button: 'block',
    need: 'need: BLOCK',
    needConst: BLOCK_NEED,
    extra: (entry) => [resource(entry, ACTIVITY_GUARD, [REQUIRE_ACTIVITY])],
  })),
  // reports.ts：报告模板、报告、生成、转发与预览
  {
    file: 'reports.ts',
    method: 'GET',
    path: '/report-template',
    key: 'settings',
    need: "read(c, deps, { object: 'settings' }",
    opFact: false,
  },
  {
    file: 'reports.ts',
    method: 'PUT',
    path: '/report-template',
    key: 'settings',
    operation: 'update',
    button: 'update',
    need: "need: { object: 'settings', operation: 'update' }",
  },
  {
    file: 'reports.ts',
    method: 'GET',
    path: '/activities/:id/reports',
    key: 'result',
    need: 'read(c, deps, VIEW',
    needConst: VIEW('reports.ts', 'result'),
  },
  {
    file: 'reports.ts',
    method: 'GET',
    path: '/activities/:id/reports/:reportId',
    key: 'result',
    need: 'read(c, deps, VIEW',
    needConst: VIEW('reports.ts', 'result'),
  },
  // F-060：下载 PDF 与详情共用 detail，权限 / 范围 / 字段裁剪相同
  {
    file: 'reports.ts',
    method: 'GET',
    path: '/activities/:id/reports/:reportId/download',
    key: 'result',
    need: 'read(c, deps, VIEW',
    needConst: VIEW('reports.ts', 'result'),
  },
  {
    file: 'reports.ts',
    method: 'POST',
    path: '/activities/:id/reports/generate',
    key: 'result',
    operation: 'update',
    button: 'generateReport',
    need: "command( 'generateReport'",
    needConst: REPORT_COMMAND,
    extra: (entry) => [resource(entry, "command( 'generateReport'", [REPORT_COMMAND_GUARD, REQUIRE_ACTIVITY])],
  },
  {
    file: 'reports.ts',
    method: 'POST',
    path: '/activities/:id/reports/forward',
    key: 'result',
    operation: 'update',
    button: 'forwardReport',
    need: "command( 'forwardReport'",
    needConst: REPORT_COMMAND,
    extra: (entry) => [
      resource(entry, "command( 'forwardReport'", [REPORT_COMMAND_GUARD, REQUIRE_ACTIVITY]),
      fullReport([
        { ...entry, anchor: "command( 'forwardReport'" },
        {
          role: 'impl',
          unit: `${S}/reports.ts#registerReportRoutes>command`,
          anchor: 'if (fullView) await requireFullReportView(tx, deps, tenantOf(c))',
        },
      ]),
    ],
  },
  {
    file: 'reports.ts',
    method: 'POST',
    path: '/activities/:id/reports/forward/preview',
    key: 'result',
    button: 'forwardReport',
    readOnly: true,
    need: "read(c, deps, { ...VIEW, button: 'forwardReport' }",
    needConst: VIEW('reports.ts', 'result'),
    extra: (entry) => [fullReport([{ ...entry, anchor: 'await requireFullReportView(tx, deps, tenant)' }])],
  },
  // tables.ts
  {
    file: 'tables.ts',
    method: 'GET',
    path: '/activities/:id/score-tables',
    key: 'result',
    need: "read( c, deps, { object: 'result' }",
    opFact: false,
  },
  // F-060：下载 PNG 与清单共用 scoreTables，权限 / 范围 / 字段裁剪相同
  {
    file: 'tables.ts',
    method: 'GET',
    path: '/activities/:id/score-tables/download',
    key: 'result',
    need: "read( c, deps, { object: 'result' }",
    opFact: false,
  },
  ...templateRoutes(),
];

// ---- 作答 / 确认链接（answering.ts）：令牌守卫在每个处理函数里 -----------------------------------------------------
// PR-B：链接与站内待办两个入口共用作答处理函数（answerRead / answerSave / answerSubmit / avatarRoute），入口由
// entryOf 决定——链接入口为 tokenEntry（linkTenant 解析租户与令牌），待办入口为 todoEntry（本人账号的待办）。
const ANSWERING = `${S}/answering.ts`;
const LINK_TOKEN: Evidence[] = [
  {
    role: 'impl',
    unit: `${ANSWERING}#linkTenant`,
    anchor: 'if (!tenantId || !isUuid(tenantId) || !token || token.length > 200) notFound()',
  },
  { role: 'impl', unit: `${ANSWERING}#tokenEntry`, anchor: 'const { tenant, token } = await linkTenant(c, deps)' },
  {
    role: 'impl',
    unit: `${ANSWERING}#resolve`,
    anchor: 'if (!link || (kind !== undefined && link.kind !== kind)) notFound()',
  },
];
const LINK_READ: Evidence = {
  role: 'impl',
  unit: `${ANSWERING}#linkRead`,
  anchor: 'const { link, activity } = await resolve(tx, entry.locate, kind)',
};
const LINK_WRITE: Evidence = {
  role: 'impl',
  unit: `${ANSWERING}#linkWrite`,
  anchor: 'const current = await resolve(tx, locate, kind)',
};
const LINK_ANSWERS: Evidence = {
  role: 'impl',
  unit: `${ANSWERING}#registerLinkRoutes`,
  anchor: 'registerAnswerRoutes(module, deps, tokenEntry(deps))',
};
const CONFIRM_ENTRY: Evidence = {
  role: 'impl',
  unit: `${ANSWERING}#registerConfirmRoutes`,
  anchor: 'const entryOf = tokenEntry(deps)',
};
const handler = (name: string, anchor: string): Evidence => ({ role: 'impl', unit: `${ANSWERING}#${name}`, anchor });
const TASK = '/tasks/:relationId/questionnaires/:questionnaireId';
const ANSWER_READ = handler('answerRead', "linkRead(deps, entryOf, 'answer'");
const ANSWER_SAVE = handler('answerSave', "return linkWrite( deps, entryOf, 'answer'");
const ANSWER_SUBMIT = handler('answerSubmit', "return linkWrite( deps, entryOf, 'answer'");
const ANSWER_PAGE_CHECK = handler('answerPageCheck', "return linkWrite( deps, entryOf, 'answer'");
const AVATAR = handler('avatarRoute', 'linkRead( deps, entryOf, kind');
const LINKS: readonly [string, string, string, readonly Evidence[]][] = [
  ['GET', '/', 'linkRead(deps, tokenEntry(deps), undefined', []],
  ['GET', '/avatars/:attachmentId/content', 'avatarRoute(deps, tokenEntry(deps), undefined)', [AVATAR]],
  ['GET', TASK, 'answerRead(deps, entryOf)', [LINK_ANSWERS, ANSWER_READ]],
  ['PUT', TASK, 'answerSave(deps, entryOf)', [LINK_ANSWERS, ANSWER_SAVE]],
  ['POST', `${TASK}/submit`, 'answerSubmit(deps, entryOf)', [LINK_ANSWERS, ANSWER_SUBMIT]],
  ['POST', `${TASK}/page-check`, 'answerPageCheck(deps, entryOf)', [LINK_ANSWERS, ANSWER_PAGE_CHECK]],
  ['GET', '/confirmation/candidates', "linkRead(deps, async () => entry, 'confirm'", [CONFIRM_ENTRY]],
  ['POST', '/confirmation/appraisers', "linkWrite( deps, entryOf, 'confirm'", [CONFIRM_ENTRY]],
  ['DELETE', '/confirmation/appraisers/:relationId', "return linkWrite( deps, entryOf, 'confirm'", [CONFIRM_ENTRY]],
  ['POST', '/confirmation/submit', "linkWrite(deps, entryOf, 'confirm'", [CONFIRM_ENTRY]],
];

// ---- 我的待办与待办作答（todos.ts、answering.ts）：只看 / 只答本人账号的待办 -----------------------------------------
const TODO_ENTRY: Evidence[] = [
  {
    role: 'impl',
    unit: `${S}/routes.ts#registerSurvey360Routes`,
    anchor: 'registerTodoAnswerRoutes(module, deps, todoEntry())',
  },
  { role: 'impl', unit: `${S}/todos.ts#todoEntry`, anchor: 'AND t.user_id =' },
];
const TODO = '/my/todos/:todoId';
const TODO_ANSWERS: readonly [string, string, string, readonly Evidence[]][] = [
  ['GET', `${TODO}/answer`, "linkRead(deps, entryOf, 'answer'", [LINK_READ]],
  ['GET', `${TODO}/avatars/:attachmentId/content`, "avatarRoute(deps, entryOf, 'answer')", [AVATAR, LINK_READ]],
  ['GET', `${TODO}${TASK}`, 'answerRead(deps, entryOf)', [ANSWER_READ, LINK_READ]],
  ['PUT', `${TODO}${TASK}`, 'answerSave(deps, entryOf)', [ANSWER_SAVE, LINK_WRITE]],
  ['POST', `${TODO}${TASK}/submit`, 'answerSubmit(deps, entryOf)', [ANSWER_SUBMIT, LINK_WRITE]],
  ['POST', `${TODO}${TASK}/page-check`, 'answerPageCheck(deps, entryOf)', [ANSWER_PAGE_CHECK, LINK_WRITE]],
];
const todoRecipient = (at: readonly Evidence[]): Obligation[] => [
  { perm: 'own:survey360.todoRecipient', note: '本人账号的待办（别人的待办与不存在同一 404）', at },
];

// ---- 报告转发的收件人链接（reports.ts registerReportLinkRoutes）：令牌守卫在每个处理函数里 ----------------------------
const REPORT_LINK = `${S}/reports.ts`;
const REPORT_LINK_TOKEN: Evidence[] = [
  {
    role: 'impl',
    unit: `${REPORT_LINK}#registerReportLinkRoutes>resolve`,
    anchor: "if (!tenantId || !isUuid(tenantId) || !token || token.length > 200) fail('NOT_FOUND', '链接无效或已失效')",
  },
  {
    role: 'impl',
    unit: `${REPORT_LINK}#registerReportLinkRoutes>linkOf`,
    anchor: "if (!link) fail('NOT_FOUND', '链接无效或已失效')",
  },
];
const reportLinkToken = (path: string, extra: readonly string[]): Obligation[] => [
  {
    perm: 'guard:survey360.reportLinkToken',
    note: '收件人凭链接令牌访问，不经成员中间件（与作答链接同口径）',
    at: [
      call(`${REPORT_LINK}#route:GET ${path}`, 'const { tenantId, hash } = await resolve(c)'),
      ...extra.map((anchor) => call(`${REPORT_LINK}#route:GET ${path}`, anchor)),
      ...REPORT_LINK_TOKEN,
    ],
  },
];
// F-060：收件人查看报告与下载 PDF 共用 linked（令牌解析 + 报告须在链接清单里），两个入口各调用一次
const LINKED = `${REPORT_LINK}#registerReportLinkRoutes>linked`;
const reportLinkReport = (path: string): Obligation[] => [
  {
    perm: 'guard:survey360.reportLinkToken',
    note: '收件人凭链接令牌访问，不经成员中间件；报告须在本链接的清单里（linked，查看与下载同一处）',
    at: [
      call(`${REPORT_LINK}#route:GET ${path}`, 'await linked(c)'),
      { role: 'impl', unit: LINKED, anchor: 'const { tenantId, hash } = await resolve(c)' },
      { role: 'impl', unit: LINKED, anchor: "if (!link.reportIds.includes(reportId)) fail('NOT_FOUND', '报告不存在')" },
      ...REPORT_LINK_TOKEN,
    ],
  },
];

// ---- 通用网址作答门户（portal.ts，F-076 PR-2a）：登录 / 登出是认证入口，守卫在处理函数里 ------------------------------
// 登录：T1 原子检查与预扣（throttle.admit）→ 事务外恒做一次 KDF → T2 复核（isLoginable，含 hasTask）；登出：按令牌摘要作废。
const PORTAL = `${S}/portal.ts`;
const portalCall = (route: string, anchor: string) => call(`${PORTAL}#route:${route}`, anchor);
const impl = (unit: string, anchor: string): Evidence => ({ role: 'impl', unit, anchor });
const credentialExchange: Obligation[] = [
  {
    perm: 'guard:survey360.credentialExchange',
    note: '序列号 + 密码换取会话：T1 限频检查与预扣、恒做一次 KDF、T2 复核有效评价关系（设计 §3.5、§5.2）',
    at: [
      portalCall('POST /login', 'login(c, deps)'),
      impl(`${PORTAL}#attemptLogin`, 'if (!admission.ok) return rejectionResponse(c, admission.rejection)'),
      impl(`${S}/throttle.ts#admit`, "const ip = judge(await selectRow(tx, tenantId, 'ip', input.ipKey), now, 'ip')"),
      impl(
        `${S}/throttle.ts#admit`,
        "const pair = judge(await selectRow(tx, tenantId, 'pair', input.pairKey), now, 'pair')",
      ),
      impl(
        `${PORTAL}#attemptLogin`,
        'const matched = await verifyPassword(found?.password_hash ?? (await dummyDigest(config.kdf)), key, password)',
      ),
      impl(
        `${S}/credentials.ts#verifyPassword`,
        'const derived = await derive(passwordPrehash(key, normalizedPassword), parsed.salt, parsed.params)',
      ),
      impl(`${PORTAL}#settle`, 'if (link && (await isLoginable(tx, a.config, link)))'),
      impl(
        `${PORTAL}#isLoginable`,
        'return Boolean(activity) && (await hasTask(tx, link.activity_id, link.person_id))',
      ),
    ],
  },
];
const sessionPossession: Obligation[] = [
  {
    perm: 'guard:survey360.sessionPossession',
    note: '登出：只作废与请求头令牌摘要匹配的会话，持有令牌才能作废（设计 §4.1、§5.2）',
    at: [
      portalCall('POST /logout', 'logout(c, deps)'),
      impl(`${PORTAL}#logout`, 'if (tenantId && isUuid(tenantId) && token && token.length <= 200)'),
    ],
  },
];

// PR-2b：六条入口共用会话守卫，任务处理器仍由 answering 注册。
const SESSION: Evidence[] = [
  impl(
    `${PORTAL}#portalTenant`,
    'if (!tenantId || !isUuid(tenantId) || !token || token.length > 200) throw unauthenticated()',
  ),
  impl(`${PORTAL}#portalTenant`, "if (!tenant || tenant.status !== 'active') throw unauthenticated()"),
  impl(`${PORTAL}#sessionEntry`, 'await requireSession(deps, tenant, hash)'),
  impl(`${PORTAL}#requireSession`, 'if (!link) throw unauthenticated()'),
  impl(`${PORTAL}#requireSession`, 'sessionLink(tx, hash, deps.clock, false)'),
  impl(`${PORTAL}#sessionEntry`, 'sessionLink(tx, hash, deps.clock)'),
  impl(`${PORTAL}#sessionLink`, 'if (!activity) return undefined'),
  impl(`${PORTAL}#sessionLink`, 'if (!link) return undefined'),
  impl(
    `${PORTAL}#sessionLink`,
    'if (link.credential_key_versions.some((version) => config.compromisedVersions.has(version))) return undefined',
  ),
  impl(`${PORTAL}#sessionLink`, 'if (!(await hasTask(tx, link.activityId, link.personId))) return undefined'),
];
const SESSION_ROUTES: readonly (readonly [string, string, readonly Evidence[]])[] = [
  ['GET', '/', [portalCall('GET /', "linkRead(deps, sessionEntry(deps), 'answer'"), LINK_READ]],
  [
    'GET',
    '/avatars/:attachmentId/content',
    [
      portalCall('GET /avatars/:attachmentId/content', "avatarRoute(deps, sessionEntry(deps), 'answer')"),
      AVATAR,
      LINK_READ,
    ],
  ],
  ...LINKS.filter(([, path]) => path.startsWith('/tasks')).map(
    ([method, path, anchor, impls]) =>
      [
        method,
        path,
        [
          impl(`${PORTAL}#registerPortalRoutes`, 'registerAnswerRoutes(module, deps, sessionEntry(deps))'),
          call(`${ANSWERING}#route:${method} ${path}`, anchor),
          ...impls.filter((evidence) => evidence !== LINK_ANSWERS),
          method === 'GET' ? LINK_READ : LINK_WRITE,
        ],
      ] as const,
  ),
];

/**
 * 确认链接候选（F-648，DEC-1176）：令牌持有人没有会话，员工信息查看权与数据范围取自确认人挂接的账号
 * （confirmerCandidateFilter：验权与范围解析固定都做），范围为空 / 无账号 / 无查看权 → 空列表。
 */
const candidateEmployee = (entry: string, anchor: string, via: Obligation['at'] = []): Obligation[] =>
  withNeeds(
    [
      {
        perm: `obj:${EMPLOYEE}:view`,
        facts: ['object:object.* 动作'],
        at: [
          call(`${ANSWERING}#route:${entry}`, anchor),
          ...via,
          impl(`${S}/confirm-candidates.ts#confirmerCandidateFilter`, 'const canView = await authorizeInTransaction('),
          impl(
            `${S}/confirm-candidates.ts#confirmerCandidateFilter`,
            "action: 'object.view', resource: PERSONNEL_OBJECT, fields: []",
          ),
          impl(
            `${S}/confirm-candidates.ts#confirmerCandidateFilter`,
            'const resolved = await resolveModuleScopeInTransaction(',
          ),
          EMPLOYEE_CONST,
        ],
      },
    ],
    { [`obj:${EMPLOYEE}:view`]: bound(list('survey360.employeeScope'), SCOPE_AT['survey360.confirmerCandidateScope']) },
  );

const CANDIDATE_EMPLOYEE = candidateEmployee('GET /confirmation/candidates', 'await confirmerCandidateFilter(');
// F-693：添加评价者的 personId / 已挂接员工邮箱 / 上级引用经 confirmerCanSee 复用同一套验权与范围；手工新建外部客户不要，
// 故员工信息查看权登记为条件准入（when:survey360.confirmAppraiserEmployee），不是路由准入（r1 P2-4）
const ADD_APPRAISER_ROUTE = 'POST /confirmation/appraisers';
const ADD_APPRAISER_GUARD = 'survey360.confirmAppraiserEmployee';
const ADD_APPRAISER_CALLS = [
  call(`${ANSWERING}#route:${ADD_APPRAISER_ROUTE}`, 'loadConfirmablePerson(tx, deps, tenant, link, input.personId)'),
  call(`${ANSWERING}#route:${ADD_APPRAISER_ROUTE}`, 'manualAppraiser(tx, ctx, deps, tenant, link, input.person)'),
  impl(`${S}/confirm-candidates.ts#loadConfirmablePerson`, 'await confirmerCanSee('),
  impl(`${S}/confirm-candidates.ts#manualAppraiser`, 'await superiorVisible('),
  impl(`${S}/confirm-candidates.ts#superiorVisible`, 'await confirmerCanSee('),
  impl(`${S}/confirm-candidates.ts#confirmerCanSee`, 'await confirmerCandidateFilter('),
];
const ADD_APPRAISER_EMPLOYEE: Obligation[] = [
  {
    perm: `guard:${ADD_APPRAISER_GUARD}`,
    facts: [`guard:${ADD_APPRAISER_GUARD}`, 'or:survey360.confirmCandidate'],
    at: ADD_APPRAISER_CALLS,
  },
  ...candidateEmployee(
    ADD_APPRAISER_ROUTE,
    'manualAppraiser(tx, ctx, deps, tenant, link, input.person)',
    ADD_APPRAISER_CALLS,
  ).map((o): Obligation => ({
    ...o,
    purpose: `when:${ADD_APPRAISER_GUARD}`,
    note: '只有 personId 与上级是员工才要求；邮箱命中员工直接拒绝；手工新建外部客户不要；同键重放也复核',
  })),
];

export const SURVEY360: RequiredTable = {
  ...Object.fromEntries([...ROUTES, ...PR_B_ROUTES].map((r) => [`${r.method} ${BASE}${r.path}`, obligations(r)])),
  ...Object.fromEntries(
    LINKS.map(([method, path, anchor, impls]) => [
      `${method} /api/survey360/link${path === '/' ? '' : path}`,
      [
        ...(method === 'GET' && path === '/confirmation/candidates' ? CANDIDATE_EMPLOYEE : []),
        ...(method === 'POST' && path === '/confirmation/appraisers' ? ADD_APPRAISER_EMPLOYEE : []),
        {
          perm: 'guard:survey360.linkToken',
          note: '外部评价者凭链接令牌访问，不经成员中间件（DEC-280 / DEC-291 Q2）',
          at: [
            call(`${ANSWERING}#route:${method} ${path}`, anchor),
            ...impls,
            method === 'GET' ? LINK_READ : LINK_WRITE,
            ...LINK_TOKEN,
          ],
        },
      ],
    ]),
  ),
  [`GET ${BASE}/my/todos`]: todoRecipient([call(`${S}/todos.ts#route:GET /my/todos`, 'WHERE t.user_id =')]),
  ...Object.fromEntries(
    TODO_ANSWERS.map(([method, path, anchor, impls]) => [
      `${method} ${BASE}${path}`,
      todoRecipient([call(`${ANSWERING}#route:${method} ${path}`, anchor), ...impls, ...TODO_ENTRY]),
    ]),
  ),
  'GET /api/survey360/report-link': reportLinkToken('/', []),
  'GET /api/survey360/report-link/reports/:reportId': reportLinkReport('/reports/:reportId'),
  'GET /api/survey360/report-link/reports/:reportId/download': reportLinkReport('/reports/:reportId/download'),
  'POST /api/survey360/portal/login': credentialExchange,
  'POST /api/survey360/portal/logout': sessionPossession,
  ...Object.fromEntries(
    SESSION_ROUTES.map(([method, path, at]) => [
      `${method} /api/survey360/portal${path === '/' ? '' : path}`,
      [
        {
          perm: 'guard:survey360.answerSession',
          note: '当前会话、链接、暴露版本与有效关系双检（F-076 §4.2）',
          at: [...at, ...SESSION],
        },
      ],
    ]),
  ),
};
