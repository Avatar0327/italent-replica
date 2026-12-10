/**
 * 组织调整的整单关口（R2-T08 §4.4，BE-10c）：提交 / 重提、审批中编辑（改后的完整候选状态）、同意前兜底的唯一入口。
 * 基线过期 → 409 `ORG_ADJUSTMENT_BASELINE_CHANGED`；整单校验（与路由 7 同一份 checkWorld）有问题 → 400
 * `VALIDATION_FAILED`，`reason` 取首个问题、`items` 为全部问题。只读、不写数据；按字段裁剪由调用方做。
 */
import type { Tx } from '@italent/db';
import { AppError } from '../../errors.js';
import { establishmentIssues } from './establishment-items.js';
import { positionIssues } from './position-items.js';
import { assertNoMovedReference } from './position-moves.js';
import { BASELINE_CHANGED } from './item-check.js';
import { assertWorldBaselines } from './baseline.js';
import { liveTransfers, type ItemWorld } from './item-tree.js';
import type { WritePlan } from './write-plan.js';
import { checkWorld } from './service.js';
import { assertTransferBaselines } from './transfer-check.js';
import { assertNoLaterEstablishmentVersions, type ReadableObjects } from './later-versions.js';

/** `e3: false`：不判 E3（审批中的普通编辑不提前触发整单 E3，提交 / 重提 / 同意仍判，P2-1）。 */
export async function assertWhole(
  tx: Tx,
  world: ItemWorld,
  now: Date,
  readable?: ReadableObjects,
  options: { readonly e3?: boolean } = {},
): Promise<void> {
  assertWorldBaselines(world);
  await assertTransferBaselines(tx, world);
  // 先改后停、先停后改、经新增组织搬：整单只有这一处把“被调动引用的职位”与“搬走它的职位明细”放在一起判（P2-3）
  const referenced = new Set(world.transfers.flatMap((row) => (row.positionId ? [row.positionId] : [])));
  await assertNoMovedReference(tx, world.tenantId, world.view, referenced, world.positions);
  const stale = [...(await positionIssues(tx, world)), ...(await establishmentIssues(tx, world))].filter(
    (issue) => issue.reason === BASELINE_CHANGED,
  );
  if (stale.length) throw new AppError('CONFLICT', '职位基线已变化', { reason: BASELINE_CHANGED, items: stale });
  const { errors } = await checkWorld(tx, world, now);
  const first = errors[0] as { reason: string; message?: string } | undefined;
  if (first) {
    throw new AppError('VALIDATION_FAILED', first.message ?? '申请单校验未通过', {
      reason: first.reason,
      items: errors,
    });
  }
  if (options.e3 === false) return;
  // §5.7 E3：停用整支的编制不能被结束口盖住更晚的版本（提交 / 重提 / 编辑 / 同意同一口径，409 只列操作人读得到的对象）
  const stops = world.items.filter((item) => !item.isStaged && item.adjustType === 3 && item.targetOrgId);
  const date = world.view.effectiveDate;
  await assertNoLaterEstablishmentVersions(
    tx,
    world.tenantId,
    stops.map((item) => item.targetOrgId!),
    date,
    readable,
    writePlan(world),
  );
}

/** 整单里会在生效日写编制的行：普通增减编与带编调动（来源取行基线任职的部门，目标为既有组织）。 */
function writePlan(world: ItemWorld): WritePlan {
  const staged = new Set(world.items.filter((item) => item.isStaged).map((item) => item.id));
  return {
    adjustOrgIds: world.establishments.flatMap((row) =>
      row.operation === 2 && row.orgId && !row.orgItemId ? [row.orgId] : [],
    ),
    carried: liveTransfers(world)
      .filter((row) => row.withEstablishment && !(row.departmentItemId && staged.has(row.departmentItemId)))
      .map((row) => ({ sourceId: world.transferSources.get(row.id) ?? null, targetId: row.departmentId })),
  };
}
