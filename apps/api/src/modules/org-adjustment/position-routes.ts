import type { Tx } from '@italent/db';
import { ORG_ADJUSTMENT_OBJECT_CODE } from '@italent/domain';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { runCommand } from '../../commands.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantContext, TenantEnv } from '../../tenant-context.js';
import { parseBody, revision, uuidParam } from '../job/context.js';
import { getModuleViewableFields } from '../permission/module-access.js';
import { button, objectContext } from '../permission/module-route-access.js';
import { ADJUSTMENT_NOT_FOUND, authorizeItem, HEAD_BUTTONS } from './access.js';
import { bumpRevision, loadItems } from './items-store.js';
import { loadWorld } from './item-tree.js';
import { assertNoMovedReference } from './position-moves.js';
import {
  authorizePosition,
  loadPositions,
  newPosition,
  persistPosition,
  positionAdd,
  positionAnchors,
  positionMissing,
  positionPatch,
  positionPatchOf,
  validatePosition,
  positionReference,
  type PositionAdd,
  type PositionChange,
  type PositionPatch,
  type PositionRow,
} from './position-items.js';
import { projectPosition } from './position-read.js';
import { editable, loadAdjustment } from './service.js';

const OBJECT = ORG_ADJUSTMENT_OBJECT_CODE;
const BASE = '/api/tenant/org-adjustment/adjustments/:id/position-items';
type Operation = 'add' | 'patch' | 'delete' | 'rebase';

export function registerPositionRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.post(BASE, (c) => positionCommand(c, deps, 'add'));
  router.patch(`${BASE}/:itemId`, (c) => positionCommand(c, deps, 'patch'));
  router.delete(`${BASE}/:itemId`, (c) => positionCommand(c, deps, 'delete'));
}

/**
 * 写前授权：先判单头，再对目标行按现值授权。返回“真实行在范围外”，交给占键 / 执行出口与陌生 ID 同一处 404。
 * 缺行也照样发整批范围查询（组织行一次读入，锚点在内存里解析），语句序列与范围外的真实行相同（DEC-1152）。
 */
async function judgeBefore(
  tx: Tx,
  deps: TenantRouteDeps,
  ctx: TenantContext,
  target: { id: string; itemId: string | null; operation: Operation },
) {
  const view = await loadAdjustment(tx, ctx.tenantId, target.id, true);
  if (!view) throw new AppError('NOT_FOUND', ADJUSTMENT_NOT_FOUND);
  await authorizeItem(tx, deps, ctx, {
    subjectOrgId: view.approvalSubjectOrgId,
    orgIds: [],
    button: [OBJECT, ...HEAD_BUTTONS.update],
  });
  if (!target.itemId) return false;
  const items = await loadItems(tx, ctx.tenantId, target.id);
  const row = (await loadPositions(tx, ctx.tenantId, target.id)).find((position) => position.id === target.itemId);
  const change = row && { before: row, after: target.operation === 'delete' ? null : row };
  const anchors = await positionAnchors(tx, deps, ctx, view, change ? [change] : [], { before: items, after: items });
  if (change && anchors) await authorizePosition(tx, deps, ctx, view, change, false, anchors);
  return !!row && !anchors;
}

export async function positionCommand(c: Context<TenantEnv>, deps: TenantRouteDeps, operation: Operation) {
  const ctx = await objectContext(c, deps, OBJECT, 'update', revision(c));
  const id = uuidParam(c);
  const itemId = operation === 'add' ? null : uuidParam(c, 'itemId');
  await button(deps, ctx, OBJECT, ...HEAD_BUTTONS.update);
  const input =
    operation === 'add'
      ? await parseBody(c, positionAdd)
      : operation === 'patch'
        ? await parseBody(c, positionPatch)
        : operation === 'rebase'
          ? await parseBody(c, z.strictObject({}))
          : {};
  // 范围外的真实行不在 before 退出：与陌生 ID 一样先过台账与行存在判断，再在同一处 404，两者查询步骤相同（第 3 轮 P2-7）
  let hidden = false;
  const rowMissing = async (tx: Tx) => {
    const exists = await positionExists(tx, ctx.tenantId, id, itemId);
    return hidden || !exists;
  };
  const result = await runCommand(deps.db, ctx, {
    id: c.req.header('idempotency-key'),
    fingerprint: { method: c.req.method, path: c.req.path, expectedRevision: ctx.expectedRevision, body: input },
    guard: {
      before: async (tx) => {
        hidden = await judgeBefore(tx, deps, ctx, { id, itemId, operation });
      },
      // 键已被别的请求占用：目标行不存在与范围外真实行同为 404，不能一个 409 一个 404（P2-6）
      conflicted: async (tx) => {
        if (await rowMissing(tx)) throw positionMissing();
      },
      replayed: async (tx, receipt) => {
        const view = await loadAdjustment(tx, ctx.tenantId, id);
        if (!view) throw new AppError('NOT_FOUND', ADJUSTMENT_NOT_FOUND);
        await authorizePosition(tx, deps, ctx, view, (receipt.body as { change: PositionChange }).change);
      },
    },
    execute: async (tx, commandId) => {
      const write = { ...ctx, commandId };
      // 行不存在 / 范围外先于版本冲突判 404，与占键出口同一条判断，陌生 ID 不得先走到 409（P2-6）
      if (await rowMissing(tx)) throw positionMissing();
      const view = await editable(tx, write, id);
      const world = await loadWorld(tx, ctx.tenantId, view);
      const before = itemId ? (world.positions.find((row) => row.id === itemId) ?? null) : null;
      if (itemId && !before) throw positionMissing();
      // §8.4：停用转移生成的职位停用行随来源停用行，不能单独改 / 删
      if (before?.generatedByItemId)
        throw new AppError('CONFLICT', '系统生成的职位明细随来源行，不能单独修改或删除', {
          reason: 'ORG_ADJUSTMENT_ITEM_GENERATED',
        });
      let after = before
        ? operation === 'delete'
          ? null
          : positionPatchOf(before, input as PositionPatch)
        : newPosition(write, world, input as PositionAdd);
      await authorizePosition(tx, deps, ctx, view, { before, after });
      if (after) {
        if (!before) assertNotDuplicate(world.positions, after);
        const base = await validatePosition(tx, world, after);
        await assertNoMovedReference(tx, ctx.tenantId, view, transferTargets(world), [after]);
        if (operation === 'add' || operation === 'rebase') after = { ...after, baseVersionId: base?.versionId ?? null };
        if (base && after.adjustType === 4 && !before)
          after = { ...after, name: after.name ?? base.name, postId: after.postId ?? base.postId ?? null };
      }
      const referenced = before && world.transfers.filter((row) => row.positionItemId === before.id);
      if (referenced && referenced.length && !after)
        throw new AppError('CONFLICT', '职位明细已被引用', { reason: 'ORG_ADJUSTMENT_ITEM_REFERENCED' });
      if (after && referenced) for (const transfer of referenced) positionReference([after], transfer);
      const change = { before, after };
      await persistPosition(tx, write, view, change);
      return {
        status: operation === 'add' ? 201 : 200,
        body: { adjustmentId: id, revision: await bumpRevision(tx, write, id), change },
      };
    },
  });
  return positionReply(c, deps, ctx, result);
}

/** 没有 itemId（新增）视为存在；否则该行须在本单里。 */
async function positionExists(tx: Tx, tenantId: string, id: string, itemId: string | null) {
  return !itemId || (await loadPositions(tx, tenantId, id)).some((row) => row.id === itemId);
}

function assertNotDuplicate(rows: readonly PositionRow[], after: PositionRow) {
  if (after.targetPositionId && rows.some((row) => row.targetPositionId === after.targetPositionId))
    throw new AppError('CONFLICT', '本单已有该职位的调整明细', { reason: 'ORG_ADJUSTMENT_ITEM_DUPLICATE' });
}

/** 本单调动行直接引用的职位：这些职位不得被搬离原部门（共用职位引用检查的统一入口，P2-3）。 */
const transferTargets = (world: Awaited<ReturnType<typeof loadWorld>>) =>
  new Set(world.transfers.flatMap((row) => (row.positionId ? [row.positionId] : [])));

async function positionReply(
  c: Context<TenantEnv>,
  deps: TenantRouteDeps,
  ctx: TenantContext,
  result: { body: unknown; status: number },
) {
  const {
    adjustmentId,
    revision: next,
    change,
  } = result.body as {
    adjustmentId: string;
    revision: number;
    change: PositionChange;
  };
  const fields = await getModuleViewableFields(deps, ctx, OBJECT);
  c.header('ETag', `"${next}"`);
  return c.json(
    { adjustmentId, revision: next, items: [projectPosition(change.after ?? change.before!, fields)] },
    result.status as 200 | 201,
  );
}
