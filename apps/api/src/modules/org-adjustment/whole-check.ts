/**
 * 组织调整的整单关口（R2-T08 §4.4，BE-10c）：提交 / 重提、审批中编辑（改后的完整候选状态）、同意前兜底的唯一入口。
 * 基线过期 → 409 `ORG_ADJUSTMENT_BASELINE_CHANGED`；整单校验（与路由 7 同一份 checkWorld）有问题 → 400
 * `VALIDATION_FAILED`，`reason` 取首个问题、`items` 为全部问题。只读、不写数据；按字段裁剪由调用方做。
 */
import type { Tx } from '@italent/db';
import { WholeCheckError } from './envelope.js';
import { assertNoMovedReference } from './position-moves.js';
import { assertWorldBaselines } from './baseline.js';
import { liveTransfers, type ItemWorld } from './item-tree.js';
import { documentTree, type WritePlan } from './write-plan.js';
import { checkWorld } from './service.js';
import { assertTransferBaselines } from './transfer-check.js';
import { sameDayEntryIds } from './transfer-items-store.js';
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
  // 先收齐全部问题（含职位 / 编制基线变化）再出口：状态与原因由折叠后的公开问题决定，不在折叠前按基线提前退出（P2-4）
  const { errors } = await checkWorld(tx, world, now);
  if (errors.length) throw new WholeCheckError(errors);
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
    await writePlan(tx, world),
  );
}

/**
 * 整单里会在生效日写编制的行：普通增减编与带编调动（来源取行基线任职的部门，目标为既有组织）。与执行同一口径：
 * 祖先回退按叠上本单换上级的生效树找，同日入职就地改的行不写编制、不计（第 3 轮 P2-8）。
 */
async function writePlan(tx: Tx, world: ItemWorld): Promise<WritePlan> {
  const staged = new Set(world.items.filter((item) => item.isStaged).map((item) => item.id));
  const carried = liveTransfers(world).filter(
    (row) => row.withEstablishment && !(row.departmentItemId && staged.has(row.departmentItemId)),
  );
  const sameDay = await sameDayEntryIds(
    tx,
    world.tenantId,
    carried.map((row) => row.id),
    world.view.effectiveDate,
  );
  return {
    adjustOrgIds: world.establishments.flatMap((row) =>
      row.operation === 2 && row.orgId && !row.orgItemId ? [row.orgId] : [],
    ),
    carried: carried
      .filter((row) => !sameDay.has(row.id))
      .map((row) => ({ sourceId: world.transferSources.get(row.id) ?? null, targetId: row.departmentId })),
    tree: documentTree(world.items, world.establishments),
  };
}
