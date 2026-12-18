import { registerOrderCodeRoutes } from './order-code-routes.js';
import { registerCustomFieldRoutes } from './custom-field-routes.js';
import { sql, withTenant } from '@italent/db';
import { PERSONNEL_OBJECT, SUBSETS, tenantLocalDate, type SubsetKind } from '@italent/domain';
import type { Hono } from 'hono';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantEnv } from '../../tenant-context.js';
import { pageQuery, revision, uuidParam } from '../job/context.js';
import { resolveModuleScope } from '../permission/module-access.js';
import { getModuleViewableFields } from '../permission/module-access.js';
import { access, preflight, trim, trimWithFields, type AccessContext } from './access.js';
import { readEmployee, readTenure } from './employee-read.js';
import { appendEmployee } from './employee-write.js';
import { body, safe, write } from './http.js';
import { listEmployees, listFieldVisibility, listOptions, listSubsets, trimSubset, UNSORTED } from './lists.js';
import { registerSubsetAttachmentRoutes } from './subset-attachment-routes.js';
import { registerSubsetRoutes } from './subset-routes.js';
import { registerChangeRequestRoutes } from './request-routes.js';
import { camel, rows } from './store.js';
import { presetPayload, requireLocalDefinitions, writePayload, type PersonnelCustomFields } from './custom-fields.js';
import { dateValue, employeeInput, parse } from './validation.js';
import { registerPersonnelHooks } from '../employment/personnel-hooks.js';
import { currentPersonName } from './employee-projection.js';
import { syncEmploymentHistory } from './employment-sync.js';
import { expandSubsetAttachments } from '../attachments/subset-read.js';
import { registerAttachment } from './attachments.js';
import { z } from 'zod';

const base = '/api/tenant/personnel/employees';
export function registerPersonnelRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  registerOrderCodeRoutes(router, deps);
  registerCustomFieldRoutes(router, deps);
  registerPersonnelHooks({ currentName: currentPersonName, sync: syncEmploymentHistory });
  router.get(base, (c) =>
    safe(async () => {
      const ctx = await access(c, deps, PERSONNEL_OBJECT, 'view', {}, undefined, 0, 'list');
      const page = pageQuery(c);
      const options = await listOptions(c, deps, ctx);
      const fields = await getModuleViewableFields(deps, ctx, PERSONNEL_OBJECT);
      const items = await withTenant(deps.db, ctx.tenantId, (tx) => listEmployees(tx, ctx, page, options));
      return c.json({
        items: items.map((r) => trimWithFields(r, fields)),
        page: page.page,
        pageSize: page.pageSize,
        hasDataPermission: ctx.scope.hasDataPermission,
      });
    }),
  );
  router.get(`${base}/:id`, (c) =>
    safe(async () => {
      const ctx = await access(c, deps, PERSONNEL_OBJECT, 'view');
      const id = uuidParam(c);
      await preflight(deps, ctx, id);
      const employee = await withTenant(deps.db, ctx.tenantId, async (tx) => ({
        ...(await readEmployee(tx, ctx, id)),
        ...(await readTenure(tx, ctx, id, tenantLocalDate(ctx.now, ctx.timezone))),
      }));
      const result = await trim(deps, ctx, PERSONNEL_OBJECT, employee);
      if (c.req.query('includeSubsets') === 'true') result.subsets = await nestedSubsets(deps, ctx, id);
      return c.json(result);
    }),
  );
  router.patch(`${base}/:id`, (c) =>
    safe(async () => {
      const input = employeeInput(await body(c), { allowNativeRegion: true });
      // 授权分两步（第 2 轮 P2-4）：access 先按预置字段查对象权限与人员范围；write() 内先验自定义字段 ID 合法（400），
      // 再用展开后的载荷（customFields → custom:<id>）逐字段查编辑权（403）。幂等指纹与落库用原始输入。
      const payload = writePayload(input);
      const ctx = await access(c, deps, PERSONNEL_OBJECT, 'update', presetPayload(input), 'update', revision(c));
      const id = uuidParam(c);
      return write(
        c,
        deps,
        ctx,
        id,
        'update',
        payload,
        async (tx, ctx) => {
          await appendEmployee(tx, ctx, id, input);
          return readEmployee(tx, ctx, id);
        },
        'update',
        input,
        (tx) => requireLocalDefinitions(tx, ctx.tenantId, input.customFields as PersonnelCustomFields | undefined),
      );
    }),
  );
  registerAttachmentRegistration(router, deps);
  registerEmployeeReads(router, deps);
  registerSubsetRoutes(router, deps);
  registerSubsetAttachmentRoutes(router, deps);
  registerChangeRequestRoutes(router, deps);
}
function registerAttachmentRegistration(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.post(`${base}/:id/attachments`, (c) =>
    safe(async () => {
      const schema = z
        .object({
          purpose: z.string().min(1).max(100),
          filename: z.string().min(1).max(255),
          contentType: z.string().min(1).max(100),
          byteSize: z.number().int().nonnegative(),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .strict();
      const input = parse(schema, await body(c));
      const ctx = await access(c, deps, PERSONNEL_OBJECT, 'update', {}, 'update', revision(c));
      const employeeId = uuidParam(c);
      // DEC-067：命令指纹带上解析后的请求体，同键异体才会报 IDEMPOTENCY_CONFLICT；字段授权载荷仍为空对象
      return write(
        c,
        deps,
        ctx,
        employeeId,
        'update',
        {},
        (tx, command) => registerAttachment(tx, command, employeeId, input),
        'update',
        input,
      );
    }),
  );
}
function registerEmployeeReads(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get(`${base}/:id/tenure`, (c) =>
    safe(async () => {
      const ctx = await access(c, deps, PERSONNEL_OBJECT, 'view');
      const id = uuidParam(c);
      await preflight(deps, ctx, id);
      const asOf = dateValue(c.req.query('asOf') ?? tenantLocalDate(ctx.now, ctx.timezone));
      const result = await withTenant(deps.db, ctx.tenantId, (tx) => readTenure(tx, ctx, id, asOf));
      return c.json(await trim(deps, ctx, PERSONNEL_OBJECT, result));
    }),
  );
  router.get(`${base}/:id/history`, (c) =>
    safe(async () => {
      const ctx = await access(c, deps, PERSONNEL_OBJECT, 'view', {}, 'history');
      const id = uuidParam(c);
      await preflight(deps, ctx, id);
      const page = pageQuery(c);
      const items = await withTenant(deps.db, ctx.tenantId, async (tx) =>
        rows(
          await tx.execute(sql`
      SELECT * FROM personnel_employee_versions WHERE tenant_id=${ctx.tenantId} AND employee_id=${id}::uuid
      ORDER BY revision DESC LIMIT ${page.limit} OFFSET ${page.offset}`),
        ).map(camel),
      );
      const fields = await getModuleViewableFields(deps, ctx, PERSONNEL_OBJECT);
      return c.json({
        items: items.map((r) => trimWithFields(r, fields)),
        page: page.page,
        pageSize: page.pageSize,
      });
    }),
  );
}
async function nestedSubsets(deps: TenantRouteDeps, ctx: AccessContext, id: string) {
  const result: Record<string, unknown> = {};
  for (const kind of Object.keys(SUBSETS) as SubsetKind[]) {
    const objectCode = SUBSETS[kind].objectCode;
    if (!(await deps.authorize({ ...ctx, action: 'object.view', resource: objectCode }))) continue;
    const scope = await resolveModuleScope(deps, ctx, undefined, objectCode, `${objectCode}.list`);
    const context = { ...ctx, objectCode, scope };
    const fields = await listFieldVisibility(deps, context);
    const items = await withTenant(deps.db, ctx.tenantId, async (tx) =>
      expandSubsetAttachments(
        tx,
        ctx.tenantId,
        kind,
        await listSubsets(tx, context, kind, { limit: 50, offset: 0 }, UNSORTED, id),
      ),
    );
    result[kind] = { items: items.map((row) => trimSubset(row, fields)), pageSize: 50 };
  }
  return result;
}
