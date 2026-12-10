/**
 * R2-T08 §5.7 / §5.8 E3 的“实际写入编制对象”计划：停用整支之外，普通增减编（生效日现行对象）与带编调动
 * （调出侧本级、无编制时回退到最近有编制的行政祖先，调入侧本级）都在生效日 E 写入。提交 / 重提 / 同意与执行组首写前
 * 用同一份计划，对象在 E 之后另有版本时同样拒绝，而不是等执行写口才失败（P2-7）。纯只读。
 * 调出侧的祖先回退按“实际生效的组织树”找：调动组在换上级组之后执行，执行时本单的换上级已落库，所以提交 / 同意要把
 * 本单换上级、新增组织叠到库里的树上；执行器叠本组自己的换上级（第 3 轮 P2-8）。同日入职就地改不写编制，不进计划。
 */
import { sql, type Tx } from '@italent/db';
import { findCarriedCandidates } from '../establishment/carried-candidates.js';
import { parentOrg } from '../establishment/org-reader.js';
import { rowsOf } from '../approval/context.js';
import type { LaterVersionObject } from './later-versions.js';

/** 一条带编调动的两侧组织；来源 / 目标未知（引用本单新增组织等）时为 null，该侧没有既有编制对象。 */
export interface CarriedSides {
  readonly sourceId: string | null;
  readonly targetId: string | null;
}

/** 本单新增组织在树上的节点键（尚无组织 ID）。 */
const itemNode = (itemId: string) => `item:${itemId}`;
const isItemNode = (node: string) => node.startsWith('item:');

/** 叠在库里行政树上的本单改动：生效日 E 当天的上级以这里为准，不在这里的组织按库里 E 当天的上级。 */
export interface EffectiveTree {
  /** 改了行政上级的既有组织 / 本单新增组织（`item:<明细 ID>`）→ 生效日的上级（组织 ID、`item:<明细 ID>` 或 null）。 */
  readonly parents: ReadonlyMap<string, string | null>;
  /** 本单新增且本单建编制的组织节点：其编制先于调动落地，调出侧回退到此为止（新对象没有更晚的版本）。 */
  readonly capacityItems: ReadonlySet<string>;
}

export const DATABASE_TREE: EffectiveTree = { parents: new Map(), capacityItems: new Set() };

export interface WritePlan {
  /** 普通增减编行的组织。 */
  readonly adjustOrgIds: readonly string[];
  readonly carried: readonly CarriedSides[];
  readonly tree?: EffectiveTree;
}

export const NO_WRITES: WritePlan = { adjustOrgIds: [], carried: [] };

interface TreeItem {
  readonly id: string;
  readonly adjustType: 1 | 2 | 3;
  readonly targetOrgId: string | null;
  readonly parentOrgId: string | null;
  readonly parentItemId: string | null;
  readonly isStaged: boolean;
}

/** 整单（提交 / 同意）的生效树：未暂存的换上级与新增组织，加本单为新增组织建的编制。 */
export function documentTree(
  items: readonly TreeItem[],
  creates: readonly { readonly operation: number; readonly orgItemId: string | null }[],
): EffectiveTree {
  const parents = new Map<string, string | null>();
  const parentOf = (item: TreeItem) => item.parentOrgId ?? (item.parentItemId ? itemNode(item.parentItemId) : null);
  for (const item of items.filter((row) => !row.isStaged)) {
    if (item.adjustType === 1) parents.set(itemNode(item.id), parentOf(item));
    else if (item.adjustType === 2 && item.targetOrgId && (item.parentOrgId || item.parentItemId))
      parents.set(item.targetOrgId, parentOf(item));
  }
  const capacityItems = new Set(
    creates.flatMap((row) => (row.operation === 1 && row.orgItemId ? [itemNode(row.orgItemId)] : [])),
  );
  return { parents, capacityItems };
}

/** 增减编写入对象：期间覆盖生效日的编制对象（同组织期间不重叠，DEC-295①）。 */
async function adjustObjects(tx: Tx, tenantId: string, orgIds: readonly string[], date: string) {
  if (!orgIds.length) return [];
  return rowsOf<LaterVersionObject>(
    await tx.execute(sql`SELECT o.id AS "objectId", o.org_id AS "orgId" FROM establishment_objects o
      WHERE o.tenant_id=${tenantId} AND o.org_id=ANY(${`{${orgIds.join(',')}}`}::uuid[])
        AND o.period_start<=${date}::date AND o.period_end>=${date}::date`),
  );
}

/**
 * 执行组的生效树：本组自己的换上级（组织行在调动行之前落库），上级是本单新增组织的取其已建组织 ID。
 * 别的组已执行的换上级已在库里，失败的组没落库，都不叠（第 3 轮 P2-8）。
 */
export async function groupTree(
  tx: Tx,
  tenantId: string,
  adjustmentId: string,
  itemIds: readonly string[],
): Promise<EffectiveTree> {
  if (!itemIds.length) return DATABASE_TREE;
  const rows = rowsOf<{ orgId: string; parentId: string | null }>(
    await tx.execute(sql`SELECT i.target_org_id AS "orgId", coalesce(i.parent_org_id, p.created_org_id) AS "parentId"
      FROM org_adjustment_org_items i
      LEFT JOIN org_adjustment_org_items p ON p.tenant_id=i.tenant_id AND p.id=i.parent_item_id
      WHERE i.tenant_id=${tenantId} AND i.adjustment_id=${adjustmentId}
        AND i.id=ANY(${`{${itemIds.join(',')}}`}::uuid[]) AND i.adjust_type=2 AND NOT i.is_staged
        AND i.target_org_id IS NOT NULL AND (i.parent_org_id IS NOT NULL OR i.parent_item_id IS NOT NULL)`),
  );
  return { parents: new Map(rows.map((row) => [row.orgId, row.parentId])), capacityItems: new Set() };
}

/**
 * 调出侧：本级有可用编制就用本级，否则沿生效树的行政链取最近有编制的祖先（DEC-295②，与带编写入同口径）。
 * 本单新增组织没有既有对象：本单为它建编制就停在这里，否则继续往它的上级找。
 */
async function sourceObjects(tx: Tx, tenantId: string, sourceId: string, date: string, tree: EffectiveTree) {
  const seen = new Set<string>();
  for (let node: string | null = sourceId; node && !seen.has(node) && seen.size < 10000;) {
    seen.add(node);
    if (isItemNode(node)) {
      if (tree.capacityItems.has(node)) return [];
    } else {
      const found = await findCarriedCandidates(tx, tenantId, [node], date, date);
      if (found.length) return found.map((row) => ({ objectId: row.id, orgId: row.orgId }));
    }
    if (tree.parents.has(node)) node = tree.parents.get(node)!;
    else node = isItemNode(node) ? null : await parentOrg(tx, tenantId, node, date);
  }
  return [];
}

export async function plannedWriteObjects(
  tx: Tx,
  tenantId: string,
  date: string,
  plan: WritePlan,
): Promise<LaterVersionObject[]> {
  const found = new Map<string, LaterVersionObject>();
  const keep = (rows: readonly LaterVersionObject[]) => rows.forEach((row) => found.set(row.objectId, row));
  keep(await adjustObjects(tx, tenantId, [...new Set(plan.adjustOrgIds)], date));
  const targets = [...new Set(plan.carried.flatMap(({ targetId }) => (targetId ? [targetId] : [])))];
  keep(
    (await findCarriedCandidates(tx, tenantId, targets, date, date)).map((row) => ({
      objectId: row.id,
      orgId: row.orgId,
    })),
  );
  for (const sourceId of new Set(plan.carried.flatMap((sides) => (sides.sourceId ? [sides.sourceId] : []))))
    keep(await sourceObjects(tx, tenantId, sourceId, date, plan.tree ?? DATABASE_TREE));
  return [...found.values()];
}

/** 计划里已有 E 之后版本的对象。 */
export async function laterAmong(
  tx: Tx,
  tenantId: string,
  objects: readonly LaterVersionObject[],
  date: string,
): Promise<LaterVersionObject[]> {
  if (!objects.length) return [];
  return rowsOf<LaterVersionObject>(
    await tx.execute(sql`SELECT o.id AS "objectId", o.org_id AS "orgId" FROM establishment_objects o
      WHERE o.tenant_id=${tenantId} AND o.id=ANY(${`{${objects.map((o) => o.objectId).join(',')}}`}::uuid[])
        AND EXISTS (SELECT 1 FROM establishment_versions v WHERE v.tenant_id=o.tenant_id AND v.object_id=o.id
          AND v.start_date > ${date}::date)
      ORDER BY o.org_id, o.period_start`),
  );
}
