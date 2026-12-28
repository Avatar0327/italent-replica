import { registerVariableRoutes } from './variable-routes.js';
import { registerMatrixRoutes } from './matrix-routes.js';
import { listMyApplications, myApplicationsQuery } from './my-applications.js';
import { readCarrierAttachment, respondAttachment as respondAttachmentBytes } from '../attachments/carrier-read.js';
import { listTodoCards, todoCardsQuery } from './todo-cards.js';
import { todoForm, todoSummary } from './todo-summary.js';
/**
 * 审批中心路由（R1-T07）：/api/tenant/approval/*。写请求带 If-Match 与 Idempotency-Key，业务 + 审计 + outbox 同事务；
 * 字段权限与数据范围在事务外解析（授权器自带事务），命令内只做有界读写。
 */
import { designerSourcesQuery, listDesignerSources } from './designer-sources.js';
import { capForeign, foreignVisibility, viewableWithForeign } from './foreign-fields.js';
import {
  pgErrorCode,
  registerMembershipPrelockHook,
  registerMembershipRevokeHook,
  type Tx,
  withTenant,
} from '@italent/db';
import {
  ADD_SIGN_TYPES,
  APPROVAL_PROCESS_OBJECT,
  APPROVAL_TYPES,
  APPROVER_EXPRESSIONS,
  BUSINESS_EXIT_CODES,
  MAX_ADD_SIGNERS,
  OFFER_OBJECT,
  PERSONNEL_OBJECT,
} from '@italent/domain';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { mapErrors } from '../../audit/request-context.js';
import { runWholeCommand } from '../org-adjustment/whole-command.js';
import { type CommandGuard, type CommandResult } from '../../commands.js';
import { pauseDisclosureHandler } from '../org-adjustment/pause-disclosure.js';
import type { TenantRouteDeps, TenantRouteModule } from '../../routes.js';
import { tenantOf, type TenantContext, type TenantEnv } from '../../tenant-context.js';
import { registerEmploymentApprovalHooks } from '../employment/approval-hooks.js';
import { pageQuery, parseBody, revision, uuidParam as rawUuidParam } from '../job/context.js';
import {
  getModuleViewableFields,
  getModuleViewableFieldsInTransaction,
  trimModuleResponse,
} from '../permission/module-access.js';
import { requireObjectWrite } from '../permission/object-write.js';
import { registerPersonnelApprovalHooks } from '../personnel/approval-hooks.js';
import {
  adminScope,
  adminTargetScope,
  isProcessAdmin,
  requireCurrentSourcesAdmin,
  requireProcessButton,
  requireProcessView,
  requireResubmitRight,
  requireWithdrawRight,
  resubmitGuard,
  withdrawGuard,
  approvalEditGuard,
} from './access.js';
import {
  addSign,
  adminAct,
  approveTask,
  cancel,
  disagreeTask,
  editTask,
  jumpTask,
  rejectTask,
  rejectToPreviousTask,
  resubmit,
  transferTask,
  urge,
  withdraw,
  type Outcome,
} from './actions.js';
import { enrichProcessView } from './auto-variables.js';
import { designerPeopleQuery, listDesignerPeople } from './designer-people.js';
import { ADAPTERS } from './adapters.js';
import { approvalError, canonicalId, type ApprovalContext, type FieldAccess } from './context.js';
import { approvalTypeOf, createSchema, definitionSchema, toDefinition } from './definition-input.js';
import {
  createProcess,
  discardProcess,
  installPresets,
  listProcesses,
  loadProcess,
  newVersion,
  publishProcess,
  replaceDraft,
} from './definitions.js';
import { loadPathFacts } from './detail-path.js';
import {
  detailView,
  namedForm,
  capturedAttachmentsOf,
  disclosedFields,
  projectLog,
  readDetail,
  recordsHidden,
  visibleTasks,
  type DetailData,
  type Viewer,
} from './disclosure.js';
import { capViewable, foreignCeilingOf, profileCeilingOf } from './handling-content.js';
import { copySend, retrieveTask } from './node-actions.js';
import { startOrResume } from './engine.js';
import {
  discloseHandover,
  handoverExceptionAdmin,
  prelockOnDeactivation,
  takeOverOnDeactivation,
  type HandoverResult,
} from './handover.js';
import { listAdminLogs, listInstances, listNotifications, listTodos } from './queries.js';
import { materialNoticeReader } from '../onboarding/material-work-notices.js';
import { simulateByObject, simulateProcess } from './simulation.js';
import {
  activeInstanceOf,
  taskAssigneeOf,
  loadInstance,
  pageLogs,
  pageTasks,
  type LogView,
  type TaskRow,
} from './store.js';
import { policedSub } from '../../route-policy/index.js';
import { APPROVAL_POLICIES } from './policy.js';
import { typedContentOf } from './typed-content.js';

type C = Context<TenantEnv>;

/** 按授权器解析任意用户对业务对象的可查看字段（同人自动跳过前的盲审要看候选审批人的权限，清单 5）。 */
function fieldAccess(deps: TenantRouteDeps, ctx: TenantContext): FieldAccess {
  return {
    viewable: (tx, userId, objectCode) =>
      getModuleViewableFieldsInTransaction(deps, { ...ctx, userId }, objectCode, tx),
    foreignVisible: (tx, userId, field) => foreignVisibility(deps, { ...ctx, userId }, tx)(field),
  };
}

/** 本模块的租户上下文：租户与用户 ID 按数据库 UUID 语义规范化（context.canonicalId，P2-1）。 */
function tenantCtx(c: C): TenantContext {
  const tenant = tenantOf(c);
  return { ...tenant, tenantId: canonicalId(tenant.tenantId), userId: canonicalId(tenant.userId) };
}

/** 请求体里的用户 ID：同样按数据库 UUID 语义规范化。 */
const userIdInput = z.uuid().transform(canonicalId);

/** 路径里的实例 / 任务 / 流程 ID 同样规范化（与库里取出的 ID 按字符串比较时不因大小写错位）。 */
function uuidParam(c: C, name?: string): string {
  return canonicalId(rawUuidParam(c, name));
}

function readCtx(c: C, deps: TenantRouteDeps): ApprovalContext {
  const tenant = tenantCtx(c);
  return { ...tenant, now: deps.clock(), commandId: '', expectedRevision: 0, fields: fieldAccess(deps, tenant) };
}

function writeCtx(c: C, deps: TenantRouteDeps): ApprovalContext {
  return {
    ...readCtx(c, deps),
    expectedRevision: revision(c),
    exitEditAuthorize: deps.authorize,
    lateRebuildAuthorize: deps.authorize,
    handlingAuthorize: deps.authorize,
  };
}

/** 锁冲突（死锁、序列化失败、锁超时）返回可识别的 409，由客户端刷新后显式重提，不自动盲重试（清单 11）。 */
const LOCK_CONFLICTS = new Set(['40P01', '40001', '55P03']);

async function command(
  c: C,
  deps: TenantRouteDeps,
  ctx: ApprovalContext,
  input: unknown,
  execute: (tx: Tx, ctx: ApprovalContext) => Promise<CommandResult>,
  guard?: CommandGuard,
) {
  return mapErrors(lockConflict, () =>
    runWholeCommand(deps.db, ctx, {
      id: c.req.header('idempotency-key'),
      fingerprint: { method: c.req.method, path: c.req.path, revision: ctx.expectedRevision, input },
      ...(guard ? { guard } : {}),
      execute: (tx, commandId) => execute(tx, { ...ctx, commandId }),
    }),
  );
}

function lockConflict(error: unknown): unknown {
  if (!LOCK_CONFLICTS.has(pgErrorCode(error) ?? '')) return error;
  return approvalError('CONFLICT', 'APPROVAL_CONCURRENT_CONFLICT', '单据正被他人处理，请刷新后重试');
}

/**
 * 带编辑字段的办理命令：给适配器一个授权记录收集口，成功后把首次编辑的新旧两侧并进命令台账的结果体
 * （第 4 轮 P2-2）；响应只取 `instanceId`，多出的字段不外露，同键重放按它重判。
 */
function recordingEdits(
  fields: Readonly<Record<string, unknown>> | undefined,
  run: (tx: Tx, ctx: ApprovalContext) => Promise<CommandResult>,
): (tx: Tx, ctx: ApprovalContext) => Promise<CommandResult> {
  if (!fields || !Object.keys(fields).length) return run;
  return async (tx, ctx) => {
    const editRecords: unknown[] = [];
    const result = await run(tx, { ...ctx, editRecords });
    if (result.status !== 200 || !editRecords.length) return result;
    return { ...result, body: { ...(result.body as object), editRecords } };
  };
}

/** 查看人的两个管理员按钮各自的实例范围（第四轮 N8：详情逐按钮公布动作）。 */
async function viewerOf(deps: TenantRouteDeps, ctx: TenantContext): Promise<Viewer> {
  return {
    userId: ctx.userId,
    transferScope: await adminScope(deps, ctx, ['adminTransfer']),
    interveneScope: await adminScope(deps, ctx, ['adminIntervene']),
  };
}

/**
 * 详情可见字段：业务对象的字段查看权，加上表单带出的员工档案只读字段按员工信息对象的查看权（DEC-122）。
 * undefined = 不受字段权限约束。
 */
async function detailViewable(deps: TenantRouteDeps, ctx: TenantContext, data: DetailData) {
  // R1-T10：嵌套的合同字段按合同对象、范围与字段判断（PR #74 第三轮 P1-1）。
  const viewable = await ownViewable(deps, ctx, data);
  return withTenant(deps.db, ctx.tenantId, (tx) =>
    viewableWithForeign(
      data.snapshot,
      viewable,
      capForeign(foreignVisibility(deps, ctx, tx), foreignCeilingOf(data.content)),
    ),
  );
}

async function ownViewable(deps: TenantRouteDeps, ctx: TenantContext, data: DetailData, tx?: Tx) {
  const fields = (object: string) =>
    tx ? getModuleViewableFieldsInTransaction(deps, ctx, object, tx) : getModuleViewableFields(deps, ctx, object);
  const base = await fields(data.snapshot.fieldObjectCode);
  const profileFields = data.snapshot.profileFields;
  if (!profileFields.length) return base;
  // 员工档案只读字段：当前字段权 ∩ 办理时上限（F-511，已办读冻结份时；现值读不设限）
  const profile = capViewable(await fields(PERSONNEL_OBJECT), profileCeilingOf(data.content));
  if (base === undefined && profile === undefined) return undefined;
  const own = base ?? new Set(Object.keys(data.snapshot.values).filter((field) => !profileFields.includes(field)));
  return new Set([...own, ...profileFields.filter((field) => profile === undefined || profile.has(field))]);
}

/**
 * 详情视图：与附件下载共用同一个取值函数（F-479）。path 只有详情接口下发，事实在这里按 withPath 取（同一事务、
 * 取自 readDetail 的 allTasks），不放进 readDetail（它还被别的模块的披露复用）；附件下载不需要（默认 false），不多读。
 */
async function detailViewOf(c: C, deps: TenantRouteDeps, instanceId: string, withPath = false) {
  const ctx = readCtx(c, deps);
  const viewer = await viewerOf(deps, ctx);
  const { data, pathFacts } = await withTenant(deps.db, ctx.tenantId, async (tx) => {
    const detail = await readDetail(tx, ctx, instanceId, viewer);
    if (!withPath) return { data: detail, pathFacts: undefined };
    const { instance, version, conditionValues, allTasks } = detail;
    const facts = await loadPathFacts(tx, ctx, instance, version.nodes, conditionValues, allTasks);
    return { data: detail, pathFacts: facts };
  });
  // 批已办读取的行内列按查看人当前对 Offer 对象的字段权限再裁一次（F-476 P6）；其余类型不用
  const rowViewable =
    data.content.mode === 'frozen' && data.instance.businessType === 'offer_batch'
      ? await getModuleViewableFields(deps, ctx, OFFER_OBJECT)
      : undefined;
  const viewable = await detailViewable(deps, ctx, data);
  return { ctx, data, view: detailView(data, ctx.userId, viewable, pathFacts, rowViewable) };
}

async function respondDetail(c: C, deps: TenantRouteDeps, instanceId: string) {
  const { ctx, data, view } = await detailViewOf(c, deps, instanceId, true);
  // DEC-914：用所选内容快照的业务日期取版本名，不依赖查看人是否能看到生效日。
  const named = await withTenant(deps.db, ctx.tenantId, (tx) =>
    namedForm(tx, ctx, view, data.content, data.snapshot.businessDate),
  );
  // F-476 P8：业务内容不在表单里的类型，已办读冻结份时附类型化内容（缺份 503）
  return c.json({ ...named, ...(await typedContentOf(deps, ctx, data)) });
}

/**
 * F-479 §3.3 审批载体下载：先走与详情同一个取值函数（readDetail → detailView：能打开实例、节点表单含 attachmentRefs、
 * 查看人有字段查看权才有值），再只认值里的引用且 status=bound；打不开实例 404“审批实例不存在”，其余 404“附件不存在”。
 */
async function respondAttachment(c: C, deps: TenantRouteDeps) {
  const instanceId = uuidParam(c);
  const fileId = uuidParam(c, 'fileId');
  const { ctx, data, view } = await detailViewOf(c, deps, instanceId);
  const refs = (view.form.values as Record<string, unknown>).attachmentRefs;
  // §3.2：已办冻结读认办理份里的文件（含此后被本人删去的 detached），现值读只认 bound
  const captured = capturedAttachmentsOf(data.content);
  const read = captured ? { mode: 'frozen' as const, captured: captured.map((item) => item.id) } : undefined;
  const { row, bytes } = await withTenant(deps.db, ctx.tenantId, (tx) =>
    readCarrierAttachment(tx, ctx.tenantId, view.businessId, Array.isArray(refs) ? refs : [], fileId, read),
  );
  return respondAttachmentBytes(c, row, bytes);
}

/** DEC-101 / X-19：完整任务与日志历史分页读取（最新在前），权限与披露同详情。 */
async function respondHistory(c: C, deps: TenantRouteDeps, kind: 'tasks' | 'logs') {
  const ctx = readCtx(c, deps);
  const instanceId = uuidParam(c);
  const page = pageQuery(c);
  const viewer = await viewerOf(deps, ctx);
  const { data, rows } = await withTenant(deps.db, ctx.tenantId, async (tx) => {
    const detail = await readDetail(tx, ctx, instanceId, viewer, false);
    const items =
      kind === 'tasks'
        ? await pageTasks(tx, ctx.tenantId, instanceId, page)
        : await pageLogs(tx, ctx.tenantId, instanceId, page);
    return { data: detail, rows: items };
  });
  const viewable = await detailViewable(deps, ctx, data);
  // DEC-104 / DEC-115：查看人参与的任一节点（或开始节点）勾选了审批记录查看权限时，历史同样隐藏，只留当前待办。
  const hidden = recordsHidden(data, ctx.userId);
  const disclosed = disclosedFields(data, ctx.userId, viewable);
  const items =
    kind === 'tasks'
      ? visibleTasks(data, ctx.userId, rows as TaskRow[])
      : hidden
        ? []
        : (rows as LogView[]).map((log) => projectLog(log, disclosed));
  return c.json({ items, recordsHidden: hidden, page: page.page, pageSize: page.pageSize });
}

async function respondOutcome(c: C, deps: TenantRouteDeps, result: CommandResult) {
  if (result.status !== 200) return c.json(result.body as object, result.status);
  return respondDetail(c, deps, (result.body as { instanceId: string }).instanceId);
}

/** 流程管理员看完整配置（DEC-102）；其余可查看者按流程对象字段权限裁剪。 */
async function trimProcess<T extends object>(deps: TenantRouteDeps, ctx: TenantContext, value: T | T[]) {
  if (await isProcessAdmin(deps, ctx)) return value;
  return trimModuleResponse(deps, ctx, APPROVAL_PROCESS_OBJECT, value as object);
}

async function processResponse(c: C, deps: TenantRouteDeps, result: CommandResult) {
  return c.json(await trimProcess(deps, tenantCtx(c), result.body as object), result.status);
}

const publishSchema = z.preprocess(
  (value) => value ?? {},
  z.strictObject({
    pendingResolutions: z
      .array(
        z.strictObject({
          variableId: z.uuid(),
          revision: z.number().int().min(0),
          choice: z.enum(['designer', 'current']),
        }),
      )
      .max(100)
      .default([]),
  }),
);

export const registerApprovalRoutes: TenantRouteModule = (router, deps) => {
  registerHooks(deps);
  // F-039：子应用套本模块登记表（APPROVAL_POLICIES），注册行不变、处理函数不变
  const module = policedSub(router, APPROVAL_POLICIES, () => new Hono<TenantEnv>());
  // 审批通过后的任职联动可能撞到组织调整的执行暂停：编号按查看人的调整单可见性披露（F-342 / F-355）
  module.onError(pauseDisclosureHandler(deps));
  registerProcessRoutes(module, deps);
  registerProcessLifecycleRoutes(module, deps);
  registerVariableRoutes(module, deps);
  registerMatrixRoutes(module, deps);
  registerTenantConfigRoutes(module, deps);
  registerSimulationRoutes(module, deps);
  registerReadRoutes(module, deps);
  registerTaskRoutes(module, deps);
  registerInstanceRoutes(module, deps);
  router.route('/api/tenant/approval', module);
};

/** 把审批中心装配到任职与人员模块的挂接端口（它们不 import 审批模块）。 */
function registerHooks(deps: TenantRouteDeps) {
  const withFields = <T extends ApprovalContext>(ctx: T): T => ({ ...ctx, fields: fieldAccess(deps, ctx) });
  // DEC-123：成员停用（平台撤销成员关系）的同一事务内，自动转派其剩余在途异常待办。
  registerMembershipRevokeHook((tx, revocation) => takeOverOnDeactivation(tx, deps, revocation));
  // F-069：全局停用在锁账号行之前按全局锁序预取接管要用的员工 / 业务 / 组织锁。
  registerMembershipPrelockHook((tx, revocation) => prelockOnDeactivation(tx, deps, revocation));
  registerEmploymentApprovalHooks({
    submitted: async (tx, ctx, businessId) => {
      await startOrResume(tx, withFields(ctx), { businessType: 'employment', businessId });
      const { automaticHandover } = await import('../employment/exit-handover-launch.js');
      await automaticHandover(tx, ctx, businessId, 'on_submit');
    },
    withdrawn: async (tx, ctx, businessId) => {
      const active = await activeInstanceOf(tx, ctx.tenantId, 'employment', businessId);
      if (active) await withdraw(tx, withFields(ctx), active.id, true);
    },
    deleted: async (tx, ctx, businessId) => {
      const active = await activeInstanceOf(tx, ctx.tenantId, 'employment', businessId);
      if (active) await cancel(tx, withFields(ctx), active.id);
    },
    assessmentSubmitted: async (tx, ctx, assessmentId) => {
      await startOrResume(tx, withFields(ctx), { businessType: 'probation_assessment', businessId: assessmentId });
    },
  });
  registerPersonnelApprovalHooks({
    submitted: async (tx, ctx, requestId) => {
      await startOrResume(tx, withFields(ctx), { businessType: 'personnel_change', businessId: requestId });
    },
  });
}

function registerProcessRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get('/designer/source-candidates', async (c) => {
    const ctx = readCtx(c, deps);
    await requireProcessButton(deps, ctx, 'update');
    const query = designerSourcesQuery(c.req.query());
    return c.json(await withTenant(deps.db, ctx.tenantId, (tx) => listDesignerSources(tx, ctx.tenantId, query)));
  });
  router.get('/designer/person-candidates', async (c) => {
    const ctx = readCtx(c, deps);
    await requireProcessButton(deps, ctx, 'update');
    const query = designerPeopleQuery(c.req.query());
    return c.json(await withTenant(deps.db, ctx.tenantId, (tx) => listDesignerPeople(tx, ctx.tenantId, query)));
  });
  router.get('/types', async (c) => {
    await requireProcessView(deps, tenantCtx(c));
    return c.json({ items: Object.values(APPROVAL_TYPES) });
  });
  router.get('/processes', async (c) => {
    const ctx = readCtx(c, deps);
    await requireProcessView(deps, ctx);
    const status = z
      .enum(['active', 'discarded'])
      .catch('active')
      .parse(c.req.query('status') ?? 'active');
    const approvalType = c.req.query('approvalType');
    const page = pageQuery(c);
    const items = await withTenant(deps.db, ctx.tenantId, (tx) =>
      listProcesses(tx, ctx.tenantId, { status, ...(approvalType ? { approvalType } : {}) }, page),
    );
    return c.json({ items: await trimProcess(deps, ctx, items), page: page.page });
  });
  router.get('/processes/:id', async (c) => {
    const ctx = readCtx(c, deps);
    await requireProcessView(deps, ctx);
    const view = await withTenant(deps.db, ctx.tenantId, async (tx) =>
      enrichProcessView(tx, ctx.tenantId, await loadProcess(tx, ctx.tenantId, uuidParam(c))),
    );
    return c.json(await trimProcess(deps, ctx, view));
  });
  router.post('/processes', async (c) => {
    const ctx = writeCtx(c, deps);
    const input = await parseBody(c, createSchema);
    await requireProcessButton(deps, ctx, 'create');
    const type = approvalTypeOf(input.approvalType);
    const definition = toDefinition(input, type);
    const result = await command(c, deps, ctx, input, async (tx, context) => ({
      status: 201,
      body: await createProcess(tx, context, { code: input.code, approvalType: type }, definition),
    }));
    return processResponse(c, deps, result);
  });
  router.put('/processes/:id/draft', async (c) => {
    const ctx = writeCtx(c, deps);
    const id = uuidParam(c);
    const input = await parseBody(c, definitionSchema);
    await requireProcessButton(deps, ctx, 'update');
    const result = await command(c, deps, ctx, input, async (tx, context) => {
      const definition = toDefinition(input, (await loadProcess(tx, context.tenantId, id)).approvalType);
      return { status: 200, body: await replaceDraft(tx, context, id, definition) };
    });
    return processResponse(c, deps, result);
  });
}

/** 流程的发布、新版本与作废（发布可带待生效变量的逐项处理，S7a）。 */
function registerProcessLifecycleRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  // 发布可带“待生效变量冲突”的逐项处理（S7a）；不带请求体或空对象照旧
  router.post('/processes/:id/publish', async (c) => {
    const ctx = writeCtx(c, deps);
    const id = uuidParam(c);
    const input = await parseBody(c, publishSchema);
    await requireProcessButton(deps, ctx, 'publish');
    const result = await command(c, deps, ctx, { id, ...input }, async (tx, context) => ({
      status: 200,
      body: await publishProcess(tx, context, id, input.pendingResolutions),
    }));
    return processResponse(c, deps, result);
  });
  const lifecycle = [
    ['versions', 'newVersion', newVersion, 201],
    ['discard', 'discard', discardProcess, 200],
  ] as const;
  for (const [path, button, run, status] of lifecycle) {
    router.post(`/processes/:id/${path}`, async (c) => {
      const ctx = writeCtx(c, deps);
      const id = uuidParam(c);
      await requireProcessButton(deps, ctx, button);
      const result = await command(c, deps, ctx, { id }, async (tx, context) => ({
        status,
        body: await run(tx, context, id),
      }));
      return processResponse(c, deps, result);
    });
  }
}

/** 租户级配置动作：异常管理员交接（DEC-098）与出厂预置安装（DEC-018 / DEC-094）。 */
function registerTenantConfigRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.post('/exception-admins/handover', async (c) => {
    const ctx = writeCtx(c, deps);
    const input = await parseBody(
      c,
      z.strictObject({ fromUserId: userIdInput, toUserId: userIdInput, cursor: z.uuid().nullable().optional() }),
    );
    // F2：替换流程配置要求流程配置权（DEC-102）；改派在途实例另按实例转交按钮 + 数据范围逐单判断。
    await requireProcessButton(deps, ctx, 'publish');
    const scopeSql = await adminScope(deps, ctx, ['adminTransfer']);
    const handover = {
      fromUserId: input.fromUserId,
      toUserId: input.toUserId,
      ...(input.cursor ? { cursor: input.cursor } : {}),
    };
    const result = await command(c, deps, ctx, input, async (tx, context) => ({
      status: 200,
      body: await handoverExceptionAdmin(tx, context, handover, scopeSql),
    }));
    // R4-1：幂等重放返回台账里的首次结果，其中的实例编号按调用者当前的范围重新裁剪（不重新执行交接）。
    const body = await withTenant(deps.db, ctx.tenantId, (tx) =>
      discloseHandover(tx, ctx, result.body as HandoverResult, scopeSql),
    );
    return c.json(body, result.status);
  });
  router.post('/presets/install', async (c) => {
    const ctx = writeCtx(c, deps);
    await requireProcessButton(deps, ctx, 'installPresets');
    const result = await command(c, deps, ctx, {}, async (tx, context) => ({
      status: 200,
      body: { items: await installPresets(tx, context) },
    }));
    return processResponse(c, deps, result);
  });
}

/** 仿真只收虚拟数据（清单 7）：审批人关系、直线经理、组织上下级都由输入给出，不接受真实员工标识去查库。 */
const simulationData = z.strictObject({
  values: z.record(z.string().max(100), z.union([z.string().max(500), z.null()])),
  sourceRelations: z.record(z.string().max(250), z.array(userIdInput).max(200)).optional(),
  relations: z.partialRecord(z.enum(APPROVER_EXPRESSIONS), userIdInput.nullable()).optional(),
  managers: z
    .record(z.uuid(), userIdInput.nullable())
    .transform((managers) =>
      Object.fromEntries(Object.entries(managers).map(([userId, manager]) => [canonicalId(userId), manager])),
    )
    .optional(),
  orgAncestors: z.record(z.uuid(), z.array(z.uuid()).max(100)).optional(),
  initiatorUserId: userIdInput.nullable().optional(),
  subjectUserId: userIdInput.nullable().optional(),
  /** F-048：虚拟的主体账号集合（多主体回避仿真）。 */
  subjectUserIds: z.array(userIdInput).max(50).optional(),
});
const scope = z.enum(['published', 'latest']).default('published');
/** F-326 §3.7：显式要求读变量 / 矩阵当前值；处理器内再校验流程管理员，不靠前端隐藏按钮。 */
const currentSourcesFlag = z.boolean().default(false);

function registerSimulationRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.post('/processes/:id/simulate', async (c) => {
    const ctx = readCtx(c, deps);
    const id = uuidParam(c);
    const { resolveCurrentSources, ...input } = await parseBody(
      c,
      z.strictObject({ scope, data: simulationData, resolveCurrentSources: currentSourcesFlag }),
    );
    await requireProcessButton(deps, ctx, 'simulate');
    if (resolveCurrentSources) await requireCurrentSourcesAdmin(deps, ctx);
    return c.json(
      await withTenant(deps.db, ctx.tenantId, (tx) => simulateProcess(tx, ctx, id, input, resolveCurrentSources)),
    );
  });
  router.post('/simulate', async (c) => {
    const ctx = readCtx(c, deps);
    const { resolveCurrentSources, ...input } = await parseBody(
      c,
      z.strictObject({
        approvalType: z.string(),
        scope,
        data: simulationData,
        resolveCurrentSources: currentSourcesFlag,
      }),
    );
    await requireProcessButton(deps, ctx, 'simulateByObject');
    if (resolveCurrentSources) await requireCurrentSourcesAdmin(deps, ctx);
    const request = { ...input, approvalType: approvalTypeOf(input.approvalType) };
    return c.json(
      await withTenant(deps.db, ctx.tenantId, (tx) => simulateByObject(tx, ctx, request, resolveCurrentSources)),
    );
  });
}

function registerReadRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.get('/todos', async (c) => {
    const ctx = readCtx(c, deps);
    const page = pageQuery(c);
    if (c.req.query('view') !== undefined) {
      const query = todoCardsQuery(c.req.query());
      const viewer = await viewerOf(deps, ctx);
      const result = await withTenant(deps.db, ctx.tenantId, (tx) =>
        listTodoCards(
          tx,
          ctx,
          query,
          page,
          async (id) => {
            const data = await readDetail(tx, ctx, id, viewer, false);
            const visible = await viewableWithForeign(
              data.snapshot,
              await ownViewable(deps, ctx, data, tx),
              foreignVisibility(deps, ctx, tx),
            );
            return todoForm(data, ctx.userId, visible);
          },
          (detail) => todoSummary(tx, deps, ctx, detail),
        ),
      );
      return c.json({ ...result, page: page.page, pageSize: page.pageSize });
    }
    const items = await withTenant(deps.db, ctx.tenantId, (tx) => listTodos(tx, ctx.tenantId, ctx.userId, page));
    return c.json({ items, page: page.page, pageSize: page.pageSize });
  });
  router.get('/notifications', async (c) => {
    const ctx = readCtx(c, deps);
    const page = pageQuery(c);
    const items = await withTenant(deps.db, ctx.tenantId, async (tx) =>
      listNotifications(tx, ctx, page, await materialNoticeReader(tx, deps, ctx)),
    );
    return c.json({ items, page: page.page, pageSize: page.pageSize });
  });
  router.get('/instances', async (c) => {
    const ctx = readCtx(c, deps);
    const page = pageQuery(c);
    if (c.req.query('view') !== undefined) {
      const query = myApplicationsQuery(c.req.query());
      const result = await withTenant(deps.db, ctx.tenantId, (tx) =>
        listMyApplications(tx, ctx.tenantId, ctx.userId, query, page),
      );
      return c.json({ ...result, page: page.page, pageSize: page.pageSize });
    }
    const role = z.enum(['initiated', 'participated']).parse(c.req.query('role') ?? 'initiated');
    const businessId = c.req.query('businessId');
    if (businessId !== undefined) z.uuid().parse(businessId);
    const items = await withTenant(deps.db, ctx.tenantId, (tx) =>
      listInstances(tx, ctx.tenantId, ctx.userId, { role, ...(businessId ? { businessId } : {}) }, page),
    );
    return c.json({ items, page: page.page, pageSize: page.pageSize });
  });
  router.get('/instances/:id', (c) => respondDetail(c, deps, uuidParam(c)));
  router.get('/instances/:id/attachments/:fileId/content', (c) => respondAttachment(c, deps));
  router.get('/instances/:id/tasks', (c) => respondHistory(c, deps, 'tasks'));
  router.get('/instances/:id/logs', (c) => respondHistory(c, deps, 'logs'));
  router.get('/admin-logs', async (c) => {
    const ctx = readCtx(c, deps);
    const scopeSql = await adminScope(deps, ctx, ['adminLogs']);
    if (!scopeSql) throw approvalError('FORBIDDEN', 'APPROVAL_ADMIN_REQUIRED', '无权查看流程管理日志');
    const flag = c.req.query('adminSelfTransfer');
    const page = pageQuery(c);
    const items = await withTenant(deps.db, ctx.tenantId, (tx) =>
      listAdminLogs(
        tx,
        ctx.tenantId,
        ctx.userId,
        scopeSql,
        flag === undefined ? {} : { adminSelfTransfer: flag === 'true' },
        page,
      ),
    );
    return c.json({ items, page: page.page, pageSize: page.pageSize });
  });
}

/**
 * 任务所属业务的快照（人员子集各有对象）：盲审与编辑都按查看人对该对象的字段权限判断。
 * 先核对请求人是任务办理人（DEC-063，与命令内 openTask 同一错误），再读快照：非办理人读不到快照、也不会因快照 /
 * 对象写权限的差异得到不同的错误（F-648）。任务不存在仍是原来的 404。
 */
async function snapshotOfTask(c: C, deps: TenantRouteDeps, taskId: string) {
  const ctx = readCtx(c, deps);
  return withTenant(deps.db, ctx.tenantId, async (tx) => {
    const task = await taskAssigneeOf(tx, ctx.tenantId, taskId);
    if (task.assigneeUserId !== ctx.userId)
      throw approvalError('FORBIDDEN', 'APPROVAL_NOT_ASSIGNEE', '只有当前审批人可以处理该任务');
    const instance = await loadInstance(tx, ctx.tenantId, task.instanceId);
    return ADAPTERS[instance.businessType].snapshot(tx, ctx, instance.businessId);
  });
}

/**
 * 可查看字段 + 编辑权（清单 2）：带编辑内容时，编辑字段须是审批人当前可编辑的字段且对象编辑操作开启；
 * 审批身份不能把只读字段变成可写（节点可编辑字段在命令内再取交集）。
 */
async function fieldRights(c: C, deps: TenantRouteDeps, taskId: string, edits: Record<string, unknown> | undefined) {
  const ctx = readCtx(c, deps);
  const snapshot = await snapshotOfTask(c, deps, taskId);
  const objectCode = snapshot.fieldObjectCode;
  if (edits && Object.keys(edits).length)
    await requireObjectWrite(deps.authorize, ctx, { objectCode, operation: 'update', payload: edits });
  const base = await getModuleViewableFields(deps, ctx, objectCode);
  return withTenant(deps.db, ctx.tenantId, (tx) =>
    viewableWithForeign(snapshot, base, foreignVisibility(deps, ctx, tx)),
  );
}

const comment = z.string().trim().max(2000).nullable().optional();
const fields = z.record(z.string().max(100), z.unknown());

const exitReschedule = z
  .strictObject({ pendingTransferAck: z.string().max(200).optional(), confirmed: z.boolean().optional() })
  .optional();
const decision = z.strictObject({ comment, fields: fields.optional(), exitReschedule });
// F-478 S2：只有 approve / disagree 接受 exit，且各自只收本族编码；驳回类不加（DEC-831⑥），多带字段一律 400。
const withExit = (codes: readonly [string, ...string[]]) => decision.extend({ exit: z.enum(codes).optional() });
const DECISION_SCHEMAS = {
  approve: withExit(['approve', ...BUSINESS_EXIT_CODES]),
  disagree: withExit(['disagree']),
  reject: decision,
  'reject-previous': decision,
};

/** 命令指纹：与端点默认出口相同的 exit 视同未带，带不带 exit:'approve' 的重放才幂等（DEC-067）。 */
function decisionLedger<T extends { exit?: string }>(
  path: 'approve' | 'disagree' | 'reject' | 'reject-previous',
  request: T,
) {
  const defaultExit = path === 'disagree' ? 'disagree' : 'approve';
  const { exit: _same, ...bare } = request;
  return request.exit && request.exit !== defaultExit ? request : bare;
}

function registerTaskRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  for (const [path, act] of [
    ['approve', approveTask],
    ['disagree', disagreeTask],
    ['reject', rejectTask],
    ['reject-previous', rejectToPreviousTask],
  ] as const) {
    router.post(`/tasks/:id/${path}`, async (c) => {
      const ctx = writeCtx(c, deps);
      const taskId = uuidParam(c);
      const input = (await parseBody(c, DECISION_SCHEMAS[path])) as z.infer<typeof decision> & { exit?: string };
      const viewable = await fieldRights(c, deps, taskId, input.fields);
      const request = {
        taskId,
        comment: input.comment ?? null,
        ...(input.fields ? { fields: input.fields } : {}),
        ...(input.exitReschedule ? { exitReschedule: input.exitReschedule } : {}),
        ...(input.exit ? { exit: input.exit } : {}),
      };
      const result = await command(
        c,
        deps,
        ctx,
        decisionLedger(path, request),
        recordingEdits(input.fields, (tx, context) => act(tx, context, request, viewable)),
        approvalEditGuard(ctx, taskId, input.fields),
      );
      return respondOutcome(c, deps, result);
    });
  }
  router.post('/tasks/:id/add-sign', async (c) => {
    const ctx = writeCtx(c, deps);
    const taskId = uuidParam(c);
    const signers = z.array(userIdInput).min(1).max(MAX_ADD_SIGNERS);
    const input = await parseBody(c, z.strictObject({ userIds: signers, type: z.enum(ADD_SIGN_TYPES), comment }));
    // 后加签含本人的同意，盲审按本人字段权限判断（DEC-095）。
    const viewable = await fieldRights(c, deps, taskId, undefined);
    const request = { taskId, userIds: input.userIds, type: input.type, comment: input.comment ?? null };
    const result = await command(c, deps, ctx, request, (tx, context) => addSign(tx, context, request, viewable));
    return respondOutcome(c, deps, result);
  });
  router.post('/tasks/:id/cc', async (c) => {
    const ctx = writeCtx(c, deps);
    const input = await parseBody(c, z.strictObject({ userIds: z.array(userIdInput).min(1).max(20), comment }));
    const request = { taskId: uuidParam(c), userIds: input.userIds, comment: input.comment ?? null };
    const result = await command(c, deps, ctx, request, (tx, context) => copySend(tx, context, request));
    return respondOutcome(c, deps, result);
  });
  router.post('/tasks/:id/retrieve', async (c) => {
    const ctx = writeCtx(c, deps);
    const taskId = uuidParam(c);
    const result = await command(c, deps, ctx, { taskId }, (tx, context) => retrieveTask(tx, context, taskId));
    return respondOutcome(c, deps, result);
  });
  router.post('/tasks/:id/edit', async (c) => {
    const ctx = writeCtx(c, deps);
    const taskId = uuidParam(c);
    const input = await parseBody(c, z.strictObject({ fields, exitReschedule }));
    const viewable = await fieldRights(c, deps, taskId, input.fields);
    const request = {
      taskId,
      fields: input.fields,
      ...(input.exitReschedule ? { exitReschedule: input.exitReschedule } : {}),
    };
    const result = await command(
      c,
      deps,
      ctx,
      request,
      recordingEdits(input.fields, (tx, context) => editTask(tx, context, request, viewable)),
      approvalEditGuard(ctx, taskId, input.fields),
    );
    return respondOutcome(c, deps, result);
  });
  registerRelayRoutes(router, deps);
}

/** 跳转 / 转交：只改办理去向，不提取编辑字段；办理份的披露上限取办理人当前字段权限（F-476）。 */
function registerRelayRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.post('/tasks/:id/jump', async (c) => {
    const ctx = writeCtx(c, deps);
    const input = await parseBody(c, z.strictObject({ toNodeKey: z.string().min(1).max(40), comment }));
    const taskId = uuidParam(c);
    const viewable = await fieldRights(c, deps, taskId, undefined);
    const request = { taskId, toNodeKey: input.toNodeKey, comment: input.comment ?? null };
    const result = await command(c, deps, ctx, request, (tx, context) => jumpTask(tx, context, request, viewable));
    return respondOutcome(c, deps, result);
  });
  router.post('/tasks/:id/transfer', async (c) => {
    const ctx = writeCtx(c, deps);
    const input = await parseBody(c, z.strictObject({ toUserId: userIdInput, comment }));
    const taskId = uuidParam(c);
    const viewable = await fieldRights(c, deps, taskId, undefined);
    const request = { taskId, userId: input.toUserId, comment: input.comment ?? null };
    const result = await command(c, deps, ctx, request, (tx, context) => transferTask(tx, context, request, viewable));
    return respondOutcome(c, deps, result);
  });
}

const adminBody = z.strictObject({
  kind: z.enum(['reassign', 'jump']).optional(),
  taskId: z.uuid().optional(),
  toUserId: userIdInput.optional(),
  toNodeKey: z.string().max(40).optional(),
  reason: z.string().trim().max(500).nullable().optional(),
});

function registerInstanceRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  const own: readonly [string, (tx: Tx, ctx: ApprovalContext, id: string) => Promise<Outcome>][] = [
    ['urge', urge],
    ['withdraw', withdraw],
  ];
  router.post('/instances/:id/resubmit', async (c) => {
    const ctx = writeCtx(c, deps);
    const id = uuidParam(c);
    // DEC-099：员工信息变更可带修正内容在同一张单上重提。
    const input = c.req.header('content-type') ? await parseBody(c, z.strictObject({ fields: fields.optional() })) : {};
    // DEC-113 / F3：只有原发起人能重提，并按首次提交复核其当前的自助权限与本人绑定。
    const type = await requireResubmitRight(deps, ctx, id, input.fields);
    // 试用期考核重提：事务内（首次与同键重放）按当前权限与范围复核，与发起 / 修改共用一个入口
    const guard = resubmitGuard(deps, ctx, id, input.fields, type === 'org_adjustment');
    const result = await command(
      c,
      deps,
      ctx,
      { id, input },
      async (tx, context) => {
        // 只有首次执行才比较申请单版本。同键重放时，赢家已把申请单增版。
        const receipt = guard.whole ? await guard.checkAdjustmentRevision() : undefined;
        const outcome = await resubmit(
          tx,
          {
            ...context,
            recheckContractResubmit: (tx, instanceId, corrections) =>
              requireResubmitRight(deps, ctx, instanceId, corrections, tx),
          },
          id,
          input.fields,
        );
        if (!receipt || outcome.status !== 200) return outcome;
        return { ...outcome, body: { ...outcome.body, ...receipt } };
      },
      guard,
    );
    return respondOutcome(c, deps, result);
  });
  for (const [path, act] of own) {
    router.post(`/instances/:id/${path}`, async (c) => {
      const ctx = writeCtx(c, deps);
      const id = uuidParam(c);
      if (path === 'withdraw') await requireWithdrawRight(deps, ctx, id);
      // P1-01：Offer 两类的撤回在命令事务内（含同键重放）再按当前 Offer 权限复核；其他类型的 guard 不做事
      const guard = path === 'withdraw' ? withdrawGuard(deps, ctx, id) : undefined;
      const result = await command(c, deps, ctx, { id }, (tx, context) => act(tx, context, id), guard);
      return respondOutcome(c, deps, result);
    });
  }
  for (const path of ['admin-transfer', 'admin-intervene'] as const) {
    router.post(`/instances/:id/${path}`, async (c) => {
      const ctx = writeCtx(c, deps);
      const instanceId = uuidParam(c);
      const body = await parseBody(c, adminBody);
      const scopeSql = await adminScope(deps, ctx, [path === 'admin-transfer' ? 'adminTransfer' : 'adminIntervene']);
      if (!scopeSql) throw approvalError('FORBIDDEN', 'APPROVAL_ADMIN_REQUIRED', '无权转交或干预流程');
      const kind = path === 'admin-transfer' ? 'transfer' : (body.kind ?? 'reassign');
      if (kind !== 'jump' && (!body.taskId || !body.toUserId)) {
        throw approvalError('VALIDATION_FAILED', 'APPROVAL_TARGET_REQUIRED', '必须指定任务与新审批人');
      }
      const input = {
        instanceId,
        kind,
        reason: body.reason ?? null,
        ...(body.taskId ? { taskId: body.taskId } : {}),
        ...(body.toUserId ? { toUserId: body.toUserId } : {}),
        ...(body.toNodeKey ? { toNodeKey: body.toNodeKey } : {}),
      } as const;
      // F-067：转交 / 改派目标须在操作人对该业务对象的管理范围内（事务外解析范围，事务内按实例业务类型判断）
      const targetScope = await adminTargetScope(deps, ctx);
      const result = await command(c, deps, ctx, input, (tx, context) =>
        adminAct(tx, context, input, scopeSql, { targetScope }),
      );
      return respondOutcome(c, deps, result);
    });
  }
}
