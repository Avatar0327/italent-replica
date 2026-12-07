import { requireEmployeeTransferReferences } from '../transfer/employee-references.js';
import { withTenant } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { Hono, type Context } from 'hono';
import { AppError, handleError } from '../../errors.js';
import type { TenantRouteDeps, TenantRouteModule } from '../../routes.js';
import type { TenantEnv } from '../../tenant-context.js';
import { jsonBody, pageQuery, revision, runWrite, uuidParam } from '../employment/context.js';
import { EmploymentError } from '../employment/errors.js';
import { createTransfer } from '../transfer/service.js';
import type { CommandGuard } from '../../commands.js';
import {
  grantedSelfServiceButtons,
  requireSelfServiceButtons,
  type SelfAccess,
  selfAccess,
  transferFieldAccess,
} from './access.js';
import {
  applicationStatus,
  currentRecord,
  ownApplication,
  ownApplications,
  ownRecords,
  type OwnApplication,
} from './queries.js';
import { ownDevelopmentChannel } from './development-channel.js';
import { ownTransferInput, ownTransferPreview } from './transfer.js';
import { readTransferCatalog } from '../transfer/configuration.js';
import { discloseOwnRecord } from './disclosure.js';
import { visibleFields } from './field-disclosure.js';
import { referenceChoices } from './references.js';
import { loadEmploymentBusiness } from '../employment/read-model.js';
import { policedSub } from '../../route-policy/index.js';
import { registerSelfApplicationRoutes } from './application-routes.js';
import { ownRequest, projectApplication, requireApplicationAccess } from './application-access.js';
import { SELF_SERVICE_POLICIES } from './policy.js';

export const registerEmployeeSelfServiceRoutes: TenantRouteModule = (router, deps) => {
  // F-039：子应用套本模块登记表（SELF_SERVICE_POLICIES），注册行不变、处理函数不变
  const module = policedSub(router, SELF_SERVICE_POLICIES, () => new Hono<TenantEnv>());
  module.onError((error, c) =>
    error instanceof EmploymentError
      ? c.json({ error: { code: error.code, message: error.message, details: error.details } }, error.status)
      : handleError(error, c),
  );
  registerSelfApplicationRoutes(module, deps);
  registerProfileRoutes(module, deps);
  registerTransferRoutes(module, deps);
  registerApplicationRoutes(module, deps);
  registerDevelopmentChannelRoutes(module, deps);
  router.route('/api/tenant/self-service', module);
};

function registerProfileRoutes(module: Hono<TenantEnv>, deps: TenantRouteDeps) {
  module.get('/profile', async (c) => {
    const self = await selfAccess(c, deps);
    const { record, selfServiceButtons } = await withTenant(deps.db, self.ctx.tenantId, async (tx) => {
      await self.check(tx);
      return {
        record: await currentRecord(tx, self.ctx, self.employee.id),
        selfServiceButtons: await grantedSelfServiceButtons(tx, self.ctx),
      };
    });
    return c.json({
      selfServiceButtons,
      employee: self.employee,
      timezone: self.ctx.timezone,
      today: tenantLocalDate(self.ctx.now, self.ctx.timezone),
      record: record ? await discloseOwnRecord(self, { ...record }) : null,
    });
  });
  module.get('/employees/:id/records', async (c) => {
    const self = await selfAccess(c, deps);
    if (uuidParam(c) !== self.employee.id) throw new AppError('FORBIDDEN', '只能查看本人任职记录');
    const page = pageQuery(c);
    const rows = await withTenant(deps.db, self.ctx.tenantId, async (tx) => {
      await self.check(tx);
      return ownRecords(tx, self.ctx, self.employee.id, page);
    });
    const items = await Promise.all(
      rows.map(async ({ approvalStatus, ...record }) => ({
        ...(await discloseOwnRecord(self, record)),
        approvalStatus,
      })),
    );
    return c.json({ items, page: page.page, pageSize: page.pageSize });
  });
}

function registerTransferRoutes(module: Hono<TenantEnv>, deps: TenantRouteDeps) {
  module.post('/transfer/preview', async (c) => {
    const self = await selfAccess(c, deps);
    const raw = await jsonBody(c);
    const result = await withTenant(deps.db, self.ctx.tenantId, async (tx) => {
      await self.check(tx);
      return ownTransferPreview(tx, self.ctx, self.employee.id, raw, deps);
    });
    return c.json(result);
  });
  module.get('/transfer/references/:code', async (c) => {
    const self = await selfAccess(c, deps);
    const page = pageQuery(c);
    const items = await withTenant(deps.db, self.ctx.tenantId, async (tx) => {
      await self.check(tx);
      return referenceChoices(
        tx,
        deps,
        self.ctx,
        c.req.param('code'),
        c.req.query('asOf') ?? tenantLocalDate(self.ctx.now, self.ctx.timezone),
        c.req.query('name') ?? '',
        page,
        c.req.query('departmentId'),
      );
    });
    return c.json({ items });
  });
  module.post('/transfer', async (c) => {
    const self = await selfAccess(c, deps, revision(c));
    const raw = await jsonBody(c);
    const input = await withTenant(deps.db, self.ctx.tenantId, (tx) => ownTransferInput(tx, self.ctx, raw, deps));
    const commandInput = { employeeId: self.employee.id, input: raw };
    return runWrite(
      c,
      self.deps,
      self.ctx,
      commandInput,
      async (tx, ctx) => ({ status: 201, body: await createTransfer(tx, ctx, self.employee.id, input, deps) }),
      { guard: selfTransferGuard(self, raw, deps) },
    );
  });
}

/**
 * 本人绑定、三个调动按钮（契约 §2.3.1）与字段编辑权在查台账前复核，覆盖首次执行、直接重放和失败后回查。
 * 结果可见性仍由 runWrite 的 authorizeEmploymentResult 复核。
 * 工厂放在这里而不是 access.ts：检查函数留在 access.ts，才能让 F-039 的 delete-precondition 变异体生成。
 */
function selfTransferGuard(self: SelfAccess, raw: unknown, deps: TenantRouteDeps): CommandGuard {
  return {
    before: async (tx) => {
      await self.check(tx);
      await requireSelfServiceButtons(tx, self.ctx);
      const { employment } = await ownTransferInput(tx, self.ctx, raw, deps);
      await requireEmployeeTransferReferences(tx, deps, self.ctx, employment.effectiveDate, employment.fields);
    },
  };
}

async function readSelfApplication(c: Context<TenantEnv>, deps: TenantRouteDeps, item: OwnApplication) {
  const kind = item.applicationKind!;
  const access = await selfAccess(c, deps, 0, kind);
  const record = await withTenant(deps.db, access.ctx.tenantId, async (tx) => {
    await requireApplicationAccess(tx, access, kind);
    return ownRequest(tx, access, kind, item.businessId);
  });
  return { status: applicationStatus(item.state), record: await projectApplication(access, record) };
}

function registerApplicationRoutes(module: Hono<TenantEnv>, deps: TenantRouteDeps) {
  registerApplicationDetailRoute(module, deps);
  module.get('/applications', async (c) => {
    const self = await selfAccess(c, deps);
    const page = pageQuery(c);
    const rows = await withTenant(deps.db, self.ctx.tenantId, async (tx) => {
      await self.check(tx);
      const buttons = (await grantedSelfServiceButtons(tx, self.ctx)).map((button) => button.buttonCode);
      return ownApplications(tx, self.ctx, self.employee.id, page, undefined, buttons);
    });
    const visible = await withTenant(deps.db, self.ctx.tenantId, (tx) => transferFieldAccess(tx, deps, self.ctx));
    const items = await Promise.all(
      rows.map(async ({ state, departmentId, reasonCode, applicationKind, ...item }) => {
        if (applicationKind) {
          const access = await selfAccess(c, deps, 0, applicationKind);
          const projected = await projectApplication(access, {
            effectiveDate: item.effectiveDate,
            fields: { departmentId },
          });
          return {
            ...item,
            ...projected,
            effectiveDate: projected.effectiveDate,
            status: applicationStatus(state),
            category: applicationKind === 'exit' ? '离职申请' : '新增兼职申请',
            initiator: self.employee.name,
            reason: '',
            applicationKind,
          };
        }
        return {
          id: item.id,
          businessId: item.businessId,
          revision: item.revision,
          title: item.title,
          currentHandlers: item.currentHandlers,
          createdAt: item.createdAt,
          ...visibleFields({ effectiveDate: item.effectiveDate }, visible),
          status: applicationStatus(state),
          category: '人事变动',
          initiator: self.employee.name,
          reason:
            reasonCode && visible.has('reasonCode')
              ? await withTenant(
                  deps.db,
                  self.ctx.tenantId,
                  async (tx) =>
                    (await readTransferCatalog(tx, self.ctx.tenantId, item.effectiveDate)).reasons.find(
                      (r) => r.code === reasonCode,
                    )?.name ?? '',
                )
              : '',
          fields: visibleFields({ departmentId }, visible),
        };
      }),
    );
    return c.json({ items, page: page.page, pageSize: page.pageSize });
  });
}

function registerApplicationDetailRoute(module: Hono<TenantEnv>, deps: TenantRouteDeps) {
  module.get('/applications/:id', async (c) => {
    const self = await selfAccess(c, deps);
    const id = uuidParam(c);
    const item = await withTenant(deps.db, self.ctx.tenantId, (tx) =>
      ownApplication(tx, self.ctx, self.employee.id, id),
    );
    if (item.applicationKind) return c.json(await readSelfApplication(c, deps, item));
    const result = await withTenant(deps.db, self.ctx.tenantId, async (tx) => {
      await self.check(tx);
      const item = await ownApplication(tx, self.ctx, self.employee.id, id);
      const business = await loadEmploymentBusiness(
        tx,
        self.ctx.tenantId,
        item.businessId,
        tenantLocalDate(self.ctx.now, self.ctx.timezone),
        self.ctx.scope,
      );
      if (!business) throw new AppError('NOT_FOUND', '申请不存在');
      return { item, business };
    });
    return c.json({
      status: applicationStatus(result.item.state),
      record: await discloseOwnRecord(self, { ...result.business }),
    });
  });
}

/**
 * 员工通道卡片（C1-6）：selfAccess（未绑定 → 403）→ 事务内复核绑定 → 页面权限（ownDevelopmentChannel 内）→ 按本人直接取数。
 * 第二条带 :id 的路径只接受绑定本人（同 /employees/:id/records），别人的员工 ID 403，查询参数不能换人。
 */
function registerDevelopmentChannelRoutes(module: Hono<TenantEnv>, deps: TenantRouteDeps) {
  const card = (self: SelfAccess) =>
    withTenant(deps.db, self.ctx.tenantId, async (tx) => {
      await self.check(tx);
      return ownDevelopmentChannel(tx, self, tenantLocalDate(self.ctx.now, self.ctx.timezone));
    });
  module.get('/development-channel', async (c) => {
    const self = await selfAccess(c, deps);
    return c.json(await card(self));
  });
  module.get('/employees/:id/development-channel', async (c) => {
    const self = await selfAccess(c, deps);
    if (uuidParam(c) !== self.employee.id) throw new AppError('FORBIDDEN', '只能查看本人发展通道');
    return c.json(await card(self));
  });
}
