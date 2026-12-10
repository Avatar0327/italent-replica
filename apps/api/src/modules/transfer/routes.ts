import { requireEmployeeTransferReferences } from './employee-references.js';
import { readManagerReferences } from './manager-references.js';
import { registerManagerRoutes } from './manager-routes.js';
import { rowsOf } from '../employment/record-store.js';
import { requireTransferSource, requireTransferButton } from './access.js';
import { TRANSFER_FORMS } from '@italent/domain';
import { sql, withTenant } from '@italent/db';
import { tenantLocalDate, buttonResource } from '@italent/domain';
import type { Hono, Context } from 'hono';
import { z } from 'zod';
import { requirePermission } from '../../authorization.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantEnv } from '../../tenant-context.js';
import { withEstablishmentConfirmation } from '../employment/activation-checks.js';
import { deleteConfirmed } from '../employment/establishment-confirmation.js';
import {
  readContext,
  readPageContext,
  jsonBody,
  revision,
  uuidParam,
  runWrite,
  trimEmploymentResponse,
  requireEmploymentWrite,
  pageQuery,
} from '../employment/context.js';
import { businessDate } from '../employment/fields.js';
import type { EmploymentContext } from '../employment/types.js';
import { requireBusinessWriteScope } from '../employment/replay-guard.js';
import { getModuleViewableFields, editableModuleFields, authorizeInTransaction } from '../permission/module-access.js';
import { loadOrgSnapshot } from '../org/read-model.js';
import {
  readTransferCatalog,
  readTransferSettings,
  updateTransferSettings,
  resolveTransferForm,
  saveTransferForm,
  type ResolvedTransferForm,
} from './configuration.js';
import { previewTransfer, visiblePartTimes } from './preview.js';
import { preauthorizeLinkage, recheckLinkage, registerTransferLinkageRoutes } from './linkage/routes.js';
import type { LinkageAccess } from './linkage/access.js';
import { dutySubordinateIds } from './linkage/input.js';
import { readTransferDraft, releaseTransferDraft } from './draft-slot.js';
import { sameOrderCreateGuard, sameOrderWriteGuard } from './same-order-guard.js';
import {
  createTransfer,
  normalizeTransferInput,
  requireTransferWrite,
  requireDirectTransfer,
  transferBusinessContext,
} from './service.js';

export function registerTransferRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  registerPersonalEntry(router, deps);
  registerManagerRoutes(router, deps);
  registerDepartmentChoices(router, deps);
  router.post('/transfers/employees/:id/preview', async (c) => {
    const id = uuidParam(c);
    const ctx = await readPageContext(c, deps, 'detail');
    const raw = await jsonBody(c);
    const preview = await withTenant(deps.db, ctx.tenantId, async (tx) => {
      const input = await normalizeTransferInput(tx, ctx, raw);
      return previewTransfer(tx, ctx, id, input);
    });
    const { form, employeeRevision, allowDirectTransfer, allowedActions } = preview.value;
    const viewable = await getModuleViewableFields(deps, ctx, 'TenantBase.EmploymentRecord');
    const visibleForm = await visibleTransferForm(form, viewable, ctx, deps);
    return c.json({
      ...((await trimEmploymentResponse(deps, ctx, preview.value)) as object),
      // 联动取原部门：单独给一份按读者范围读取授权过的部门（before 对受限读者恒为 null，F-640 第 6 轮 P2-2）。
      sourceDepartmentId: viewable === undefined || viewable.has('departmentId') ? preview.sourceDepartmentId : null,
      form: visibleForm,
      ...(preview.value.positionCleared !== undefined
        ? { positionCleared: (viewable === undefined || viewable.has('departmentId')) && preview.value.positionCleared }
        : {}),
      employeeRevision,
      allowDirectTransfer,
      allowedActions,
      ...(preview.partTimes ? { partTimes: visiblePartTimes(preview.partTimes, viewable) } : {}),
      // 不返回不可见字段名或值；仅给前端一个不可提交的配置状态（PR-A P3）。
      requiredFieldsUnavailable:
        preview.requiredDepartmentMissing &&
        (visibleForm.fieldModes['preset:departmentId'] !== 'editable' ||
          (viewable !== undefined && !viewable.has('departmentId'))),
    });
  });
  registerTransferCreate(router, deps);
  registerDraftRoutes(router, deps);
  registerTransferLinkageRoutes(router, deps);
  registerTransferConfiguration(router, deps);
}

/** 发起 / 暂存调动：入口复核 + 命令事务内由统一 guard 重算来源与目标部门例外（same-order-guard.ts）。 */
function registerTransferCreate(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.post('/transfers/employees/:id', async (c) => {
    const id = uuidParam(c);
    const ctx = await readContext(c, deps, 'object.create', revision(c));
    const raw = await jsonBody(c);
    const prepared = await withTenant(deps.db, ctx.tenantId, async (tx) => {
      const input = await normalizeTransferInput(tx, ctx, raw);
      await requireTransferSource(tx, ctx, id, input.initiator);
      await requireTransferWrite({ ...ctx, authorize: authorizeInTransaction(deps.authorize, tx) }, input);
      const preview = await previewTransfer(tx, ctx, id, input);
      if (input.employment.mode === 'direct') await requireDirectTransfer(tx, preview.context);
      return {
        input,
        context: preview.context,
        targetDepartmentId: preview.value.fields.departmentId ?? null,
      };
    });
    await requireTransferWrite(prepared.context, prepared.input);
    const linkageInput = { employeeId: id, operation: 'create' as const, options: prepared.input.linkage };
    await preauthorizeLinkage(c, deps, prepared.context, linkageInput);
    // 执行体用守卫在封口后重新解析的合同范围（recheckLinkage），不沿用上面命令外解析的快照。
    let linkageAccess: LinkageAccess | undefined;
    return runWrite(
      c,
      deps,
      prepared.context,
      raw,
      async (tx, context) => ({
        status: 201,
        body: await createTransfer(
          tx,
          context,
          id,
          {
            ...prepared.input,
            // 守卫必先于执行体跑；万一没跑，带联动时按空范围走（合同变更 404），不放行。
            linkageAccess: linkageAccess ?? (prepared.input.linkage ? {} : undefined),
          },
          deps,
        ),
      }),
      {
        // 命令事务内按当前授权重过对象 / 来源 / 字段写权限，来源与目标部门例外按当前范围重算（统一 guard）
        guard: sameOrderCreateGuard(deps, prepared.context, {
          receiptNames: true, // 调动专用入口：只发起 / 覆盖暂存调动单（DEC-1000）
          employeeId: id,
          input: prepared.input,
          targetDepartmentId: prepared.targetDepartmentId,
          // 与 createTransfer 取的参与者一致：新带入下属 + 职责转交下属（F-560，先取锁再读授权）。
          extraParticipants: [
            ...(prepared.input.employment.fields.addedSubordinateIds ?? []),
            ...dutySubordinateIds(prepared.input.linkage),
          ],
          authorize: async (tx, scoped) => {
            await requirePermission(scoped.authorize!, {
              ...scoped,
              action: 'object.create',
              resource: scoped.objectCode!,
              fields: [],
            });
            await requireTransferSource(tx, scoped, id, prepared.input.initiator);
            await requireTransferWrite(scoped, prepared.input);
            if (prepared.input.employment.mode === 'direct') await requireDirectTransfer(tx, scoped);
          },
          afterTarget: async (tx, scoped) => {
            if (prepared.input.initiator === 'employee') {
              const { effectiveDate, fields } = prepared.input.employment;
              await requireEmployeeTransferReferences(tx, deps, scoped, effectiveDate, fields);
            }
            linkageAccess = await recheckLinkage(deps, tx, scoped, linkageInput);
          },
        }),
      },
    );
  });
}

/**
 * F-181a：他人调动申请的暂存单按（经办人 × 员工）一份。读口只返回元数据（按任职记录字段查看权投影），单据内容仍读
 * GET /businesses/:id；清除 = 删暂存单，走与 DELETE /businesses/:id 同一条删除授权链（对象删除权 + Employment.Delete +
 * 同单来源 transferBusinessContext + 写入口径范围），并绑定读口给的单号与 revision，被新暂存替换后的旧页面清除得 409。
 */
function registerDraftRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get('/transfers/employees/:id/draft', async (c) => {
    const id = uuidParam(c);
    const ctx = await readPageContext(c, deps, 'detail');
    const draft = await withTenant(deps.db, ctx.tenantId, async (tx) => {
      await requireTransferSource(tx, ctx, id, 'hr');
      return readTransferDraft(tx, ctx, id);
    });
    return c.json({ draft: draft ? await trimEmploymentResponse(deps, ctx, draft) : null });
  });
  router.delete('/transfers/employees/:id/draft/:businessId', async (c) => {
    const id = uuidParam(c);
    const businessId = uuidParam(c, 'businessId');
    const base = await readContext(c, deps, 'object.delete', revision(c));
    const ctx = await withTenant(deps.db, base.tenantId, (tx) =>
      transferBusinessContext(tx, base, businessId, 'before-command'),
    );
    await requireEmploymentWrite(ctx, 'delete', {}, 'Employment.Delete');
    await authorizeBusinessWrite(deps, ctx, businessId, id);
    const confirmed = await deleteConfirmed(c);
    return runWrite(
      c,
      deps,
      ctx,
      { employeeId: id, businessId, ...(confirmed === undefined ? {} : { confirmed }) },
      async (tx, context) => {
        const checked = await transferBusinessContext(
          tx,
          { ...context, transferTarget: undefined },
          businessId,
          'command',
        );
        const confirmable = withEstablishmentConfirmation(checked, confirmed);
        const deleted = await releaseTransferDraft(tx, confirmable, id, { businessId, revision: ctx.expectedRevision });
        if (!deleted) throw new AppError('NOT_FOUND', '没有可清除的暂存单');
        return { status: 200, body: deleted };
      },
      {
        // 命令事务内按当前授权重过删除授权链（调动同单写统一 guard：来源 / 范围 / 目标例外都在命令内重算）
        guard: sameOrderWriteGuard(deps, ctx, {
          receiptNames: true, // 调动专用入口，恒为调动单（DEC-1000）
          businessId,
          employeeId: id,
          authorize: (_tx, scoped) => requireEmploymentWrite(scoped, 'delete', {}, 'Employment.Delete'),
        }),
      },
    );
  });
}

/** 同 employment/routes.ts 的入口复核：写入口径范围（与 DELETE /businesses/:id 同一判定 requireBusinessWriteScope）。 */
const authorizeBusinessWrite = (deps: TenantRouteDeps, ctx: EmploymentContext, id: string, employeeId: string) =>
  withTenant(deps.db, ctx.tenantId, (tx) => requireBusinessWriteScope(tx, deps.authorize, ctx, id, employeeId));

function registerDepartmentChoices(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get('/transfers/departments', async (c) => {
    const ctx = await readPageContext(c, deps, 'detail');
    const permitted = await Promise.all(
      ['Transfer.Hr', 'Transfer.Manager', 'Transfer.Self'].map((button) =>
        deps.authorize({
          ...ctx,
          action: 'object.button',
          resource: buttonResource('TenantBase.EmploymentRecord', button, 'detail'),
        }),
      ),
    );
    if (!ctx.scope?.hasDataPermission || !permitted.some(Boolean)) throw new AppError('FORBIDDEN', '无权选择调动部门');
    const viewable = await getModuleViewableFields(deps, ctx, 'TenantBase.EmploymentRecord');
    if (viewable && !viewable.has('departmentId')) throw new AppError('FORBIDDEN', '无权查看调动部门');
    const effectiveDate = businessDate(c.req.query('effectiveDate') ?? tenantLocalDate(ctx.now, ctx.timezone));
    const page = pageQuery(c);
    const items = await withTenant(deps.db, ctx.tenantId, async (tx) => {
      const form = await resolveTransferForm(
        tx,
        ctx.tenantId,
        c.req.query('formId') ?? 'TenantBase.TransferMultiFormView',
      );
      const settings = await readTransferSettings(tx, ctx.tenantId);
      if (permitted[1] && !permitted[0]) return readManagerReferences(tx, ctx, 'departmentId', { effectiveDate }, page);
      const organizations = await loadOrgSnapshot(tx, ctx.tenantId, effectiveDate, page, {
        includeDisabled: false,
        ...(form.isStandard && settings.unrestrictTargetDepartment ? {} : { scope: ctx.scope }),
      });
      return organizations.map(({ id, name, code }) => ({ id, name, code }));
    });
    return c.json({ items, page: page.page, pageSize: page.pageSize });
  });
}

async function visibleTransferForm(
  form: ResolvedTransferForm,
  viewable: ReadonlySet<string> | undefined,
  ctx: Awaited<ReturnType<typeof readPageContext>>,
  deps: TenantRouteDeps,
) {
  if (viewable === undefined) return form;
  const editable = await withTenant(deps.db, ctx.tenantId, (tx) =>
    editableModuleFields(deps.authorize, tx, ctx, 'TenantBase.EmploymentRecord'),
  );
  const modes = await Promise.all(
    Object.entries(form.fieldModes)
      .filter(([code]) => viewable.has(code.replace(/^preset:/, '')))
      .map(async ([code, mode]) => [
        code,
        mode === 'editable' &&
        !(editable
          ? editable.has(code.replace(/^preset:/, ''))
          : await deps.authorize({
              ...ctx,
              action: 'object.create',
              resource: 'TenantBase.EmploymentRecord',
              fields: [code.replace(/^preset:/, '')],
            }))
          ? 'readonly'
          : mode,
      ]),
  );
  return {
    ...form,
    fieldModes: Object.fromEntries(modes),
    excludedAutofillFields: form.excludedAutofillFields.filter((code) => viewable.has(code)),
    customFields: form.customFields.filter((field) => viewable.has(`custom:${field.id}`)),
  };
}

function registerTransferConfiguration(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get('/transfers/settings', async (c) => {
    const ctx = await configurationContext(c, deps, false);
    const settings = await withTenant(deps.db, ctx.tenantId, (tx) => readTransferSettings(tx, ctx.tenantId));
    return c.json(await trimEmploymentResponse(deps, ctx, settings));
  });
  router.put('/transfers/settings', async (c) => {
    const ctx = await configurationContext(c, deps, true);
    const input = parse(
      z.strictObject({ unrestrictTargetDepartment: z.boolean(), autoPopulate: z.boolean() }),
      await jsonBody(c),
    );
    await requireEmploymentWrite(ctx, 'update', input, undefined, 'TenantBase.EmploymentSettings');
    return runWrite(c, deps, ctx, input, async (tx, context) => ({
      status: 200,
      body: await updateTransferSettings(tx, context, input),
    }));
  });
  router.put('/transfers/forms/:formId', async (c) => {
    const ctx = await configurationContext(c, deps, true);
    const input = parse(
      z.strictObject({
        name: z.string().trim().min(1).max(200),
        group: z.literal('transfer').nullable(),
        processCode: z.string().trim().min(1).max(100).optional(),
        fieldModes: z.record(z.string(), z.enum(['editable', 'readonly', 'hidden', 'absent'])),
      }),
      await jsonBody(c),
    );
    const formId = parse(z.string().trim().min(1).max(100), c.req.param('formId'));
    return runWrite(c, deps, ctx, { id: formId, ...input }, async (tx, context) => ({
      status: 200,
      body: await saveTransferForm(tx, context, { id: formId, ...input }),
    }));
  });
}

function configurationContext(c: Context<TenantEnv>, deps: TenantRouteDeps, write: boolean) {
  return readContext(
    c,
    deps,
    write ? 'tenant.employment.configuration.write' : 'object.view',
    write ? revision(c) : 0,
    undefined,
    'TenantBase.EmploymentSettings',
  );
}
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', '调动配置字段不合法', parsed.error.issues);
  return parsed.data;
}

function registerPersonalEntry(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get('/transfers/self', async (c) => {
    const ctx = await readPageContext(c, deps, 'detail');
    await requireTransferButton(ctx, 'employee');
    const items = await withTenant(deps.db, ctx.tenantId, async (tx) => {
      const [employee] = rowsOf<{ id: string; name: string; code: string | null; revision: number }>(
        await tx.execute(sql`
        SELECT e.id,e.name,e.code,e.revision FROM permission_user_person_links l
        JOIN employment_employees e ON e.tenant_id=l.tenant_id AND e.id=l.employee_id
        WHERE l.tenant_id=${ctx.tenantId} AND l.user_id=${ctx.userId}::uuid
      `),
      );
      if (!employee) throw new AppError('FORBIDDEN', '当前用户未绑定员工');
      await requireTransferSource(tx, ctx, employee.id, 'employee');
      return [employee];
    });
    return c.json({ items });
  });
  router.get('/transfers/catalog', async (c) => {
    const ctx = await readPageContext(c, deps, 'detail');
    const today = tenantLocalDate(ctx.now, ctx.timezone);
    const effectiveDate = businessDate(c.req.query('effectiveDate') ?? today);
    const catalog = await withTenant(deps.db, ctx.tenantId, (tx) =>
      readTransferCatalog(tx, ctx.tenantId, effectiveDate),
    );
    if (c.req.query('initiator') === 'employee') {
      await requireTransferButton(ctx, 'employee');
      return c.json({
        ...catalog,
        today,
        types: catalog.types.flatMap((type) => {
          const formId = type.formId.replace('TenantBase.', 'TenantBase.Personal');
          return TRANSFER_FORMS.some((form) => form.id === formId) ? [{ ...type, formId }] : [];
        }),
      });
    }
    const viewable = await getModuleViewableFields(deps, ctx, 'TenantBase.EmploymentRecord');
    const editable = await withTenant(deps.db, ctx.tenantId, (tx) =>
      editableModuleFields(deps.authorize, tx, ctx, 'TenantBase.EmploymentRecord'),
    );
    return c.json({
      ...catalog,
      today,
      ...(viewable ? { viewableFields: [...viewable] } : {}),
      ...(editable ? { editableFields: [...editable] } : {}),
    });
  });
}
