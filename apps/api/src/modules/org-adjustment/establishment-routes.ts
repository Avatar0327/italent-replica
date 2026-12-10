/** 路由 25～27：编制明细新增 / 修改 / 删除（R2-T08 §9.3），写法与职位明细同一套命令骨架。 */
import type { Tx } from '@italent/db';
import { ORG_ADJUSTMENT_DETAIL_OBJECT_CODE, ORG_ADJUSTMENT_OBJECT_CODE } from '@italent/domain';
import type { Context, Hono } from 'hono';
import { runCommand, type CommandResult } from '../../commands.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantEnv } from '../../tenant-context.js';
import { parseBody, revision, uuidParam } from '../job/context.js';
import { getModuleViewableFields } from '../permission/module-access.js';
import type { ScopeBusinessContext } from '../permission/module-contracts.js';
import { button, objectContext } from '../permission/module-route-access.js';
import { ADJUSTMENT_NOT_FOUND, authorizeItem } from './access.js';
import {
  assertEstablishmentAvailable,
  authorizeEstablishment,
  assertOneRowPerOrg,
  currentCapacity,
  establishmentAdd,
  establishmentAnchors,
  establishmentMissing,
  establishmentPatch,
  establishmentPatchOf,
  loadEstablishments,
  newEstablishment,
  persistEstablishment,
  validateEstablishment,
  type EstablishmentAdd,
  type EstablishmentChange,
  type EstablishmentPatch,
} from './establishment-items.js';
import { projectEstablishment } from './establishment-read.js';
import { bumpRevision, loadItems } from './items-store.js';
import { loadWorld } from './item-tree.js';
import { editable, loadAdjustment } from './service.js';

const OBJECT = ORG_ADJUSTMENT_OBJECT_CODE;
const DETAIL = ORG_ADJUSTMENT_DETAIL_OBJECT_CODE;
const BASE = '/api/tenant/org-adjustment/adjustments/:id/establishment-items';
const ROW_BUTTONS = {
  add: [DETAIL, 'AddOrgEstApprovalOfOrgApprovalDetail', 'list_row'],
  patch: [DETAIL, 'EditOrgEstApprovalOfOrgApprovalDetail', 'list_row'],
  delete: [DETAIL, 'DelOrgEstApprovalOfOrgApprovalDetail', 'list_row'],
} as const;
type Operation = keyof typeof ROW_BUTTONS | 'rebase';

export function registerEstablishmentRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.post(BASE, (c) => establishmentCommand(c, deps, 'add'));
  router.patch(`${BASE}/:itemId`, (c) => establishmentCommand(c, deps, 'patch'));
  router.delete(`${BASE}/:itemId`, (c) => establishmentCommand(c, deps, 'delete'));
}

export async function establishmentCommand(c: Context<TenantEnv>, deps: TenantRouteDeps, operation: Operation) {
  const ctx = await objectContext(c, deps, OBJECT, 'update', revision(c));
  const id = uuidParam(c);
  const itemId = operation === 'add' ? null : uuidParam(c, 'itemId');
  const rowButton = ROW_BUTTONS[operation === 'rebase' ? 'patch' : operation];
  await button(deps, ctx, rowButton[0], rowButton[1], rowButton[2]);
  const input =
    operation === 'add'
      ? await parseBody(c, establishmentAdd)
      : operation === 'patch'
        ? await parseBody(c, establishmentPatch)
        : {};
  // 范围外的真实行不在 before 退出：与陌生 ID 一样先过台账与行存在判断，再在同一处 404，两者查询步骤相同（第 3 轮 P2-7）
  let hidden = false;
  const rowMissing = async (tx: Tx) => {
    const exists = !!itemId && (await loadEstablishments(tx, ctx.tenantId, id)).some((row) => row.id === itemId);
    return !!itemId && (hidden || !exists);
  };
  const result = await runCommand(deps.db, ctx, {
    id: c.req.header('idempotency-key'),
    fingerprint: { method: c.req.method, path: c.req.path, expectedRevision: ctx.expectedRevision, body: input },
    guard: {
      before: async (tx) => {
        hidden = false;
        const view = await loadAdjustment(tx, ctx.tenantId, id, true);
        if (!view) throw new AppError('NOT_FOUND', ADJUSTMENT_NOT_FOUND);
        await authorizeItem(tx, deps, ctx, { button: rowButton, subjectOrgId: view.approvalSubjectOrgId, orgIds: [] });
        if (!itemId) return;
        // 缺行也照样发整批范围查询（组织行一次读入，锚点在内存里解析），语句序列与范围外的真实行相同（DEC-1152）。
        // 行已不在不在这里 404：成功删除后的同键重放也经过这里，须放行到回执的当前授权复核（replayed）
        const items = await loadItems(tx, ctx.tenantId, id);
        const row = (await loadEstablishments(tx, ctx.tenantId, id)).find((found) => found.id === itemId);
        const change = row && { before: row, after: operation === 'delete' ? null : row };
        const changes = change ? [change] : [];
        const anchors = await establishmentAnchors(tx, deps, ctx, view, changes, { before: items, after: items });
        hidden = !!row && !anchors;
        if (change && anchors) await authorizeEstablishment(tx, deps, ctx, view, change, rowButton, anchors);
      },
      // 键已被别的请求占用：目标行不存在与范围外真实行同为 404，不能一个 409 一个 404（P2-6）
      conflicted: async (tx) => {
        if (await rowMissing(tx)) throw establishmentMissing();
      },
      replayed: async (tx, receipt) => {
        const view = await loadAdjustment(tx, ctx.tenantId, id);
        if (!view) throw new AppError('NOT_FOUND', ADJUSTMENT_NOT_FOUND);
        const { change } = receipt.body as { change: EstablishmentChange };
        await authorizeEstablishment(tx, deps, ctx, view, change, rowButton);
      },
    },
    execute: async (tx, commandId) => {
      // 行不存在 / 范围外先于其它判断 404，与占键出口同一条判断
      if (await rowMissing(tx)) throw establishmentMissing();
      return applyEstablishment(tx, deps, { ...ctx, commandId }, { id, itemId, operation, input, rowButton });
    },
  });
  const body = result.body as { adjustmentId: string; revision: number; change: EstablishmentChange };
  const fields = await getModuleViewableFields(deps, ctx, OBJECT);
  c.header('ETag', `"${body.revision}"`);
  return c.json(
    {
      adjustmentId: body.adjustmentId,
      revision: body.revision,
      items: [projectEstablishment(body.change.after ?? body.change.before!, fields)],
    },
    result.status as 200 | 201,
  );
}

interface Applied {
  readonly id: string;
  readonly itemId: string | null;
  readonly operation: Operation;
  readonly input: unknown;
  readonly rowButton: (typeof ROW_BUTTONS)[keyof typeof ROW_BUTTONS];
}

async function applyEstablishment(
  tx: Tx,
  deps: TenantRouteDeps,
  ctx: ScopeBusinessContext,
  applied: Applied,
): Promise<CommandResult> {
  const { id, itemId, operation, input, rowButton } = applied;
  const view = await editable(tx, ctx, id);
  const world = await loadWorld(tx, ctx.tenantId, view);
  const before = itemId ? (world.establishments.find((row) => row.id === itemId) ?? null) : null;
  let after = before
    ? operation === 'delete'
      ? null
      : establishmentPatchOf(before, input as EstablishmentPatch)
    : newEstablishment(ctx, world, input as EstablishmentAdd);
  if (after) assertEstablishmentAvailable(after.operation === 3 ? { operation: 3 } : (input as EstablishmentAdd));
  await authorizeEstablishment(tx, deps, ctx, view, { before, after }, rowButton);
  if (after) {
    assertOneRowPerOrg(world.establishments, after);
    await validateEstablishment(tx, world, after);
    // 基线只在新增 / 刷新基线 / 改了组织时取现行版本，普通改数额不动它（与职位明细同口径，过期由整单校验报）
    const keys = Object.keys(input as object);
    const moved = operation === 'add' || operation === 'rebase' || keys.includes('orgId') || keys.includes('orgItemId');
    if (moved) {
      const base = after.orgId ? await currentCapacity(tx, ctx.tenantId, after.orgId, view.effectiveDate) : null;
      after = { ...after, baseVersionId: base?.versionId ?? null };
    }
  }
  const change = { before, after };
  await persistEstablishment(tx, ctx, view, change);
  return {
    status: operation === 'add' ? 201 : 200,
    body: { adjustmentId: id, revision: await bumpRevision(tx, ctx, id), change },
  };
}
