import type { Evidence, Obligation, RequiredTable } from './types.js';

const source = 'apps/api/src/modules/employment';
const access = source + '/import-access.ts#requireImportBatch';
const projection = source + '/import-projection.ts#projectImportResults';
const batches = '/api/tenant/imports/batches';

function readObligations(path: string, anchor: string): Obligation[] {
  const call: Evidence = { role: 'call', unit: source + '/import-routes.ts#route:GET ' + path, anchor };
  const check: Evidence = {
    role: 'impl',
    unit: projection,
    anchor: "await requireImportBatch(tx, ctx, batchId, 'rows')",
  };
  const kind: Evidence = {
    role: 'scope',
    unit: access,
    anchor: 'await kinds.get(kind).canReadTenantResults?.(tx, { ...ctx, authorize })',
  };
  const exitScope: Evidence = {
    role: 'scope',
    unit: source + '/import-access.ts#authorizeExit',
    anchor: 'if (!(await resolveModuleScopeInTransaction(ctx, ctx, tx, code)).all) return false',
  };
  const conditional = {
    purpose: 'when:imports.kind',
    need: { scope: 'guard', guard: 'imports.kind' },
  } as const;
  return [
    {
      perm: 'own:imports.submitter',
      at: [call, check, { role: 'impl', unit: access, anchor: 'if (!audit && submittedBy !== userId) throw missing' }],
    },
    {
      perm: 'guard:imports.kind',
      note: '§8.2 逐批复核类型授权和整租户结果范围，分项行按表 3 投影。',
      at: [
        call,
        check,
        kind,
        {
          role: 'scope',
          unit: source + '/import-access.ts#registered',
          anchor: 'readObjects.every((key) => ctx.authorities.has(key))',
        },
        {
          role: 'impl',
          unit: access,
          anchor: 'await kinds.get(kind).authorize({ tx, tenantId, submittedBy, batchId })',
        },
        {
          role: 'scope',
          unit: source + '/import-projection.ts#projectRowResult',
          anchor: "await auth.scopePredicate({ id: targetId, access: old ? 'write' : 'read' })",
        },
      ],
    },
    {
      perm: 'admin:other_settings',
      ...conditional,
      facts: ['admin:admin.*'],
      at: [call, check, kind, { role: 'impl', unit: access, anchor: "action: 'admin.other_settings'" }],
    },
    {
      perm: 'obj:TenantBase.EmploymentRecord:create',
      ...conditional,
      facts: ['object:object.* 动作'],
      at: [
        call,
        check,
        exitScope,
        {
          role: 'impl',
          unit: source + '/import-access.ts#authorizeExit',
          anchor: "action: 'object.create', resource: EMPLOYMENT_OBJECT",
        },
      ],
    },
    {
      perm: 'btn:TenantBase.EmploymentRecord#Employment.DimissionImport@list',
      ...conditional,
      at: [
        call,
        check,
        exitScope,
        { role: 'impl', unit: source + '/import-access.ts#authorizeExit', anchor: 'await requireExitImportButton(' },
        {
          role: 'impl',
          unit: source + '/exit-import-file.ts#requireExitImportButton',
          anchor: "await requireEmploymentWrite(ctx, 'create', {}, EXIT_IMPORT_BUTTON,",
        },
      ],
    },
  ];
}

// 列表对成员开放。按 kind 复核的是每条记录的披露资格，而非取得空列表的资格。
function historyObligations(): Obligation[] {
  const checks = readObligations(batches, 'history(tx, ctx, c)');
  const disclosure = { purpose: 'disclosure:batch', need: { scope: 'none' } } as const;
  return [
    {
      ...disclosure,
      perm: 'own:imports.submitter',
      at: [
        ...checks[0]!.at,
        {
          role: 'scope',
          unit: source + '/import-routes.ts#history',
          anchor: 'const type = await requireImportBatch(tx, ctx, id,',
        },
      ],
    },
    {
      ...disclosure,
      perm: 'guard:imports.kind',
      facts: ['admin:admin.*', 'object:object.* 动作'],
      at: [
        {
          role: 'call',
          unit: source + '/import-routes.ts#history',
          anchor: "await requireImportBatch(tx, ctx, id, 'rows')",
        },
        ...checks.slice(1).flatMap((check) => check.at.filter((evidence) => evidence.role !== 'call')),
      ],
    },
  ];
}

function overwriteObligations(): Obligation[] {
  const path = batches + '/:id/overwrites';
  const anchor = "await requireImportBatch(tx, ctx, id, 'overwrites')";
  const route = source + '/import-routes.ts#route:GET ' + path;
  const unit = source + '/import-overwrites.ts#overwritePage';
  const call: Evidence = { role: 'call', unit: route, anchor };
  const facts = ['or:imports.overwriteReader'];
  const disclosure: Evidence[] = [
    { role: 'impl', unit: route, anchor: 'const bound = tenantDepsInTransaction(deps, tx)' },
    { role: 'impl', unit: route, anchor: 'const viewer = await auditViewer(bound, ctx)' },
    { role: 'scope', unit, anchor: 'eq(links.batchId, id), viewer.dataChanges' },
    { role: 'scope', unit, anchor: "await auth.scopePredicate({ id: targetId, access: 'read' })" },
    { role: 'impl', unit, anchor: 'await viewer.redact(tx, [event])' },
    { role: 'impl', unit, anchor: 'viewer.fieldsOf(row.objectType, row.action, row.linkagePaths, row)' },
    { role: 'impl', unit, anchor: 'visibleChanges(changes, allowed)' },
  ];
  // 与 rows 共用 requireImportBatch 内的类型分支，但不经过整行投影。
  const checks = readObligations(path, anchor).map((check) => ({
    ...check,
    at: check.at.filter((entry) => entry.unit !== projection),
  }));
  return [
    { ...checks[0]!, or: 'reader:submitter', facts, at: [...checks[0]!.at, ...disclosure] },
    {
      perm: 'admin:audit_log',
      or: 'reader:audit',
      facts: [...facts, 'admin:admin.*'],
      need: { scope: 'list', predicate: 'audit.visibility' },
      at: [
        call,
        ...disclosure,
        {
          role: 'impl',
          unit: access,
          anchor: "op === 'overwrites' && (await authorize({ ...ctx, action: 'admin.audit_log' }))",
        },
      ],
    },
    {
      perm: 'guard:imports.kind',
      at: [
        call,
        { role: 'scope', unit: route, anchor: "if (kind === 'exit' || !registered(ctx, kind))" },
        {
          role: 'scope',
          unit: access,
          anchor: 'await kinds.get(kind).canReadTenantResults?.(tx, { ...ctx, authorize })',
        },
        {
          role: 'impl',
          unit: access,
          anchor: 'await kinds.get(kind).authorize({ tx, tenantId, submittedBy, batchId })',
        },
        { role: 'scope', unit, anchor: "await importAuthority(tx, ctx, object, 'view')" },
      ],
    },
    ...checks.slice(2),
  ];
}

function writeObligations(method: 'PUT' | 'POST', op: 'decisions' | 'execute'): Obligation[] {
  const path = batches + '/:id/' + op;
  const unit = source + '/import-writes.ts#writeBatch';
  const decide = source + '/import-writes.ts#decide';
  const route = source + '/import-routes.ts#route:' + method + ' ' + path;
  const anchor = `writeBatch(c, deps.db, reader(c), c.req.param('id'), '${op}')`;
  const common: Evidence[] = [
    { role: 'call', unit: route, anchor },
    { role: 'impl', unit, anchor: 'guard: { before: admit, replayed: admit, conflicted: admit }' },
    { role: 'impl', unit, anchor: 'await requireImportBatch(tx, ctx, id, op)' },
    { role: 'scope', unit: access, anchor: "if (op === 'decisions' || op === 'execute')" },
    { role: 'scope', unit: access, anchor: "if (kind === 'exit' || !registered(ctx, kind)) throw missing" },
    { role: 'impl', unit, anchor: 'voidRef: id' },
  ];
  // 与读取共用提交人、类型和对象登记校验。写入口在调用类型授权之前拒绝离职与缺登记批次。
  return readObligations(path, anchor).map((check) => {
    const at = [
      ...common,
      ...check.at.filter(
        (e) =>
          e.role !== 'call' && e.unit !== projection && (op === 'decisions' || !e.unit.endsWith('#projectRowResult')),
      ),
    ];
    if (check.perm !== 'guard:imports.kind') return { ...check, at };
    if (op === 'decisions')
      at.push(
        {
          role: 'scope',
          unit: decide,
          anchor: "await projectImportResults(tx, ctx, id, undefined, { status: 'pending' })",
        },
        { role: 'impl', unit: decide, anchor: 'await handler.canOverwrite?.(tx, ctx, overwrites)' },
        { role: 'scope', unit: decide, anchor: 'if (overwrites.some((row) => !permitted.has(key(row))))' },
      );
    return { ...check, at, note: '§8.2 仅提交人。勾选按投影与现权，执行只提交批次。' };
  });
}

const columns = source + '/import-columns.ts#importColumnAccess';
const columnEvidence: Evidence[] = [
  { role: 'scope', unit: columns, anchor: 'await getModuleViewableFieldsInTransaction(ctx, ctx, object, tx)' },
  { role: 'impl', unit: columns, anchor: 'if (rights.get(object)?.has(field)) visible.add(letter)' },
];
const reasonEvidence: Evidence = {
  role: 'impl',
  unit: source + '/import-columns.ts#visibleReason',
  anchor: "visible.has(column) ? reason : 'FIELD_HIDDEN'",
};

function rowObligations(): Obligation[] {
  const path = batches + '/:id/rows';
  const checks = readObligations(path, 'projectImportResults(tx, ctx, id, undefined,');
  const row = source + '/import-projection.ts#projectRows';
  const trim: Evidence[] = [
    { role: 'impl', unit: source + '/import-routes.ts#route:GET ' + path, anchor: 'trimReasons: true' },
    { role: 'scope', unit: row, anchor: 'visibleReason(visible, error.reason, error.column)' },
    { role: 'scope', unit: row, anchor: 'visibleReason(visible, row.causeReason, origin?.column)' },
    ...columnEvidence,
    reasonEvidence,
  ];
  return checks.map((check) => ({ ...check, at: [...check.at, ...trim] }));
}

function fileObligations(op: 'error-file' | 'receipt-file' | 'source-file'): Obligation[] {
  const path = batches + '/:id/' + op;
  const unit = source + '/import-download.ts#';
  const checks = readObligations(path, `downloadImport(deps, reader(c), c.req.param('id'), '${op}')`);
  const download: Evidence[] = [
    { role: 'impl', unit: unit + 'downloadImport', anchor: 'const bound = tenantDepsInTransaction(deps, tx)' },
    { role: 'impl', unit: unit + 'loadFileBatch', anchor: 'await requireImportBatch(tx, ctx, id, op)' },
    { role: 'scope', unit: unit + 'loadFileBatch', anchor: "if (kind === 'exit' || !registered(ctx, kind))" },
    {
      role: 'scope',
      unit: unit + 'generateFile',
      anchor: 'await projectImportResults(tx, ctx, id, undefined, { file: true })',
    },
    {
      role: 'scope',
      unit: unit + 'generateFile',
      anchor: "visible.has(letter) ? (values[letter] ?? '') : hidden",
    },
    ...columnEvidence,
  ];
  if (op !== 'source-file')
    download.push(reasonEvidence, {
      role: 'scope',
      unit: unit + 'generateFile',
      anchor: 'handler.reasonText(visibleReason(visible, reason, column))',
    });
  if (op === 'receipt-file')
    download.push(
      { role: 'impl', unit: unit + 'overwriteNames', anchor: 'await auditViewer(bound, ctx)' },
      {
        role: 'scope',
        unit: unit + 'overwriteNames',
        anchor: 'await overwritePage(tx, ctx, handler, id, viewer, undefined, Number.MAX_SAFE_INTEGER)',
      },
    );
  // 静态探测在下载路径只观测到 admin.*，离职准入仍保留 requireImportBatch 的完整证据。
  return checks.map((check) => ({
    ...check,
    facts: check.perm === 'admin:other_settings' ? ['admin:admin.*'] : [],
    at: [...check.at, ...download],
  }));
}

export const IMPORTS: RequiredTable = {
  'GET /api/tenant/imports/batches/:id/error-file': fileObligations('error-file'),
  'GET /api/tenant/imports/batches/:id/receipt-file': fileObligations('receipt-file'),
  'GET /api/tenant/imports/batches/:id/source-file': fileObligations('source-file'),
  'PUT /api/tenant/imports/batches/:id/decisions': writeObligations('PUT', 'decisions'),
  'POST /api/tenant/imports/batches/:id/execute': writeObligations('POST', 'execute'),
  'GET /api/tenant/imports/batches/:id/overwrites': overwriteObligations(),
  'GET /api/tenant/imports/batches': historyObligations(),
  'GET /api/tenant/imports/batches/:id/rows': rowObligations(),
};
