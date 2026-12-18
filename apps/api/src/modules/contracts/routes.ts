import { AppError, handleError } from '../../errors.js';
import { pgErrorCode, sql, withTenant, contractTypes, contractCompanies, type Tx } from '@italent/db';
import { CONTRACT_OBJECT, buttonResource, contractAction } from '@italent/domain';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { mapErrorsUnder } from '../../audit/request-context.js';
import { requirePermission } from '../../authorization.js';
import { runCommand, type CommandResult } from '../../commands.js';
import type { TenantRouteDeps, TenantRouteModule } from '../../routes.js';
import { tenantOf, type TenantEnv } from '../../tenant-context.js';
import { pageQuery, revision, uuidParam } from '../job/context.js';
import { EMPLOYMENT_OBJECT, jsonBody } from '../employment/context.js';
import {
  resolveModuleScope,
  resolveModuleScopeInTransaction,
  getModuleViewableFields,
  getModuleViewableFieldsInTransaction,
  authorizeInTransaction,
} from '../permission/module-access.js';
import { requireObjectWrite } from '../permission/object-write.js';
import { checkFields, checkOperationScope, checkScope, rowsOf, type ContractContext } from './context.js';
import { deleteRule, rulesPage, saveMaster, saveRule, saveSettings, settings } from './configuration.js';
import { commandSchema, parse } from './input.js';
import {
  batchCommands,
  createCommand,
  loadContract,
  loadRequest,
  portfolioRevision,
  type ContractRequest,
} from './service.js';
import { LIVE_VIEW, openContentRead } from '../approval/frozen-read.js';
import { capViewable } from '../approval/handling-content.js';
import { projectRequestView, submittedView } from './frozen.js';
import { listContracts } from './queries.js';
import { assertSortViewable, parseListQuery } from './list-query.js';
import { contractDetail, employeeContracts } from './detail.js';
import {
  checkImportScope,
  errorsCsv,
  type ImportError,
  importContracts,
  importSchema,
  previewImport,
} from './imports.js';
import { cancelFailedRequest } from './recovery.js';
import { registerMergedTodos } from './todos.js';
import { auditActor } from '../../system-actor.js';
import { rawImportRows, rawUuid, recordOperationLog, withFailedImportLog } from '../../audit/record.js';
import { policedSub } from '../../route-policy/index.js';
import { CONTRACT_POLICIES } from './policy.js';
import { hasContractMasterListScope } from './master-list.js';

type C = Context<TenantEnv>;
export async function routeContext(c: C, deps: TenantRouteDeps, object = CONTRACT_OBJECT, write = false) {
  const tenant = tenantOf(c);
  const ctx: ContractContext = {
    ...tenant,
    now: deps.clock(),
    commandId: '',
    expectedRevision: write ? revision(c) : 0,
    authorize: deps.authorize,
    fields: {
      viewable: (tx, userId, objectCode) =>
        getModuleViewableFieldsInTransaction(deps, { ...tenant, userId }, objectCode, tx),
    },
    scope: await resolveModuleScope(deps, tenant, undefined, object, `${object}.list`),
  };
  if (!write)
    await requirePermission(deps.authorize, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      action: 'object.view',
      resource: object,
    });
  return ctx;
}
/** 删除类回执 { id, deleted: true } 只回显调用方已给出的对象 ID，不属于对象字段，不参与字段裁剪。 */
function isReceipt(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const keys = Object.keys(value).sort();
  return (
    keys.length === 2 && keys[0] === 'deleted' && keys[1] === 'id' && (value as { deleted: unknown }).deleted === true
  );
}
async function trim(deps: TenantRouteDeps, ctx: ContractContext, object: string, value: unknown): Promise<unknown> {
  return trimWithFields(value, await getModuleViewableFields(deps, ctx, object));
}
/** trim 的纯投影部分：调用方已在事务内查出可见字段时直接用它，不在 withTenant 里再经授权器取字段（会重入根事务）。 */
function trimWithFields(value: unknown, fields: ReadonlySet<string> | undefined): unknown {
  if (fields === undefined || isReceipt(value)) return value;
  function project(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(project);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, item]) => {
        if (['items', 'versions'].includes(key)) return [[key, project(item)]];
        // 任职摘要在生成处已按任职对象的查看字段裁剪（trimEmployment），这里原样带出
        if (key === 'employment') return [[key, item]];
        if (key === 'customFields')
          return [
            [key, Object.fromEntries(Object.entries(item as object).filter(([id]) => fields!.has(`custom:${id}`)))],
          ];
        if (['page', 'pageSize', 'hasDataPermission', 'count', 'total'].includes(key) || fields!.has(key))
          return [[key, item]];
        return [];
      }),
    );
  }
  return project(value);
}
/** 任职摘要按任职对象的查看字段裁剪；没有字段限制时原样返回。 */
export async function trimEmployment<T extends Record<string, unknown> | null>(
  deps: TenantRouteDeps,
  ctx: ContractContext,
  value: T,
): Promise<T> {
  if (!value) return value;
  const fields = await getModuleViewableFields(deps, ctx, EMPLOYMENT_OBJECT);
  if (fields === undefined) return value;
  const visible = Object.entries(value).filter(([key]) => fields.has(key));
  return (visible.length ? Object.fromEntries(visible) : null) as T;
}
function requireMasterScope(ctx: ContractContext, object: string) {
  if (['TenantBase.ContractType', 'TenantBase.ContractCompany'].includes(object) && !ctx.scope?.all)
    throw new AppError('NOT_FOUND', '合同主数据不存在');
}
export async function write(
  c: C,
  deps: TenantRouteDeps,
  ctx: ContractContext,
  input: unknown,
  execute: (tx: Tx, ctx: ContractContext) => Promise<CommandResult>,
  object = CONTRACT_OBJECT,
) {
  requireMasterScope(ctx, object);
  const result = await runCommand(deps.db, ctx, {
    id: c.req.header('idempotency-key'),
    fingerprint: { method: c.req.method, path: c.req.path, revision: ctx.expectedRevision, input },
    execute: async (tx, commandId) => {
      const current = {
        ...ctx,
        commandId,
        authorize: authorizeInTransaction(deps.authorize, tx),
        scope: await resolveModuleScopeInTransaction(deps, ctx, tx, object, `${object}.list`),
      };
      requireMasterScope(current, object);
      return execute(tx, current);
    },
  });
  ctx = { ...ctx, scope: await resolveModuleScope(deps, ctx, undefined, object, `${object}.list`) };
  requireMasterScope(ctx, object);
  // 台账重放按当前权限裁剪，并重新验证每个结果的员工范围。
  if (object === CONTRACT_OBJECT)
    await withTenant(deps.db, ctx.tenantId, async (tx) => {
      const check = async (value: unknown): Promise<void> => {
        if (!value || typeof value !== 'object') return;
        if (Array.isArray(value)) {
          for (const item of value) await check(item);
          return;
        }
        const row = value as Record<string, unknown>;
        if (typeof row.employeeId === 'string')
          await checkScope(tx, ctx, row.employeeId, typeof row.createdBy === 'string' ? row.createdBy : undefined);
        if (row.items) await check(row.items);
      };
      await check(result.body);
    });
  return c.json(await trim(deps, ctx, object, result.body), result.status);
}
function contractDbError(error: unknown): unknown {
  const code = pgErrorCode(error);
  if (code === '23505') return new AppError('CONFLICT', '合同编号或主数据编码已存在');
  if (['40P01', '40001', '55P03'].includes(code ?? '')) {
    return new AppError('REVISION_CONFLICT', '数据正在变更，请刷新后显式重提');
  }
  return error;
}

export const registerContractRoutes: TenantRouteModule = (router, deps) => {
  // F-039：子应用套本模块登记表（CONTRACT_POLICIES），注册行不变、处理函数不变
  const module = policedSub(router, CONTRACT_POLICIES, () => new Hono<TenantEnv>());
  // 映射同时登记给失败命令审计，审计记实际响应状态（F-598 第 3 轮）
  mapErrorsUnder('/api/tenant/contracts', contractDbError);
  module.onError((error, c) => handleError(contractDbError(error) as Error, c));
  module.get('/', async (c) => {
    const ctx = await routeContext(c, deps);
    const page = pageQuery(c);
    const query = parseListQuery(c.req.query());
    assertSortViewable(query, await getModuleViewableFields(deps, ctx, CONTRACT_OBJECT));
    const { items, total } = await withTenant(deps.db, ctx.tenantId, (tx) =>
      listContracts(tx, ctx, query, page.limit, page.offset),
    );
    const rows =
      query.view === 'missing'
        ? await Promise.all(
            (items as { employment: Record<string, unknown> | null }[]).map(async (row) => ({
              ...row,
              employment: await trimEmployment(deps, ctx, row.employment),
            })),
          )
        : items;
    return c.json(
      await trim(deps, ctx, CONTRACT_OBJECT, {
        items: rows,
        total,
        page: page.page,
        pageSize: page.pageSize,
        hasDataPermission: ctx.scope?.hasDataPermission ?? false,
      }),
    );
  });
  module.get('/employees/:id/revision', async (c) => {
    const ctx = await routeContext(c, deps);
    return c.json(
      await withTenant(deps.db, ctx.tenantId, async (tx) => {
        const id = uuidParam(c);
        await checkScope(tx, ctx, id);
        return { revision: await portfolioRevision(tx, ctx.tenantId, id) };
      }),
    );
  });
  module.get('/records/:id', async (c) => {
    const ctx = await routeContext(c, deps);
    const value = await withTenant(deps.db, ctx.tenantId, (tx) => contractDetail(tx, ctx, uuidParam(c)));
    return c.json(
      await trim(deps, ctx, CONTRACT_OBJECT, {
        ...value,
        employment: await trimEmployment(deps, ctx, value.employment),
      }),
    );
  });
  // F-128 A8：某员工全部合同摘要；权限与 records/:id 相同（逐条按员工 + 创建人判可见）
  module.get('/employees/:id/contracts', async (c) => {
    const ctx = await routeContext(c, deps);
    const items = await withTenant(deps.db, ctx.tenantId, (tx) => employeeContracts(tx, ctx, uuidParam(c)));
    return c.json(await trim(deps, ctx, CONTRACT_OBJECT, { items }));
  });
  registerCommands(module, deps);
  registerConfiguration(module, deps);
  registerImports(module, deps);
  registerFailures(module, deps);
  registerMergedTodos(module, deps);
  router.route('/api/tenant/contracts', module);
};
function registerCommands(module: Hono<TenantEnv>, deps: TenantRouteDeps) {
  module.post('/commands', async (c) => {
    const ctx = await routeContext(c, deps, CONTRACT_OBJECT, true);
    const input = parse(commandSchema, await jsonBody(c));
    await checkFields(ctx, input.operation === 'create' ? 'create' : 'update', input.fields);
    await requirePermission(deps.authorize, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      action: 'object.button',
      resource: buttonResource(
        CONTRACT_OBJECT,
        contractAction(input.operation, input.mode),
        input.operation === 'create' ? 'list' : 'detail',
      ),
    });
    await withTenant(deps.db, ctx.tenantId, async (tx) => {
      const target = input.targetId ? await loadContract(tx, ctx.tenantId, input.targetId) : null;
      await checkOperationScope(tx, ctx, input, target);
    });
    return write(c, deps, ctx, input, async (tx, context) => ({
      status: 201,
      body: await createCommand(tx, context, input),
    }));
  });
  module.post('/batch', async (c) => {
    const ctx = await routeContext(c, deps, CONTRACT_OBJECT, true);
    const input = parse(
      z.strictObject({
        items: z
          .array(z.strictObject({ revision: z.int().min(0), command: commandSchema }))
          .min(1)
          .max(100),
      }),
      await jsonBody(c),
    );
    for (const row of input.items) {
      await checkFields(ctx, row.command.operation === 'create' ? 'create' : 'update', row.command.fields);
      await requirePermission(deps.authorize, {
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        action: 'object.button',
        resource: buttonResource(
          CONTRACT_OBJECT,
          contractAction(row.command.operation, row.command.mode),
          row.command.operation === 'create' ? 'list' : 'detail',
        ),
      });
      await withTenant(deps.db, ctx.tenantId, async (tx) => {
        const target = row.command.targetId ? await loadContract(tx, ctx.tenantId, row.command.targetId) : null;
        await checkOperationScope(tx, ctx, row.command, target);
      });
    }
    return write(c, deps, ctx, input, async (tx, context) => ({
      status: 200,
      body: await batchCommands(tx, context, input.items),
    }));
  });
}
function registerConfiguration(module: Hono<TenantEnv>, deps: TenantRouteDeps) {
  module.get('/settings', async (c) => {
    const ctx = await routeContext(c, deps, 'TenantBase.ContractSettings');
    return c.json(
      await trim(
        deps,
        ctx,
        'TenantBase.ContractSettings',
        await withTenant(deps.db, ctx.tenantId, (tx) => settings(tx, ctx.tenantId)),
      ),
    );
  });
  module.put('/settings', async (c) => {
    const object = 'TenantBase.ContractSettings';
    const ctx = await routeContext(c, deps, object, true);
    const input = (await jsonBody(c)) as Record<string, unknown>;
    await requireObjectWrite(deps.authorize, ctx, { objectCode: object, operation: 'update', payload: input });
    return write(
      c,
      deps,
      ctx,
      input,
      async (tx, ctx) => ({ status: 200, body: await saveSettings(tx, ctx, input) }),
      object,
    );
  });
  module.get('/rules', async (c) => {
    const object = 'TenantBase.ContractRenewalRule';
    const ctx = await routeContext(c, deps, object);
    const page = pageQuery(c);
    const { items, total } = await withTenant(deps.db, ctx.tenantId, (tx) =>
      rulesPage(tx, ctx.tenantId, page.limit, page.offset),
    );
    return c.json(await trim(deps, ctx, object, { items, total, page: page.page, pageSize: page.pageSize }));
  });
  // F-128 A16：删除规则；配置对象没有“删除”数据操作，沿用 update 判定（与保存同一把配置锁、同一 revision 口径）
  module.delete('/rules/:id', async (c) => {
    const object = 'TenantBase.ContractRenewalRule';
    const ctx = await routeContext(c, deps, object, true);
    const id = uuidParam(c);
    await requireObjectWrite(deps.authorize, ctx, { objectCode: object, operation: 'update', payload: {} });
    return write(
      c,
      deps,
      ctx,
      { id },
      async (tx, ctx) => ({ status: 200, body: await deleteRule(tx, ctx, id) }),
      object,
    );
  });
  for (const path of ['/rules', '/rules/:id'])
    module.on(path.endsWith(':id') ? 'PUT' : 'POST', path, async (c) => {
      const object = 'TenantBase.ContractRenewalRule';
      const ctx = await routeContext(c, deps, object, true);
      const input = (await jsonBody(c)) as Record<string, unknown>;
      const id = c.req.param('id') ? uuidParam(c) : undefined;
      await requireObjectWrite(deps.authorize, ctx, {
        objectCode: object,
        operation: id ? 'update' : 'create',
        payload: input,
      });
      return write(
        c,
        deps,
        ctx,
        input,
        async (tx, ctx) => ({ status: id ? 200 : 201, body: await saveRule(tx, ctx, input, id) }),
        object,
      );
    });
  registerMasters(module, deps);
}
function registerMasters(module: Hono<TenantEnv>, deps: TenantRouteDeps) {
  for (const kind of ['types', 'companies'] as const) {
    const object = kind === 'types' ? 'TenantBase.ContractType' : 'TenantBase.ContractCompany';
    const table = kind === 'types' ? contractTypes : contractCompanies;
    module.get(`/master-data/${kind}`, async (c) => {
      const ctx = await routeContext(c, deps, object);
      const page = pageQuery(c);
      const items = await withTenant(deps.db, ctx.tenantId, (tx) =>
        tx
          .select()
          .from(table)
          .where(sql`${table.tenantId}=${ctx.tenantId} AND ${hasContractMasterListScope(ctx.scope)}`)
          .orderBy(...(kind === 'types' ? [contractTypes.displayOrder, contractTypes.code] : [table.id]))
          .limit(page.limit)
          .offset(page.offset),
      );
      return c.json(await trim(deps, ctx, object, { items }));
    });
    for (const suffix of ['', '/:id'])
      module.on(suffix ? 'PUT' : 'POST', `/master-data/${kind}${suffix}`, async (c) => {
        const ctx = await routeContext(c, deps, object, true);
        const input = (await jsonBody(c)) as Record<string, unknown>;
        await requireObjectWrite(deps.authorize, ctx, {
          objectCode: object,
          operation: suffix ? 'update' : 'create',
          payload: input,
        });
        return write(
          c,
          deps,
          ctx,
          input,
          async (tx, ctx) => ({
            status: suffix ? 200 : 201,
            body: await saveMaster(tx, ctx, kind, input, suffix ? uuidParam(c) : undefined),
          }),
          object,
        );
      });
  }
}
function registerImports(module: Hono<TenantEnv>, deps: TenantRouteDeps) {
  for (const suffix of ['', '/preview', '/errors'])
    module.post(`/imports${suffix}`, async (c) => {
      const ctx = await routeContext(c, deps, CONTRACT_OBJECT, true);
      const raw = await jsonBody(c);
      await requirePermission(deps.authorize, {
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        action: 'object.button',
        resource: buttonResource(CONTRACT_OBJECT, 'import', 'list'),
      });
      if (suffix) return importPreview(c, deps, ctx, raw, suffix);
      // DEC-199 / PR #75 第三轮 P2-3：格式、字段权限与范围校验失败同样是导入任务失败，整批留任务级日志
      const rows = rawImportRows(raw);
      const task = {
        ...ctx,
        commandId: c.req.header('idempotency-key'),
        objectType: CONTRACT_OBJECT,
        total: rows.length,
        anchors: rows.map((row) => ({ employeeId: rawUuid(row.employeeId) })),
      };
      return withFailedImportLog(deps.db, task, async () => {
        const input = await authorizeImport(deps, ctx, raw);
        return write(c, deps, ctx, input, async (tx, ctx) => ({
          status: 200,
          body: await importContracts(tx, ctx, input),
        }));
      });
    });
}

type RouteContext = Awaited<ReturnType<typeof routeContext>>;

/** 导入按钮之后的校验（格式、字段权限、批量范围、初始化的删除权），预览、下载错误报告与导入共用。 */
async function authorizeImport(deps: TenantRouteDeps, ctx: RouteContext, raw: unknown) {
  const input = parse(importSchema, raw);
  for (const row of input.rows) {
    await checkFields(ctx, ['edit', 'change'].includes(input.mode) ? 'update' : 'create', row.fields);
  }
  await withTenant(deps.db, ctx.tenantId, (tx) => checkImportScope(tx, ctx, input));
  if (input.mode === 'initialize')
    await requirePermission(deps.authorize, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      action: 'object.delete',
      resource: CONTRACT_OBJECT,
    });
  return input;
}

async function importPreview(
  c: Context<TenantEnv>,
  deps: TenantRouteDeps,
  ctx: RouteContext,
  raw: unknown,
  suffix: string,
) {
  const envelope = parse(importSchema.extend({ rows: z.array(z.unknown()).min(1).max(10000) }), raw);
  const formatting = envelope.rows.flatMap((row, index) => {
    const result = importSchema.shape.rows.element.safeParse(row);
    return result.success ? [] : [{ row: index + 1, code: 'VALIDATION_FAILED', message: '行格式或字段值不合法' }];
  });
  if (suffix === '/errors' && formatting.length) return downloadErrors(c, deps, ctx, formatting, rawImportRows(raw));
  const input = await authorizeImport(deps, ctx, raw);
  const result = await withTenant(deps.db, ctx.tenantId, (tx) => previewImport(tx, ctx, input, suffix === '/preview'));
  if (suffix !== '/errors') return c.json(result);
  return downloadErrors(c, deps, ctx, result.errors, input.rows);
}

/** R1-T16：错误报告下载是读取，不经命令台账；下载记录单独一个事务写入对象操作日志（逐行归属见第三轮 P1-2）。 */
async function downloadErrors(
  c: Context<TenantEnv>,
  deps: TenantRouteDeps,
  ctx: RouteContext,
  errors: readonly ImportError[],
  rows: readonly { readonly employeeId?: unknown }[],
) {
  await withTenant(deps.db, ctx.tenantId, (tx) =>
    recordOperationLog(tx, {
      tenantId: ctx.tenantId,
      actorUserId: auditActor(ctx.userId),
      behavior: 'download',
      objectType: CONTRACT_OBJECT,
      successCount: errors.length,
      failureCount: 0,
      summary: `下载合同导入错误报告（${errors.length}条）`,
      attachment: { fileName: 'contract-import-errors.csv', contentType: 'text/csv' },
      items: errors.map((error, rowIndex) => ({
        rowIndex,
        outcome: 'succeeded' as const,
        employeeId: rawUuid(rows[error.row - 1]?.employeeId),
      })),
      occurredAt: deps.clock(),
    }),
  );
  c.header('Content-Type', 'text/csv; charset=utf-8');
  c.header('Content-Disposition', 'attachment; filename="contract-import-errors.csv"');
  return c.body(errorsCsv(errors));
}

function registerFailures(module: Hono<TenantEnv>, deps: TenantRouteDeps) {
  module.post('/requests/:id/cancel', async (c) => {
    const ctx = await routeContext(c, deps, CONTRACT_OBJECT, true);
    const id = uuidParam(c);
    const input = parse(z.strictObject({}), await jsonBody(c));
    await requireObjectWrite(deps.authorize, ctx, { objectCode: CONTRACT_OBJECT, operation: 'update', payload: {} });
    await requirePermission(deps.authorize, {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      action: 'object.button',
      resource: buttonResource(CONTRACT_OBJECT, 'withdraw', 'detail'),
    });
    await withTenant(deps.db, ctx.tenantId, async (tx) => {
      const request = await loadRequest(tx, ctx.tenantId, id);
      await checkScope(tx, ctx, request.employeeId, request.createdBy);
    });
    return write(c, deps, ctx, input, async (tx, context) => ({
      status: 200,
      body: await cancelFailedRequest(tx, context, id),
    }));
  });
  module.get('/failures', async (c) => {
    const ctx = await routeContext(c, deps);
    const page = pageQuery(c);
    const { employmentVisibilitySql } = await import('../employment/visibility.js');
    const predicate = ctx.scope
      ? employmentVisibilitySql(ctx.scope, {
          department: sql`NULL::uuid`,
          employee: sql`a.employee_id`,
          creator: sql`CASE WHEN a.kind IN ('activate','quarantine') THEN (SELECT q.created_by FROM contract_requests q
        WHERE q.tenant_id=a.tenant_id AND q.id=a.object_id) ELSE (SELECT r.created_by FROM contract_records r
        WHERE r.tenant_id=a.tenant_id AND r.id=a.object_id) END`,
        })
      : sql`false`;
    const items = await withTenant(deps.db, ctx.tenantId, (tx) =>
      tx.execute(sql`SELECT a.* FROM contract_job_attempts a
      WHERE a.tenant_id=${ctx.tenantId} AND a.state IN ('failed','unknown') AND ${predicate}
        AND (a.kind NOT IN ('activate','quarantine') OR EXISTS (SELECT 1 FROM contract_requests q
          WHERE q.tenant_id=a.tenant_id AND q.id=a.object_id
            AND (q.status='approved' OR (a.kind='quarantine' AND q.status IN ('in_review','returned')))))
      ORDER BY a.created_at DESC LIMIT ${page.limit} OFFSET ${page.offset}`),
    );
    return c.json({ items: rowsOf(items) });
  });
  // F-476 P5：已办人读办理时冻结的申请内容（不套用现数据范围，DEC-834④；业务字段取三重交集，非业务键取办理上限 ∩
  // 当前字段权）；其余读现值。事务内只用本事务查出的 viewable 投影，不再经授权器取字段（R2 P2-2）。
  module.get('/requests/:id', async (c) => {
    const ctx = await routeContext(c, deps);
    const id = uuidParam(c);
    const body = await withTenant(deps.db, ctx.tenantId, async (tx) => {
      const content = await openContentRead<ContractRequest>(tx, deps, ctx, 'contract', id, CONTRACT_OBJECT);
      const bound = { ...deps, authorize: authorizeInTransaction(deps.authorize, tx) };
      const viewable = await getModuleViewableFieldsInTransaction(bound, ctx, CONTRACT_OBJECT, tx);
      if (content?.frozen)
        return {
          ...projectRequestView(content.frozen.ext, capViewable(viewable, content.ceiling), content.fields),
          contentView: content.contentView,
        };
      const { submittedFields, ...request } = await loadRequest(tx, ctx.tenantId, id);
      await checkScope(tx, ctx, request.employeeId, request.createdBy);
      // 申请元数据沿用现读 trim；提交载荷容器不在字段目录里，按同一投影契约在容器内部裁
      return {
        ...(trimWithFields(request, viewable) as object),
        ...(submittedFields ? { submittedFields: submittedView(submittedFields, viewable) } : {}),
        contentView: content?.contentView ?? LIVE_VIEW,
      };
    });
    return c.json(body);
  });
}
