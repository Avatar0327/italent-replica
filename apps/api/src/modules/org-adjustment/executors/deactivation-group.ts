/**
 * R2-T08 §8.4 非空部门停用转移组（BE-11d2）。同一把组锁 / J 锁内严格三段（DEC-385③）：范围段 `scopeStage` →
 * 落点段 `placementStage` → 写入段 `writeStage`。前两段只读、全部通过才写；写入按依赖图 ① 复制职位 → ② 人员调动
 * （`transferExecutor`）→ ③ 停用源职位 → ⑥ 停用组织：组织停用的空置校验要求整支已无人员与启用职位，所以停用放在
 * 最后。职位按 J → O 取锁，与 `positionExecutor` 同序；整组在运行器的同一 fenced 事务里，任一步失败整组回滚。
 */
import { and, eq, inArray, orgAdjustmentPositionItems as table, type Tx } from '@italent/db';
import { AppError } from '../../../errors.js';
import type { JobRecord } from '../../job/read-model.js';
import { lockJobTenant } from '../../job/settings.js';
import { planDeactivationSubtree } from '../../org/deactivation.js';
import { lockOrganizationSettings } from '../../org/locks.js';
import { copyHolds, idleHolds, placementHolds, sourceOf } from '../deactivation-transfer.js';
import type { GroupExecutor, GroupInput } from '../execution-groups.js';
import { assertNoLaterEstablishmentVersions } from '../later-versions.js';
import { positionBase, positionOrganizations } from '../position-items.js';
import { DEACTIVATION_TRANSFER } from '../transfer-items.js';
import { applicantScopes, type ApplicantScopeOf } from './applicant-scope.js';
import { assertBaseline, groupItems, liveOrg, orgWriteContext, type ExecItem } from './context.js';
import { orgDeactivateExecutor } from './org-change.js';
import { createdOrgId, jobWriteContext, writePositionRow } from './position.js';
import { transferExecutor, type RowPlan, type StopWrites } from './transfer.js';

type PositionRowData = typeof table.$inferSelect;

/** 落点段判过的一条职位行：正式落点部门与写入前读到的基线。 */
interface Staged {
  readonly row: PositionRowData;
  readonly orgId: string | null;
  readonly base: JobRecord | undefined;
}

const placementChanged = () => new AppError('CONFLICT', '职位匹配依据已变化', { reason: 'BASELINE_CHANGED' });
const positionChanged = () => new AppError('CONFLICT', '职位基线已变化', { reason: 'BASELINE_CHANGED' });

/** 本组内由停用行生成的职位行（复制行 / 停用行），按序号。 */
async function groupedPositions(tx: Tx, input: GroupInput) {
  const { tenantId, adjustment, group } = input;
  const ids = group.items.filter((item) => item.adjustType === 'position').map((item) => item.id);
  if (!ids.length) return [];
  return tx
    .select()
    .from(table)
    .where(and(eq(table.tenantId, tenantId), eq(table.adjustmentId, adjustment.id), inArray(table.id, ids)))
    .orderBy(table.seq);
}

/** 引用同单新增组织时取它落成的正式部门（未执行成功即依赖失败），否则用既有组织 ID。 */
const formalOrg = (tx: Tx, input: GroupInput, orgId: string | null, itemId: string | null) =>
  itemId ? createdOrgId(tx, input, itemId) : Promise.resolve(orgId);

/**
 * 范围段（§6.3 第 524 行，P2-2）：组锁之后、任何基线与落点判断之前，按申请人当时的范围复核停用源组织、它的级联下级、
 * 停用行自己的“转移到”目标与每条职位行两侧（复制 / 停用 / 匹配都落在这些组织里）；逐行调动已由 `planRows` 复核。
 * 范围外即 APPLICANT_OUT_OF_SCOPE，整组失败。返回默认目标的正式部门 ID。
 */
async function scopeStage(
  tx: Tx,
  input: GroupInput,
  scopeOf: ApplicantScopeOf,
  lead: ExecItem,
  rows: readonly PositionRowData[],
) {
  const { effectiveDate } = input.adjustment;
  const scope = applicantScopes(tx, scopeOf, input, input.adjustment);
  await scope.orgs([lead.targetOrgId]);
  const root = lead.targetOrgId ? await liveOrg(tx, input, lead.targetOrgId) : undefined;
  if (root) await planDeactivationSubtree(tx, await orgWriteContext(tx, input), root, effectiveDate, scope.cascade);
  const target = await formalOrg(tx, input, lead.transferToOrgId, lead.transferToItemId);
  if (lead.transferToItemId) await scope.createdOrg(target!, lead.transferToItemId);
  else await scope.orgs([target]);
  for (const row of rows) {
    await scope.orgs(await positionOrganizations(tx, row, effectiveDate));
    if (row.orgItemId) await scope.createdOrg(await createdOrgId(tx, input, row.orgItemId), row.orgItemId);
  }
  return target;
}

/**
 * 落点段（DEC-1082①，P2-4 / P2-11）：组内每个启用职位按已解析的正式部门 ID 与写入前的库内状态各判一次——有人任职的
 * 看逐行调动的落点，无人任职的看默认目标的复制 / 唯一匹配，复制行看落点部门仍无同名；再核职位与组织基线。本组即将
 * 写入的复制职位此时还没落库，不会被当成外部变化。任一不成立整组失败。
 */
async function placementStage(
  tx: Tx,
  input: GroupInput,
  items: readonly ExecItem[],
  target: string | null,
  rows: readonly PositionRowData[],
  plans: readonly RowPlan[],
): Promise<Staged[]> {
  const { tenantId } = input;
  const date = input.adjustment.effectiveDate;
  const copies = rows.filter((row) => row.adjustType === 4);
  for (const { row, departmentId } of plans) {
    if (row.generatedReason !== DEACTIVATION_TRANSFER) continue;
    if (!(await placementHolds(tx, tenantId, date, row, copies, departmentId))) throw placementChanged();
  }
  const staged: Staged[] = [];
  for (const row of rows) {
    if (row.createdPositionId) continue;
    const orgId = await formalOrg(tx, input, row.orgId, row.orgItemId);
    const base = await positionBase(tx, row, date);
    if (base?.versionId !== row.baseVersionId) throw positionChanged();
    const source = row.adjustType === 3 ? await sourceOf(tx, tenantId, row.targetPositionId!, date) : undefined;
    const holds =
      row.adjustType === 4
        ? await copyHolds(tx, tenantId, date, row, orgId)
        : await idleHolds(tx, tenantId, date, source, copies, items[0]!, target);
    if (!holds) throw placementChanged();
    staged.push({ row, orgId, base });
  }
  await assertBaseline(tx, input, items);
  return staged;
}

/**
 * 写入段：两段都通过后才写。① 复制职位在调动之前落库（调动行要引用它）；③ 停用源职位的 revision 取写入时的值
 * （② 的人员调动可能推进它；外部改职位要取 J，已被挡在外面）；⑥ 停用组织。
 */
function writeStage(tx: Tx, input: GroupInput, staged: readonly Staged[], deactivate: GroupExecutor): StopWrites {
  const date = input.adjustment.effectiveDate;
  return {
    copies: async () => {
      for (const { row, orgId, base } of staged)
        if (row.adjustType === 4) await writePositionRow(tx, input, row, orgId, base);
    },
    finish: async () => {
      for (const { row, orgId } of staged)
        if (row.adjustType === 3) await writePositionRow(tx, input, row, orgId, await positionBase(tx, row, date));
      return deactivate(tx, input);
    },
  };
}

export function deactivationGroupExecutor(scopeOf: ApplicantScopeOf): GroupExecutor {
  const deactivate = orgDeactivateExecutor(scopeOf);
  const plan = async (tx: Tx, input: GroupInput, plans: readonly RowPlan[]) => {
    const items = await groupItems(tx, input);
    // §5.7 E3：写任何编制（含携带）之前先判，整组失败不留半套
    await assertNoLaterEstablishmentVersions(
      tx,
      input.tenantId,
      items.flatMap((item) => (item.targetOrgId ? [item.targetOrgId] : [])),
      input.adjustment.effectiveDate,
    );
    const rows = await groupedPositions(tx, input);
    const target = await scopeStage(tx, input, scopeOf, items[0]!, rows);
    return writeStage(tx, input, await placementStage(tx, input, items, target, rows, plans), deactivate);
  };
  return transferExecutor(scopeOf, undefined, {
    lockJob: (tx, ctx) => lockJobTenant(tx, ctx),
    plan,
    idle: async (tx, input) => {
      await lockJobTenant(tx, jobWriteContext(input));
      await lockOrganizationSettings(tx, input.tenantId);
      const writes = await plan(tx, input, []);
      await writes.copies();
      return writes.finish();
    },
  });
}
