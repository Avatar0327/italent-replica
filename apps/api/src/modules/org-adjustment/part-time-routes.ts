/** R2-T08 §9.3 路由 22～24。执行链接通前仅在测试中装配。 */
import type { Tx } from '@italent/db';
import { ORG_ADJUSTMENT_OBJECT_CODE } from '@italent/domain';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { runCommand } from '../../commands.js';
import { AppError } from '../../errors.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantEnv } from '../../tenant-context.js';
import { EMPLOYMENT_OBJECT, requireEmployeeInScope, requireScopedEmploymentObject } from '../employment/context.js';
import { requirePartTimeRecordScope } from '../employment/part-time/validation.js';
import { parseBody, revision, uuidParam } from '../job/context.js';
import {
  authorizeInTransaction,
  getModuleViewableFields,
  resolveModuleScopeInTransaction,
} from '../permission/module-access.js';
import type { ScopeBusinessContext } from '../permission/module-contracts.js';
import { button, objectContext } from '../permission/module-route-access.js';
import { requireObjectWrite } from '../permission/object-write.js';
import { ADJUSTMENT_NOT_FOUND, authorizeItem, HEAD_BUTTONS } from './access.js';
import { projectPartTime } from './part-time-read.js';
import { hiddenEnvelopeIds, ROW_NOT_FOUND } from './hidden-rows.js';
import { loadItems } from './items-store.js';
import type { JudgedBasis } from './judged-basis.js';
import { authorizePartTime } from './part-time-access.js';
import {
  applyPartTimeItem,
  generatedPartTime,
  loadPartTimes,
  mergePartTime,
  type PartTimePatch,
  partTimeAdd,
  partTimePatch,
  readPartTimeSource,
  type PartTimeApplied,
  type PartTimeRowChange,
} from './part-time-items.js';
import { checkPartTimePositions, type PositionScopes } from './part-time-positions.js';
import { loadPositions } from './position-items.js';
import { loadAdjustment, type AdjustmentView } from './service.js';

const OBJECT = ORG_ADJUSTMENT_OBJECT_CODE;
const BASE = '/api/tenant/org-adjustment/adjustments/:id/part-time-items';
type Operation = PartTimeApplied['operation'];
type Receipt = {
  adjustmentId: string;
  revision: number;
  change: PartTimeRowChange;
  basis: JudgedBasis;
  positions?: PositionScopes;
};

export function registerPartTimeRoutes(router: Hono<TenantEnv>, deps: TenantRouteDeps) {
  router.post(BASE, (c) => partTimeCommand(c, deps, 'add'));
  router.patch(`${BASE}/:itemId`, (c) => partTimeCommand(c, deps, 'patch'));
  router.delete(`${BASE}/:itemId`, (c) => partTimeCommand(c, deps, 'delete'));
}

async function readInput(c: Context<TenantEnv>, operation: Operation) {
  if (operation === 'add') return parseBody(c, partTimeAdd);
  if (operation === 'patch') return parseBody(c, partTimePatch);
  return c.req.raw.body === null ? {} : parseBody(c, z.strictObject({}));
}

const missing = () => new AppError('NOT_FOUND', ROW_NOT_FOUND);

// 删除的字段写权、任职对象操作权可能先于任职范围被拒。只有行仍可达才可披露 403（DEC-1152）。
async function requireVisibleDenial(
  tx: Tx,
  deps: TenantRouteDeps,
  ctx: ScopeBusinessContext,
  view: AdjustmentView,
  change: PartTimeRowChange,
) {
  const scope = await resolveModuleScopeInTransaction(deps, ctx, tx, EMPLOYMENT_OBJECT);
  const emp = { ...ctx, scope };
  const { employeeId, partTimeRecordId } = change.before ?? change.after!;
  await requireEmployeeInScope(tx, emp, employeeId);
  if (partTimeRecordId) {
    const source = await readPartTimeSource(tx, ctx.tenantId, employeeId, partTimeRecordId, view.effectiveDate);
    // 同 authorizeSide：仅新侧要求在生效日仍可选，删除旧行不受影响。
    if (!source || (change.after && !source.base)) throw missing();
    await requirePartTimeRecordScope(tx, emp, source, source.departmentId);
  }
  for (const side of [change.before, change.after]) {
    if (side?.departmentId) await requireScopedEmploymentObject(tx, emp, employeeId, side.departmentId);
  }
}

/** 现值与回执都复核本单引用及任职范围。部门、员工、原兼职任一不可达时不披露行的存在。 */
async function checkAccess(
  tx: Tx,
  deps: TenantRouteDeps,
  ctx: ScopeBusinessContext,
  view: AdjustmentView,
  change: PartTimeRowChange,
) {
  const sides = [change.before, change.after].filter((row) => row !== null);
  const departments = sides.map((row) => row.departmentItemId).filter((id) => id !== null);
  const positions = sides.map((row) => row.positionItemId).filter((id) => id !== null);
  if (departments.length || positions.length) {
    // 已删除的引用不在隐藏集合里，必须按类型确认仍属于本单。
    const hidden = await hiddenEnvelopeIds(tx, deps, ctx, view.id);
    const orgRows = departments.length ? await loadItems(tx, ctx.tenantId, view.id) : [];
    const positionRows = positions.length ? await loadPositions(tx, ctx.tenantId, view.id) : [];
    if (departments.some((id) => hidden.has(id) || !orgRows.some((row) => row.id === id && row.adjustType === 1)))
      throw missing();
    if (positions.some((id) => hidden.has(id) || !positionRows.some((row) => row.id === id))) throw missing();
  }
  try {
    await authorizePartTime(tx, deps, ctx, view, change).catch(async (error: unknown) => {
      if (error instanceof AppError && error.code === 'FORBIDDEN')
        await requireVisibleDenial(tx, deps, ctx, view, change);
      throw error;
    });
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_FOUND') throw missing();
    throw error;
  }
}

async function partTimeCommand(c: Context<TenantEnv>, deps: TenantRouteDeps, operation: Operation) {
  const ctx = await objectContext(c, deps, OBJECT, 'update', revision(c));
  const id = uuidParam(c);
  const itemId = operation === 'add' ? null : uuidParam(c, 'itemId');
  await button(deps, ctx, OBJECT, ...HEAD_BUTTONS.update);
  const input = await readInput(c, operation);

  // 单头锁覆盖台账判定与写入。缺行须放行到台账，成功删除后同键重放仍能按旧回执复核。
  let view: AdjustmentView;
  const requireTarget = async (tx: Tx, first = false) => {
    if (!itemId) return;
    const row = (await loadPartTimes(tx, ctx.tenantId, id)).find((item) => item.id === itemId);
    if (!row) throw missing();
    if (row.generatedByItemId) {
      if ((await hiddenEnvelopeIds(tx, deps, ctx, id)).has(row.id)) throw missing();
      if (first) throw generatedPartTime();
      return;
    }
    // 旧行的兼职按钮也可能先报 403，首次须先判合并后的直选职位。占键只查原行。
    const after = first && operation === 'patch' ? mergePartTime(row, input as PartTimePatch) : null;
    const positions = await checkPartTimePositions(tx, deps, ctx, view.effectiveDate, { before: row, after });
    await checkAccess(tx, deps, ctx, view, { before: row, after: operation === 'delete' ? null : row });
    return positions;
  };
  const result = await runCommand(deps.db, ctx, {
    id: c.req.header('idempotency-key'),
    fingerprint: { method: c.req.method, path: c.req.path, expectedRevision: ctx.expectedRevision, body: input },
    guard: {
      before: async (tx) => {
        const current = await loadAdjustment(tx, ctx.tenantId, id, true);
        if (!current) throw new AppError('NOT_FOUND', ADJUSTMENT_NOT_FOUND);
        view = current;
        await authorizeItem(tx, deps, ctx, {
          subjectOrgId: view.approvalSubjectOrgId,
          orgIds: [],
          button: [OBJECT, ...HEAD_BUTTONS.update],
        });
      },
      conflicted: async (tx) => {
        await requireTarget(tx);
      },
      replayed: async (tx, receipt) => {
        const { change, basis, positions } = receipt.body as Receipt;
        await checkPartTimePositions(tx, deps, ctx, view.effectiveDate, change, positions ?? []);
        await checkAccess(tx, deps, ctx, view, change);
        // DEC-1204：归一化会抹去草稿差异。部门已按组织范围复核，不能再按申请单对象判部门锚点。
        const authorize = authorizeInTransaction(deps.authorize, tx);
        for (const { objectCode, operation, fields } of basis.writes) {
          const payload = Object.fromEntries(fields.map((field) => [field, null]));
          await requireObjectWrite(authorize, ctx, { objectCode, operation, payload });
        }
      },
    },
    execute: async (tx, commandId) => {
      // DEC-1152：首次与占键共用行检查，先于 editable 的版本冲突。
      const positions = await requireTarget(tx, true);
      return applyPartTimeItem(tx, deps, { ...ctx, commandId }, { id, itemId, operation, input }, positions);
    },
  });
  const { adjustmentId, revision: next, change } = result.body as Receipt;
  const fields = await getModuleViewableFields(deps, ctx, OBJECT);
  const items = [projectPartTime(change.after ?? change.before!, fields)];
  c.header('ETag', `"${next}"`);
  return c.json({ adjustmentId, revision: next, items }, result.status);
}
