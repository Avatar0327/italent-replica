/**
 * 组织调整申请路由（R2-T08 §9.3 路由 1～11；BE-10b1 头字段与调整范围，BE-10b2 组织明细与基线，BE-10c 提交 / 撤回）；
 * 读路由 12～15 见 read-routes.ts（BE-10d）。
 * 提交（10）按编辑按钮 + 主体组织与调整范围 + 全部明细涉及的组织（新建口径）判；撤回（11）没有按钮，只限申请人本人。
 * 两者都只交审批引擎、不执行（执行队列在 11a）。
 * 路由在命令外按当前权限判数据操作、字段、按钮；命令守卫在事务内经 `authorizeHead` 判主体组织与调整范围
 * （首次与幂等重放都经过，§6.3“五处共用”），改头 / 作废另对锁住的现值判一次，新旧两侧都要在范围内。
 * 明细（4～6、8～9）的字段按 OrganizationApproval 的 `orgItems.*` 判；守卫经 `authorizeItem` 判按钮、主体组织与行涉及的
 * 组织（请求里的与库里现有行的），重放再按结果行复核组织范围；响应按 `orgItems.*` 查看权裁剪，校验信封随之隐去组织 ID。
 */
import { currentCapacity, loadEstablishments, persistEstablishment } from './establishment-items.js';
import { establishmentCommand, registerEstablishmentRoutes } from './establishment-routes.js';
import { withTenant, type Tx } from '@italent/db';
import {
  MODULE_OBJECTS,
  ORG_ADJUSTMENT_DETAIL_OBJECT_CODE,
  ORG_ADJUSTMENT_OBJECT_CODE,
  ORG_ITEM_ENTRY_BUTTONS,
  type ButtonLevel,
} from '@italent/domain';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { runWholeCommand, type WholeGuard } from './whole-command.js';
import { requireObjectWrite } from '../permission/object-write.js';
import type { CommandResult } from '../../commands.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantEnv } from '../../tenant-context.js';
import { parseBody, requireNew, revision, uuidParam } from '../job/context.js';
import {
  authorizeInTransaction,
  getModuleViewableFields,
  getModuleViewableFieldsInTransaction,
} from '../permission/module-access.js';
import type { FieldAccess } from '../approval/context.js';
import { objectContext, button, trimModuleResponse, writeFields } from '../permission/module-route-access.js';
import type { ScopeBusinessContext } from '../permission/module-contracts.js';
import {
  ADJUSTMENT_NOT_FOUND,
  asAdjustmentMissing,
  authorizeHead,
  authorizeHeadAction,
  authorizeHeadScopes,
  authorizeItem,
  authorizeOrgFields,
  authorizeOwnerAction,
  authorizeWithdraw,
  HEAD_BUTTONS,
  orgScopeAuthorizer,
  type ItemAuthorization,
} from './access.js';
import { readOrgBaselines, rebaseAll, rebaseItem, type OrgBaselines } from './baseline.js';
import { capIssues, foldHiddenError, foldHiddenRowIssues, trimIssues, trimError } from './envelope.js';
import { hiddenAmong, hiddenEnvelopeIds, hiddenItemIds, hiddenTransferIds } from './hidden-rows.js';
import { addItemSchema, assertEntryType, itemFieldCodes, patchItemSchema, toContent } from './item-validation.js';
import { registerReadRoutes } from './read-routes.js';
import type { GeneratedBasis } from './items-store.js';
import { CONTENT_KEYS, bumpRevision, loadItems, type ItemsResult, type OrgItem } from './items-store.js';
import { addOrgItem, deleteOrgItem, patchOrgItem, type ItemWrite } from './org-items.js';
import {
  checkAdjustment,
  createAdjustment,
  editable,
  loadAdjustment,
  updateAdjustmentHead,
  voidAdjustment,
  type AdjustmentView,
  type WriteContext,
} from './service.js';
import { establishmentObjectsReadable } from './later-versions.js';
import {
  authorizeDetailRows,
  authorizePositionAndEstablishmentRows,
  authorizeSubmissionFields,
  authorizeSubmissionItemFields,
  authorizeSubmissionScope,
  type AuthorizedBasis,
  type WholeReceipt,
  readWhole,
  rejudgeDetails,
  rebaseReceipt,
  wholeReceipt,
  submitAdjustment,
  withdrawAdjustment,
} from './submission.js';
import { rejudgeBases, rejudgeScope, rejudgeWrites } from './judged-basis.js';
import { createSchema, normalizeHead, patchSchema } from './validation.js';
import { authorizeTransferRows, rejudgeTransfers, transferGate, type TransferReceipt } from './transfer-access.js';
import type { TransferGate } from './transfer-items.js';
import { positionCommand, registerPositionRoutes } from './position-routes.js';
import { authorizePositionCascade, persistPosition } from './position-items.js';
import { projectPartTime } from './part-time-read.js';
import { authorizePartTimeRows, rebasePartTimes, type PartTimeReceipt } from './part-time-rebase.js';
import { rebaseAllTransfers } from './transfer-rebase.js';
import { rebaseTransferRoute, registerTransferRoutes } from './transfer-routes.js';
import { pauseDisclosureHandler } from './pause-disclosure.js';

const BASE = '/api/tenant/org-adjustment/adjustments';
const OBJECT = ORG_ADJUSTMENT_OBJECT_CODE;
const DETAIL = ORG_ADJUSTMENT_DETAIL_OBJECT_CODE;
const ITEMS = `${BASE}/:id/org-items`;
const ROW_EDIT = [DETAIL, 'EditOrgApprovalDetail', 'list_row'] as const;

export function registerOrgAdjustmentRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  // F-342 / F-355：租户路由器上的任何写入口撞到执行暂停，编号都在这里按调整单可见性补上（其余错误照旧）
  router.onError(pauseDisclosureHandler(deps));
  registerHeadRoutes(router, deps);
  registerCheckRoute(router, deps);
  registerSubmitRoutes(router, deps);
  registerItemRoutes(router, deps);
  registerReadRoutes(router, deps);
}

function registerHeadRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.post(BASE, async (c) => {
    const ctx = await objectContext(c, deps, OBJECT, 'create', revision(c));
    requireNew(ctx);
    const input = normalizeHead(await parseBody(c, createSchema));
    await writeFields(deps, ctx, OBJECT, 'create', input);
    await button(deps, ctx, OBJECT, 'AddAdjustOrgApprovalBtn', 'list');
    const head = {
      actor: 'applicant',
      operation: 'create',
      fields: Object.keys(input),
      subjectOrgId: input.approvalSubjectOrgId,
      rangeOrgIds: input.adjustmentRange,
    } as const;
    return headCommand(c, deps, ctx, input, 201, {
      before: (tx) => authorizeHead(tx, deps, ctx, head),
      execute: (tx, commandCtx) => createAdjustment(tx, commandCtx, input),
    });
  });

  router.patch(`${BASE}/:id`, async (c) => {
    const ctx = await objectContext(c, deps, OBJECT, 'update', revision(c));
    const id = uuidParam(c);
    const input = normalizeHead(await parseBody(c, patchSchema));
    await writeFields(deps, ctx, OBJECT, 'update', input);
    await button(deps, ctx, OBJECT, 'EditAdjustOrgDetailBtn', 'detail');
    return headCommand(c, deps, ctx, input, 200, {
      before: (tx) =>
        authorizeStored(
          tx,
          ctx,
          id,
          (subjectOrgId, rangeOrgIds) =>
            authorizeHead(tx, deps, ctx, {
              actor: 'applicant',
              operation: 'update',
              fields: Object.keys(input),
              subjectOrgId,
              rangeOrgIds,
            }),
          (stored) => [
            input.approvalSubjectOrgId ?? stored.approvalSubjectOrgId,
            input.adjustmentRange ?? stored.adjustmentRange,
          ],
        ),
      execute: (tx, commandCtx) => updateHead(tx, deps, ctx, commandCtx, id, input),
    });
  });

  router.post(`${BASE}/:id/void`, async (c) => {
    const ctx = await objectContext(c, deps, OBJECT, 'update', revision(c));
    const id = uuidParam(c);
    const input = await parseBody(c, z.strictObject({}));
    await button(deps, ctx, OBJECT, 'OrganizationApprovalDelete', 'list_row');
    return headCommand(c, deps, ctx, input, 200, {
      before: (tx) =>
        authorizeStored(tx, ctx, id, (subjectOrgId, rangeOrgIds) =>
          authorizeHeadAction(tx, deps, ctx, {
            actor: 'applicant',
            operation: 'update',
            button: HEAD_BUTTONS.void,
            subjectOrgId,
            rangeOrgIds,
          }),
        ),
      execute: (tx, commandCtx) => voidAdjustment(tx, commandCtx, id),
    });
  });
}

/** 整单只读校验：不进台账、不写数据，结果为校验信封（不是对象字段；看不到目标组织字段时隐去问题里的组织 ID）。 */
function registerCheckRoute(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.post(`${BASE}/:id/check`, async (c) => {
    const ctx = await objectContext(c, deps, OBJECT, 'update');
    const id = uuidParam(c);
    await parseBody(c, z.strictObject({}));
    await button(deps, ctx, OBJECT, 'EditAdjustOrgDetailBtn', 'detail');
    const { result, hidden } = await withTenant(deps.db, ctx.tenantId, async (tx) => {
      const stored = await authorizeStored(tx, ctx, id, (subjectOrgId, rangeOrgIds) =>
        authorizeHeadAction(tx, deps, ctx, { actor: 'applicant', operation: 'update', subjectOrgId, rangeOrgIds }),
      );
      const checked = await checkAdjustment(tx, ctx, stored, deps.clock());
      return { result: checked, hidden: await hiddenEnvelopeIds(tx, deps, ctx, id) };
    });
    return c.json(await trimCheck(deps, ctx, result, hidden), 200);
  });
}

/** 提交 / 撤回交审批引擎时的字段访问：按请求人当前字段权限（盲审、首节点同人跳过都据此判）。 */
const approvalFields = (deps: TenantRouteDeps, ctx: ScopeBusinessContext): FieldAccess => ({
  viewable: (tx, userId, objectCode) => getModuleViewableFieldsInTransaction(deps, { ...ctx, userId }, objectCode, tx),
});

function registerSubmitRoutes(router: Hono<TenantEnv>, base: TenantRouteDeps) {
  const deps = { ...base, submission: true };
  // 路由 10：全部明细（含暂存行）涉及的组织按新建口径逐个在组织范围（§6.3，before = null）；校验类错误按查看权裁剪
  router.post(`${BASE}/:id/submit`, async (c) => {
    const ctx = await objectContext(c, deps, OBJECT, 'update', revision(c));
    const id = uuidParam(c);
    const input = await parseBody(c, z.strictObject({}));
    await button(deps, ctx, OBJECT, 'EditAdjustOrgDetailBtn', 'detail');
    let orgScope: Awaited<ReturnType<typeof authorizeSubmissionScope>>;
    let detailBasis: AuthorizedBasis = [];
    let transfers: TransferReceipt;
    let partTime: PartTimeReceipt;
    return headCommand(c, deps, ctx, input, 200, {
      first: (tx) => authorizeSubmissionFields(tx, deps, ctx, orgScope),
      before: async (tx, lock) => {
        const stored = await authorizeStored(
          tx,
          ctx,
          id,
          (subjectOrgId, rangeOrgIds) =>
            authorizeOwnerAction(tx, deps, ctx, { subjectOrgId, rangeOrgIds, button: HEAD_BUTTONS.update }),
          undefined,
          lock,
        );
        orgScope = await authorizeSubmissionScope(tx, deps, ctx, stored);
        transfers = await authorizeTransferRows(tx, deps, ctx, stored);
        partTime = await authorizePartTimeRows(tx, deps, ctx, stored, { submission: true });
        detailBasis = await authorizePositionAndEstablishmentRows(tx, deps, ctx, stored);
      },
      // DEC-1566：查台账前仍判当前行；首次组织范围先于明细，组织写权在全部明细之后。
      replayed: async (tx, view) => {
        const receipt = readWhole(view, ctx, id, 'submit');
        const { authorized: basis, partTime: saved } = receipt;
        const isOrgBasis = (entry: AuthorizedBasis[number]) => entry.objectCode === MODULE_OBJECTS.organization.code;
        const orgBasis = basis?.find(isOrgBasis);
        if (!orgBasis) throw new AppError('NOT_FOUND', ADJUSTMENT_NOT_FOUND);
        await rejudgeScope(tx, deps, ctx, view, orgBasis);
        await authorizeTransferRows(tx, base, ctx, view);
        await rejudgeTransfers(tx, base, ctx, view, receipt.transfers);
        await authorizePartTimeRows(tx, deps, ctx, { id, saved }, { submission: true });
        await rejudgeBases(
          tx,
          deps,
          ctx,
          view,
          basis?.filter((entry) => !isOrgBasis(entry)),
        );
        await authorizeSubmissionItemFields(tx, deps, ctx, await loadItems(tx, ctx.tenantId, id));
        await rejudgeWrites(tx, deps, ctx, orgBasis);
      },
      conflicted: (tx) => authorizeSubmissionFields(tx, deps, ctx, orgScope),
      execute: async (tx, commandCtx) => {
        // 首次实际判过的依据随回执存下：之后行被删 / 改绑、来源清空字段也按当时判过的复核重放（DEC-1150 ⑥）
        const orgBasis = await authorizeSubmissionFields(tx, deps, ctx, orgScope);
        try {
          const submitted = await submitAdjustment(
            tx,
            commandCtx,
            id,
            approvalFields(deps, ctx),
            establishmentObjectsReadable(tx, deps, ctx),
          );
          return { ...submitted, ...wholeReceipt(transfers, partTime, [orgBasis, ...detailBasis]) };
        } catch (error) {
          const folded = foldHiddenError(error, await hiddenEnvelopeIds(tx, deps, ctx, id));
          // 发起人提交出口：停用的新上级与审批中心重提同口径（F-427）；其余出口按命中的字段判
          throw trimError(folded, await getModuleViewableFieldsInTransaction(deps, ctx, OBJECT, tx), true);
        }
      },
    });
  });

  // 路由 11：没有按钮；主体组织 + 调整范围（同路由 1），申请人本人与状态由写服务在锁内判
  router.post(`${BASE}/:id/withdraw`, async (c) => {
    const ctx = await objectContext(c, deps, OBJECT, 'update', revision(c));
    const id = uuidParam(c);
    const input = await parseBody(c, z.strictObject({}));
    return headCommand(c, deps, ctx, input, 200, {
      before: (tx) =>
        authorizeStored(tx, ctx, id, (subjectOrgId, rangeOrgIds) =>
          authorizeWithdraw(tx, deps, ctx, { subjectOrgId, rangeOrgIds }),
        ),
      execute: (tx, commandCtx) => withdrawAdjustment(tx, commandCtx, id, approvalFields(deps, ctx)),
    });
  });
}

function registerItemRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  // 路由 4：入口决定调整类型与按钮（编辑器入口挂主对象、明细列表入口挂明细对象）；入口与类型不符先 400
  router.post(ITEMS, async (c) => {
    const ctx = await objectContext(c, deps, OBJECT, 'update', revision(c));
    const id = uuidParam(c);
    const input = await parseBody(c, addItemSchema);
    assertEntryType(input);
    const entry = ORG_ITEM_ENTRY_BUTTONS[input.entry];
    await button(deps, ctx, entry.objectCode, entry.code, entry.level);
    await writeFields(deps, ctx, OBJECT, 'update', itemFieldCodes(Object.keys(input)));
    const gate = transferGate(deps, ctx);
    return itemCommand(c, deps, ctx, id, input, {
      generated: gate,
      stopRow: input.adjustType === 3,
      button: [entry.objectCode, entry.code, entry.level],
      orgIds: () => [
        input.targetOrgId,
        input.siblingOf && 'orgId' in input.siblingOf ? input.siblingOf.orgId : undefined,
        ...inputOrgs(input),
      ],
      authorizeFields: async (tx) => {
        await authorizeOrgFields(tx, deps, ctx, input.adjustType === 1 ? 'create' : 'update', Object.keys(input));
        // §6.3：停用写的是组织的启用状态，与提交同口径（DEC-1621）
        if (input.adjustType === 3) await authorizeOrgFields(tx, deps, ctx, 'update', ['enabled']);
      },
      execute: async (tx, commandCtx) =>
        addOrgItem(
          tx,
          commandCtx,
          id,
          input,
          orgScopeAuthorizer(deps, ctx),
          await hiddenItemIds(tx, deps, ctx, id),
          gate,
        ),
    });
  });

  router.patch(`${ITEMS}/:itemId`, async (c) => {
    const ctx = await objectContext(c, deps, OBJECT, 'update', revision(c));
    const id = uuidParam(c);
    const itemId = uuidParam(c, 'itemId');
    const input = await parseBody(c, patchItemSchema);
    await button(deps, ctx, ...ROW_EDIT);
    await writeFields(deps, ctx, OBJECT, 'update', itemFieldCodes(Object.keys(input)));
    const gate = transferGate(deps, ctx);
    return itemCommand(c, deps, ctx, id, input, {
      generated: gate,
      stopRow: itemId,
      button: ROW_EDIT,
      orgIds: (rows) => [...storedRowOrgs(rows, itemId), ...inputOrgs(input)],
      authorizeFields: async (tx, { items, hidden }) => {
        const row = items.find((item) => item.id === itemId);
        // 隐藏行与不存在的行不在这里判，交写服务报同一 404
        if (row && !hidden.has(itemId)) {
          await authorizeOrgFields(tx, deps, ctx, row.adjustType === 1 ? 'create' : 'update', Object.keys(input));
        }
      },
      execute: async (tx, commandCtx) => ({
        status: 200,
        result: await patchOrgItem(tx, commandCtx, id, itemId, input, await hiddenItemIds(tx, deps, ctx, id), gate),
      }),
    });
  });

  registerItemDelete(router, deps);
  registerRebaseRoutes(router, deps);
  registerTransferRoutes(router, deps);
  registerPositionRoutes(router, deps);
  registerEstablishmentRoutes(router, deps);
}

function registerItemDelete(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.delete(`${ITEMS}/:itemId`, async (c) => {
    const ctx = await objectContext(c, deps, OBJECT, 'update', revision(c));
    const id = uuidParam(c);
    const itemId = uuidParam(c, 'itemId');
    const rowDelete = [DETAIL, 'DelteOrgApprovalDetail', 'list_row'] as const;
    await button(deps, ctx, ...rowDelete);
    const gate = transferGate(deps, ctx);
    return itemCommand(
      c,
      deps,
      ctx,
      id,
      {},
      {
        generated: gate,
        stopRow: itemId,
        button: rowDelete,
        orgIds: (rows) => storedRowOrgs(rows, itemId),
        execute: async (tx, commandCtx) => {
          const hidden = await hiddenItemIds(tx, deps, ctx, id);
          // 级联例外按申请详情可见性判，不叠加编制读授权（P2-5）
          const hiddenRows = await hiddenEnvelopeIds(tx, deps, ctx, id, true);
          return {
            status: 200,
            result: await deleteOrgItem(tx, commandCtx, id, itemId, hidden, hiddenRows, gate, (view, probe, rows) =>
              authorizePositionCascade(tx, deps, ctx, view, probe, rows),
            ),
          };
        },
      },
    );
  });
}

function registerRebaseRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  // 路由 8：单行刷新基线，未登记的分区一律 404
  router.post(`${BASE}/:id/items/:section/:itemId/rebase`, async (c) => {
    if (c.req.param('section') === 'position') return positionCommand(c, deps, 'rebase');
    if (c.req.param('section') === 'establishment') return establishmentCommand(c, deps, 'rebase');
    if (c.req.param('section') === 'transfer') return rebaseTransferRoute(c, deps);
    const ctx = await objectContext(c, deps, OBJECT, 'update', revision(c));
    const id = uuidParam(c);
    const section = c.req.param('section');
    if (section !== 'org' && section !== 'partTime') throw new AppError('NOT_FOUND', '组织调整明细不存在');
    const itemId = uuidParam(c, 'itemId');
    const input = await parseBody(c, z.strictObject({}));
    if (section === 'partTime') {
      await button(deps, ctx, OBJECT, ...HEAD_BUTTONS.update);
      return itemCommand(c, deps, ctx, id, input, {
        button: [OBJECT, ...HEAD_BUTTONS.update],
        partTimeId: itemId,
        orgIds: () => [],
        execute: async (tx, commandCtx) => {
          const view = await editable(tx, commandCtx, id);
          const partTime = await authorizePartTimeRows(tx, deps, ctx, view, { itemId });
          await rebasePartTimes(tx, commandCtx, view, partTime.entries, true);
          const next = await bumpRevision(tx, commandCtx, id);
          return { status: 200, result: { adjustmentId: id, revision: next, items: [], partTime } };
        },
      });
    }
    await button(deps, ctx, ...ROW_EDIT);
    return itemCommand(c, deps, ctx, id, input, {
      button: ROW_EDIT,
      orgIds: (rows) => storedRowOrgs(rows, itemId),
      rebaseOrgItemId: itemId,
      execute: async (tx, commandCtx, _orgIds, bases) => ({
        status: 200,
        result: await rebaseItem(tx, commandCtx, id, itemId, await hiddenItemIds(tx, deps, ctx, id), bases),
      }),
    });
  });

  // 路由 9：整单刷新基线；每一行涉及的组织都要在组织范围
  router.post(`${BASE}/:id/rebase`, async (c) => {
    const ctx = await objectContext(c, deps, OBJECT, 'update', revision(c));
    const id = uuidParam(c);
    const input = await parseBody(c, z.strictObject({}));
    const [code, level] = HEAD_BUTTONS.update;
    await button(deps, ctx, OBJECT, code, level);
    const gate = transferGate(deps, ctx);
    let judged: Awaited<ReturnType<typeof authorizeDetailRows>>;
    return itemCommand(c, deps, ctx, id, input, {
      button: [OBJECT, code, level],
      orgIds: ({ items }) => rowOrgs(items),
      whole: true,
      // 调动行：有看不到的行与申请单不存在同一 404；其余按申请人当前权限逐行重判（与提交同一条链，首次与重放都经过）
      authorizeTransfers: async (tx, view, rows) => {
        if ((await hiddenTransferIds(tx, deps, ctx, id, rows.hidden)).size > 0) {
          throw new AppError('NOT_FOUND', ADJUSTMENT_NOT_FOUND);
        }
        judged = await authorizeDetailRows(tx, deps, ctx, view);
      },
      execute: async (tx, commandCtx, orgIds, bases) => {
        const view = await loadAdjustment(tx, ctx.tenantId, id, true);
        if (!view) throw new AppError('NOT_FOUND', ADJUSTMENT_NOT_FOUND);
        // 正式事务的 before 已重新判权并替换只读快照，只有 receipt 进入台账。
        const { receipt, rebases } = judged;
        for (const change of rebases) await persistPosition(tx, commandCtx, view, change);
        for (const before of await loadEstablishments(tx, ctx.tenantId, id)) {
          const base = before.orgId ? await currentCapacity(tx, ctx.tenantId, before.orgId, view.effectiveDate) : null;
          if (base)
            await persistEstablishment(tx, commandCtx, view, {
              before,
              after: { ...before, baseVersionId: base.versionId },
            });
        }
        await rebaseAllTransfers(tx, commandCtx, id, gate);
        await rebasePartTimes(tx, commandCtx, view, receipt.partTime.entries);
        return { status: 200, result: rebaseReceipt(await rebaseAll(tx, commandCtx, id, bases), receipt, orgIds) };
      },
    });
  });
}

/**
 * 对已存在申请单的授权：锁行读现值（不存在 → 404），现值的主体组织与调整范围交 `judge` 按当前权限判；`next` 给出时再判改后的值。
 * 状态、申请人与 revision 留给写服务（锁内同一行）。
 */
async function authorizeStored(
  tx: Tx,
  ctx: ScopeBusinessContext,
  id: string,
  check: (subjectOrgId: string, rangeOrgIds: readonly string[]) => Promise<void>,
  next?: (stored: AdjustmentView) => readonly [string, readonly string[]],
  lock = true,
): Promise<AdjustmentView> {
  const stored = await loadAdjustment(tx, ctx.tenantId, id, lock);
  if (!stored) throw new AppError('NOT_FOUND', ADJUSTMENT_NOT_FOUND);
  // 现值的范围外与不存在同一错误（F-339 ③）；next 是请求里新给的值，不包
  const judge = (subjectOrgId: string, rangeOrgIds: readonly string[]) =>
    asAdjustmentMissing(() => check(subjectOrgId, rangeOrgIds));
  await judge(stored.approvalSubjectOrgId, stored.adjustmentRange);
  if (next) await check(...next(stored));
  return stored;
}

type HeadReceipt = AdjustmentView & Partial<WholeReceipt>;

interface HeadCommand {
  before(tx: Tx, lock?: boolean): Promise<unknown>;
  /** 仅提交：首次在 execute 才判的组织字段，快照未命中台账时同样要判。 */
  first?(tx: Tx): Promise<unknown>;
  conflicted?(tx: Tx): Promise<unknown>;
  replayed?(tx: Tx, view: HeadReceipt): Promise<void>;
  execute(tx: Tx, ctx: ScopeBusinessContext): Promise<HeadReceipt>;
}

/**
 * 头写入命令：台账幂等（同键同内容重放）；重放时结果的主体组织与调整范围仍须在当前范围（与现值同口径，F-339 ①）；
 * ETag 取裁剪前的 revision。
 */
async function headCommand(
  c: Context<TenantEnv>,
  deps: TenantRouteDeps,
  ctx: ScopeBusinessContext,
  body: unknown,
  status: 200 | 201,
  command: HeadCommand,
) {
  const result = await runWholeCommand(deps.db, ctx, {
    id: c.req.header('idempotency-key'),
    fingerprint: { method: c.req.method, path: c.req.path, expectedRevision: ctx.expectedRevision, body },
    guard: {
      whole: !!command.first,
      first: command.first,
      before: async (tx, lock = true) => {
        await command.before(tx, lock);
      },
      conflicted: async (tx) => {
        await command.conflicted?.(tx);
      },
      replayed: async (tx, stored) => {
        const view = stored.body as HeadReceipt;
        if (command.first && !Array.isArray(view?.adjustmentRange))
          throw new AppError('NOT_FOUND', ADJUSTMENT_NOT_FOUND);
        const head = { subjectOrgId: view.approvalSubjectOrgId, rangeOrgIds: view.adjustmentRange };
        await asAdjustmentMissing(() => authorizeHeadScopes(tx, deps, ctx, head));
        await command.replayed?.(tx, view);
      },
    },
    execute: async (tx, commandId) => ({ status, body: await command.execute(tx, { ...ctx, commandId }) }),
  });
  const {
    authorized: _authorized,
    partTime: _partTime,
    transfers: _transfers,
    counts: _counts,
    ...view
  } = result.body as HeadReceipt;
  c.header('ETag', `"${view.revision}"`);
  const visible = await trimModuleResponse(deps, ctx, OBJECT, view);
  if (command.first) return c.json(ordered(visible, HEAD_KEYS), result.status as 200);
  return c.json(visible, result.status as 200 | 201);
}

type OrgIds = readonly (string | null | undefined)[];
const rowOrgs = (rows: readonly OrgItem[]): OrgIds =>
  rows.flatMap((row) => [row.targetOrgId, row.parentOrgId, row.transferToOrgId]);
async function updateHead(
  tx: Tx,
  deps: TenantRouteDeps,
  ctx: ScopeBusinessContext,
  commandCtx: ScopeBusinessContext,
  id: string,
  input: Parameters<typeof updateAdjustmentHead>[3],
) {
  try {
    return await updateAdjustmentHead(tx, commandCtx, id, input);
  } catch (error) {
    throw await trimHeadError(tx, deps, ctx, id, error);
  }
}

/** 头 PATCH 失败的错误：已有明细不在新范围内的 400 把隐藏行折叠，再按查看权裁剪（F-343 ⑤）。 */
async function trimHeadError(tx: Tx, deps: TenantRouteDeps, ctx: ScopeBusinessContext, id: string, error: unknown) {
  const folded = foldHiddenError(error, await hiddenEnvelopeIds(tx, deps, ctx, id));
  return trimError(folded, await getModuleViewableFieldsInTransaction(deps, ctx, OBJECT, tx));
}

const inputOrgs = (input: Parameters<typeof toContent>[0]): OrgIds => {
  const content = toContent(input);
  return [content.parentOrgId, content.transferToOrgId];
};

/** 本单库里现有的明细与其中的隐藏行（组织范围外，F-343）。 */
interface StoredRows {
  readonly items: readonly OrgItem[];
  readonly hidden: ReadonlySet<string>;
}

/**
 * 库里现有行（含其连带行）涉及的组织；行不存在时为空，由写服务报 404。
 * 隐藏行不在这里判：它的组织在范围外，判了会报“组织不存在”而与行不存在的错误不同，交写服务取行时报同一 404（F-343 ①）。
 */
function storedRowOrgs({ items, hidden }: StoredRows, itemId: string): OrgIds {
  return rowOrgs(
    items.filter((item) => (item.id === itemId || item.cascadedFromItemId === itemId) && !hidden.has(item.id)),
  );
}

interface ItemCommand {
  readonly button: readonly [objectCode: string, code: string, level: ButtonLevel];
  /** 行涉及的已有组织：请求里的，与（改 / 删 / 刷新时）库里现有行的。 */
  orgIds(rows: StoredRows): OrgIds;
  /** 整单刷新：有隐藏行时与申请单不存在同一 404（F-343 ①）。 */
  readonly whole?: true;
  readonly rebaseOrgItemId?: string;
  readonly partTimeId?: string;
  /** 停用行先开只读快照整体判权（F-800）：新建给 true；改 / 删给行 ID，由快照看它是不是停用行。 */
  readonly stopRow?: boolean | string;
  /** 组织对象字段编辑权的复核（F-343 ③）：只有写组织字段的新增 / 改行入口给，在守卫里与行按钮、范围同处判。 */
  readonly authorizeFields?: (tx: Tx, rows: StoredRows) => Promise<void>;
  /** 整单刷新：调动分区按申请人当前权限的复核（P2-3），首次与重放都经过。 */
  readonly authorizeTransfers?: (tx: Tx, view: AdjustmentView, rows: StoredRows) => Promise<void>;
  /** 写组织明细会生成 / 删除调动行（换负责人，§8.2）：同键重放时按当前权限复核本单现有的生成行。 */
  readonly generated?: TransferGate;
  execute(tx: Tx, ctx: WriteContext, orgIds: OrgIds, bases: OrgBaselines): Promise<ItemWrite>;
}

/** 删除重放时库里已没有这一行，从同键回执里认。 */
function stopJudge(ctx: ScopeBusinessContext, id: string, stopRow: ItemCommand['stopRow']): WholeGuard['judge'] {
  if (!stopRow) return undefined;
  return async (tx, stored) => {
    if (stopRow === true) return true;
    const saved = (stored as Partial<ItemsResult> | undefined)?.items;
    const rows = [...(await loadItems(tx, ctx.tenantId, id)), ...(Array.isArray(saved) ? saved : [])];
    return rows.some((row: OrgItem) => row.id === stopRow && row.adjustType === 3);
  };
}

/** 命令外判过的主对象写权（停用行连同本次提交的明细字段）在快照内复核，按钮仍由 authorizeItem 复核。 */
async function requireSnapshotUpdate(tx: Tx, deps: TenantRouteDeps, ctx: ScopeBusinessContext, keys: string[]) {
  await requireObjectWrite(authorizeInTransaction(deps.authorize, tx), ctx, {
    objectCode: OBJECT,
    operation: 'update',
    payload: itemFieldCodes(keys),
  });
}

/**
 * 明细写入命令：守卫 before（首次与重放都经过）锁行读申请单（不存在 → 404），按当前权限判按钮、主体组织与行组织；
 * replayed 再按当前组织范围复核结果行涉及的组织（删除时为被删的行）。ETag 取申请单新 revision。
 */
async function itemCommand(
  c: Context<TenantEnv>,
  deps: TenantRouteDeps,
  ctx: ScopeBusinessContext,
  id: string,
  body: unknown,
  command: ItemCommand,
) {
  let lockedOrgIds: OrgIds = [];
  let lockedBases: OrgBaselines = new Map();
  const result = await runWholeCommand(deps.db, ctx, {
    id: c.req.header('idempotency-key'),
    fingerprint: { method: c.req.method, path: c.req.path, expectedRevision: ctx.expectedRevision, body },
    guard: {
      whole: command.whole,
      judge: stopJudge(ctx, id, command.stopRow),
      before: async (tx, lock = true) => {
        if (!lock) await requireSnapshotUpdate(tx, deps, ctx, Object.keys(body as object));
        const stored = await loadAdjustment(tx, ctx.tenantId, id, lock);
        if (!stored) throw new AppError('NOT_FOUND', ADJUSTMENT_NOT_FOUND);
        const items = await loadItems(tx, ctx.tenantId, id);
        // DEC-1592：只用正式事务持锁后的版本，且必须早于第一次组织范围判断。
        if (lock && (command.whole || command.rebaseOrgItemId)) {
          lockedBases = await readOrgBaselines(tx, ctx.tenantId, stored.effectiveDate, items, command.rebaseOrgItemId);
        }
        const hidden = await hiddenAmong(tx, deps, ctx, items);
        if (command.whole && hidden.size > 0) throw new AppError('NOT_FOUND', ADJUSTMENT_NOT_FOUND);
        const input: ItemAuthorization = {
          button: command.button,
          subjectOrgId: stored.approvalSubjectOrgId,
          orgIds: command.orgIds({ items, hidden }),
        };
        await authorizeItem(tx, deps, ctx, input);
        // DEC-1539：新增组织行也判了上级，但不在刷新结果里。只保留持锁这次的判权输入。
        if (command.whole && lock) lockedOrgIds = input.orgIds;
        await command.authorizeFields?.(tx, { items, hidden });
        await command.authorizeTransfers?.(tx, stored, { items, hidden });
      },
      replayed: async (tx, stored) => {
        // 只复核本条命令实际生成 / 删除的生成行（台账里的授权依据）：旧值按删除口径、新值按保存口径，不看别的命令的生成行
        const receipt = command.whole ? readWhole(stored.body, ctx, id, 'rebase') : undefined;
        if (receipt) await asAdjustmentMissing(() => orgScopeAuthorizer(deps, ctx)(tx, receipt.rebaseOrgIds!));
        const basis = (stored.body as ItemsResult).generated;
        if (command.generated && basis && Object.values(basis).some((rows) => rows?.length)) {
          const view = await loadAdjustment(tx, ctx.tenantId, id);
          if (!view) throw new AppError('NOT_FOUND', ADJUSTMENT_NOT_FOUND);
          await rejudgePeople(tx, view, command.generated, basis);
          if (basis.positions?.length) await command.generated.authorizePositions(tx, view, basis.positions);
        }
        if (command.whole || command.partTimeId) {
          const { partTime } = stored.body as { partTime?: PartTimeReceipt };
          await authorizePartTimeRows(tx, deps, ctx, { id, saved: partTime }, { itemId: command.partTimeId });
        }
        const cascade = (stored.body as ItemsResult).cascade;
        if (cascade?.length) {
          // 首次级联删除的职位行按首判依据复核：行已删除，不能从当前库里重新解析（DEC-1204 ⓐ）
          const view = await loadAdjustment(tx, ctx.tenantId, id);
          if (!view) throw new AppError('NOT_FOUND', ADJUSTMENT_NOT_FOUND);
          await rejudgeBases(tx, deps, ctx, view, cascade);
        }
        if (command.authorizeTransfers) {
          const view = await loadAdjustment(tx, ctx.tenantId, id);
          if (!view) throw new AppError('NOT_FOUND', ADJUSTMENT_NOT_FOUND);
          const items = await loadItems(tx, ctx.tenantId, id);
          await command.authorizeTransfers(tx, view, { items, hidden: await hiddenAmong(tx, deps, ctx, items) });
          if (receipt) await rejudgeDetails(tx, deps, ctx, view, receipt);
        }
        const orgIds = rowOrgs((stored.body as ItemsResult).items).filter((orgId): orgId is string => Boolean(orgId));
        await orgScopeAuthorizer(deps, ctx)(tx, [...new Set(orgIds)]);
      },
    },
    execute: async (tx, commandId, judgeOnly) => {
      try {
        const written = await command.execute(tx, { ...ctx, commandId, judgeOnly }, lockedOrgIds, lockedBases);
        return { status: written.status, body: written.result };
      } catch (error) {
        // 编码重复等错误带出的被占用编码随 orgItems.code 查看权（F-343 ②）
        throw trimError(error, await getModuleViewableFieldsInTransaction(deps, ctx, OBJECT, tx));
      }
    },
  });
  return itemResponse(c, deps, ctx, command, result);
}

async function rejudgePeople(tx: Tx, view: AdjustmentView, gate: TransferGate, basis: GeneratedBasis) {
  const parts = [...(basis.removedPartTimes ?? []), ...(basis.createdPartTimes ?? [])];
  await gate.authorizeParts(tx, view, parts, async () => {
    if (basis.removed.length) await gate.rejudgeRemoved(tx, view, basis.removed);
    if (basis.created.length) await gate.rejudge(tx, view, basis.created);
  });
}

async function itemResponse(
  c: Context<TenantEnv>,
  deps: TenantRouteDeps,
  ctx: ScopeBusinessContext,
  command: ItemCommand,
  result: CommandResult,
) {
  const { partTime, ...written } = result.body as ItemsResult & { partTime?: PartTimeReceipt };
  c.header('ETag', `"${written.revision}"`);
  if (command.partTimeId && partTime) {
    const { row, revision: baseRecordRevision } = partTime.entries[0]!;
    const fields = await getModuleViewableFields(deps, ctx, OBJECT);
    const items = [{ ...projectPartTime(row, fields), baseRecordRevision }];
    return c.json({ ...written, items }, 200);
  }
  const visible = await trimItems(deps, ctx, written);
  if (command.whole) {
    const { adjustmentId, revision, items } = visible;
    return c.json({ adjustmentId, revision, items: items.map((row) => ordered(row, ITEM_KEYS)) }, result.status as 200);
  }
  return c.json(visible, result.status as 200 | 201);
}

/** 行的身份与基线列总是返回；内容列按 `orgItems.<字段>` 查看权，引用本单行的列随对应的组织列。 */
const ITEM_IDENTITY = new Set(['id', 'seq', 'cascadedFromItemId', 'baseVersionId', 'baseOrgRevision']);
const ITEM_FOLLOWS: Readonly<Record<string, string>> = {
  parentItemId: 'parentOrgId',
  transferToItemId: 'transferToOrgId',
};

async function trimItems(deps: TenantRouteDeps, ctx: ScopeBusinessContext, full: ItemsResult) {
  const { generated: _basis, cascade: _cascade, ...result } = full; // 授权依据只供重放重判，不属于响应
  const fields = await getModuleViewableFields(deps, ctx, OBJECT);
  if (!fields) return result;
  const keep = (key: string) => ITEM_IDENTITY.has(key) || fields.has(`orgItems.${ITEM_FOLLOWS[key] ?? key}`);
  return {
    ...result,
    items: result.items.map((item) => Object.fromEntries(Object.entries(item).filter(([key]) => keep(key)))),
  };
}

/**
 * 校验信封先把组织范围外的隐藏行折叠成一条汇总，再按查看权裁剪剩余问题里的组织 ID
 * （envelope.ts，与提交 / 审批编辑的错误同口径，F-339 ②）。
 */
async function trimCheck<T extends { readonly errors: readonly object[] }>(
  deps: TenantRouteDeps,
  ctx: ScopeBusinessContext,
  result: T,
  hidden: ReadonlySet<string>,
): Promise<T & { truncated?: true }> {
  const folded = foldHiddenRowIssues(result.errors, hidden);
  const trimmed = trimIssues(folded, await getModuleViewableFields(deps, ctx, OBJECT));
  // 截断在折叠之后算：隐藏问题的条数不经 truncated 外露
  return { ...result, ...capIssues(trimmed) };
}

// jsonb 回读会重排键。提交和整单刷新按首次查询的列序输出，只处理已裁剪的字段。
const HEAD_KEYS = [
  'id',
  'code',
  'subject',
  'effectiveDate',
  'content',
  'approvalSubjectOrgId',
  'approvalStatus',
  'executionStatus',
  'createdBy',
  'revision',
  'adjustmentRange',
];
const ITEM_KEYS = [
  'id',
  'seq',
  'adjustType',
  'targetOrgId',
  'baseVersionId',
  'baseOrgRevision',
  'cascadedFromItemId',
  'isStaged',
  ...CONTENT_KEYS,
];

function ordered(value: object, keys: readonly string[]) {
  const entries = Object.entries(value);
  return Object.fromEntries(entries.sort(([a], [b]) => keys.indexOf(a) - keys.indexOf(b)));
}
