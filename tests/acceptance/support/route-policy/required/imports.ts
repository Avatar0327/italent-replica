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
          unit: source + '/import-routes.ts#registered',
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

export const IMPORTS: RequiredTable = {
  'GET /api/tenant/imports/batches': historyObligations(),
  'GET /api/tenant/imports/batches/:id/rows': readObligations(
    batches + '/:id/rows',
    'projectImportResults(tx, ctx, id, undefined,',
  ),
};
