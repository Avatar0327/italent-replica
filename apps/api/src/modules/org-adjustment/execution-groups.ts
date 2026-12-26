/**
 * R2-T08 §7.4 执行组、组间顺序与涉及组织集合（§7.6 范围规则）。
 * 暂存行及其连带行不组成执行组；一组 = 一条非暂存用户明细 + 它的连带行。各明细执行器随 BE-11b～11f 接入。
 */
import { loadEstablishments, type EstablishmentRow } from './establishment-items.js';
import { and, eq, orgAdjustmentTransferItems, sql, type Tx } from '@italent/db';
import { rowsOf } from '../approval/context.js';
import type { EstablishmentGroupCollector } from '../establishment/group-collector.js';
import { findCurrentRecord } from '../employment/read-model.js';
import { orgSubtreeAt } from '../org/employment-linkage.js';
import { anchorOrg, loadPositions, positionOrganizations, type PositionRow } from './position-items.js';
import {
  loadPartTimes,
  partTimeSources,
  sourceIds,
  type PartTimeItem,
  type PartTimeSource,
} from './part-time-items.js';
import { followsStaged } from './item-tree.js';

interface OrgExecutionItem {
  readonly id: string;
  readonly seq: number;
  readonly adjustType: 1 | 2 | 3;
  readonly targetOrgId: string | null;
  readonly parentOrgId: string | null;
  readonly parentItemId: string | null;
  readonly transferToOrgId: string | null;
  readonly transferToItemId: string | null;
  readonly cascadedFromItemId: string | null;
  readonly addEmployment: boolean | null;
  readonly execPhase: number;
  readonly executionResult: number | null;
}

type TransferRow = typeof orgAdjustmentTransferItems.$inferSelect;
type TransferExecutionItem = Pick<
  TransferRow,
  | 'id'
  | 'seq'
  | 'employeeId'
  | 'departmentId'
  | 'departmentItemId'
  | 'positionItemId'
  | 'generatedByItemId'
  | 'execPhase'
  | 'executionResult'
> & { readonly adjustType: 'transfer' };

type PositionExecutionItem = Omit<PositionRow, 'adjustType'> & {
  readonly adjustType: 'position';
  readonly operation: number;
};
type EstablishmentExecutionItem = EstablishmentRow & { readonly adjustType: 'establishment' };
type PartTimeExecutionItem = PartTimeItem & { readonly adjustType: 'part_time' };
export type ExecutionItem =
  OrgExecutionItem | TransferExecutionItem | PositionExecutionItem | EstablishmentExecutionItem | PartTimeExecutionItem;
const isOrg = (item: ExecutionItem): item is OrgExecutionItem => typeof item.adjustType === 'number';

export interface ExecutionSections {
  /** 排期默认开启（BE-11c-b）；运行器按是否登记了调动执行器决定。 */
  readonly includeTransfers?: boolean;
  readonly includePartTimes?: boolean;
  readonly includePositions?: boolean;
  readonly includeEstablishments?: boolean;
}

export interface ExecutionGroup {
  /** 组内用户明细的行 ID，也是 scope_orgs / group_attempts 的组键。 */
  readonly id: string;
  readonly lead: ExecutionItem;
  readonly items: readonly ExecutionItem[];
}

export interface AdjustmentHead {
  readonly id: string;
  readonly code: string;
  readonly subject: string;
  readonly effectiveDate: string;
  readonly createdBy: string;
  readonly subjectOrgId: string;
}

/**
 * 'busy'：参与员工的行锁被 HR 事务持有，定时器不排队等锁（共享时间槽，fail-closed）。执行器返回前未写任何东西；
 * 运行器把它当作“本次尝试结束”——不记业务失败、不计次，保持组 / 页的重试位置，下一时间槽续跑。
 */
export type ExecutionOutcome = 'done' | 'pending' | 'busy';

export interface GroupInput {
  readonly tenantId: string;
  readonly timezone: string;
  readonly now: Date;
  readonly adjustment: AdjustmentHead;
  /** 本事务内重读的组快照（F-341）：exec_phase / 执行结果是本次调用前的最新值。 */
  readonly group: ExecutionGroup;
  readonly commandId: string;
  /** 本组的编制收集器（R2-T08 §5.8）：由 `withEstablishmentGroup` 注入，组内编制写入登记在此，提交前统一校验。 */
  readonly establishment?: EstablishmentGroupCollector;
}

/** 明细执行器：在 fenced 组事务内写入；'pending' 表示分页未完（§7.5），运行器另起事务再调。 */
export type GroupExecutor = (tx: Tx, input: GroupInput) => Promise<ExecutionOutcome>;

export type GroupExecutors = Partial<Record<ExecutionItem['adjustType'], GroupExecutor>>;

export async function loadAdjustmentHead(tx: Tx, tenantId: string, id: string): Promise<AdjustmentHead> {
  const [row] = rowsOf<AdjustmentHead>(
    await tx.execute(sql`SELECT id, code, subject, effective_date::text AS "effectiveDate", created_by AS "createdBy",
        approval_subject_org_id AS "subjectOrgId"
      FROM org_adjustments WHERE tenant_id=${tenantId} AND id=${id}::uuid`),
  );
  return row!;
}

export async function loadExecutionItems(
  tx: Tx,
  tenantId: string,
  adjustmentId: string,
  sections: ExecutionSections = {},
): Promise<ExecutionItem[]> {
  const orgs = rowsOf<OrgExecutionItem>(
    await tx.execute(sql`SELECT i.id, i.seq, i.adjust_type AS "adjustType", i.target_org_id AS "targetOrgId",
        i.parent_org_id AS "parentOrgId", i.parent_item_id AS "parentItemId",
        i.transfer_to_org_id AS "transferToOrgId", i.transfer_to_item_id AS "transferToItemId",
        i.cascaded_from_item_id AS "cascadedFromItemId", i.add_employment AS "addEmployment",
        i.exec_phase AS "execPhase", i.execution_result AS "executionResult"
      FROM org_adjustment_org_items i
      LEFT JOIN org_adjustment_org_items s ON s.tenant_id=i.tenant_id AND s.id=i.cascaded_from_item_id
      WHERE i.tenant_id=${tenantId} AND i.adjustment_id=${adjustmentId}::uuid
        AND NOT i.is_staged AND NOT coalesce(s.is_staged, false)
      ORDER BY i.seq`),
  );
  const positions = sections.includePositions ? await loadPositions(tx, tenantId, adjustmentId) : [];
  const positionItems: PositionExecutionItem[] = positions.map((row) => ({
    ...row,
    operation: row.adjustType,
    adjustType: 'position',
  }));
  const establishments: EstablishmentExecutionItem[] = (
    sections.includeEstablishments ? await loadEstablishments(tx, tenantId, adjustmentId) : []
  ).map((row) => ({ ...row, adjustType: 'establishment' }));
  if (!sections.includeTransfers && !sections.includePartTimes) return [...orgs, ...positionItems, ...establishments];
  const transfers = sections.includeTransfers ? await loadTransfers(tx, tenantId, adjustmentId) : [];
  const parts = sections.includePartTimes ? await loadPartTimes(tx, tenantId, adjustmentId) : [];
  // 暂存的来源组织行不执行，它的生成行跟随不执行（§8.2：不进数据量、暂停范围与执行组）
  const staged = new Set(
    rowsOf<{ id: string }>(
      await tx.execute(sql`SELECT id FROM org_adjustment_org_items
        WHERE tenant_id=${tenantId} AND adjustment_id=${adjustmentId}::uuid AND is_staged`),
    ).map((row) => row.id),
  );
  return [
    ...orgs,
    ...positionItems,
    ...establishments,
    ...parts
      .filter((item) => !followsStaged(item, staged))
      .map((item): PartTimeExecutionItem => ({ ...item, adjustType: 'part_time' })),
    ...transfers
      .filter((item) => !followsStaged(item, staged))
      .map((item): TransferExecutionItem => ({ ...item, adjustType: 'transfer' })),
  ];
}

function loadTransfers(tx: Tx, tenantId: string, adjustmentId: string) {
  const t = orgAdjustmentTransferItems;
  return tx
    .select({
      id: t.id,
      seq: t.seq,
      employeeId: t.employeeId,
      departmentId: t.departmentId,
      departmentItemId: t.departmentItemId,
      positionItemId: t.positionItemId,
      generatedByItemId: t.generatedByItemId,
      execPhase: t.execPhase,
      executionResult: t.executionResult,
    })
    .from(t)
    .where(and(eq(t.tenantId, tenantId), eq(t.adjustmentId, adjustmentId)));
}

/** §7.4 单内顺序：新增（按新建链深度）→ 变更（按生效日完整新树拓扑）→ 停用（目标自下而上）；同层按序号。 */
export async function executionGroupsOf(tx: Tx, tenantId: string, items: readonly ExecutionItem[], date: string) {
  const orgItems = items.filter(isOrg);
  const byId = new Map(orgItems.map((item) => [item.id, item]));
  const generatedByLead = new Map<
    string,
    (TransferExecutionItem | PositionExecutionItem | EstablishmentExecutionItem)[]
  >();
  const leads = items.filter((item) => {
    if (isOrg(item)) return !item.cascadedFromItemId;
    // 兼职一行一组，来源组织作为外部依赖由运行器复核。
    if (item.adjustType === 'part_time') return true;
    // §7.4 / §8.4：新增 / 变更 / 停用转移生成的调动行与停用职位行，同来源组织行一组执行
    const source = item.generatedByItemId && byId.get(item.generatedByItemId);
    if (!source) return true;
    const generated = generatedByLead.get(source.id) ?? [];
    generated.push(item);
    generatedByLead.set(source.id, generated);
    return false;
  });
  const depth = (item: OrgExecutionItem, next: (i: OrgExecutionItem) => OrgExecutionItem | undefined) => {
    const seen = new Set([item.id]);
    for (let cur = next(item); cur && !seen.has(cur.id); cur = next(cur)) seen.add(cur.id);
    return seen.size - 1;
  };
  const orgLeads = leads.filter(isOrg);
  const orgDepth = await targetDepths(tx, tenantId, orgLeads, date);
  const changedAbove = await changedAncestorCounts(tx, tenantId, orgLeads, byId, date);
  const rank = (item: ExecutionItem): [number, number] => {
    if (item.adjustType === 1) return [1, depth(item, (i) => byId.get(i.parentItemId ?? ''))];
    if (item.adjustType === 2) return [2, changedAbove.get(item.id) ?? 0];
    if (item.adjustType === 'transfer') return [4, 0];
    if (item.adjustType === 'part_time') return [4, 1];
    // 编制：新增组织之后、职位与调动之前（§7.4）；同层按序号
    if (item.adjustType === 'establishment') return [3, 1];
    if (item.adjustType === 'position') return [item.operation === 1 || item.operation === 4 ? 3 : 5, 0];
    return [6, -(orgDepth.get(item.targetOrgId!) ?? 0)];
  };
  const ranked = leads.map((lead) => ({ lead, rank: rank(lead) }));
  ranked.sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.lead.seq - b.lead.seq);
  return ranked.map(({ lead }): ExecutionGroup => ({
    id: lead.id,
    lead,
    items: isOrg(lead)
      ? [
          ...orgItems.filter((item) => item.id === lead.id || item.cascadedFromItemId === lead.id),
          ...(generatedByLead.get(lead.id) ?? []),
        ]
      : [lead],
  }));
}

async function targetDepths(tx: Tx, tenantId: string, leads: readonly OrgExecutionItem[], date: string) {
  const ids = leads.filter((i) => i.adjustType === 3).map((i) => i.targetOrgId!);
  if (!ids.length) return new Map<string, number>();
  const rows = rowsOf<{ id: string; depth: number }>(
    await tx.execute(sql`WITH RECURSIVE versions AS (
        SELECT DISTINCT ON (org_id) id, org_id FROM org_versions
        WHERE tenant_id=${tenantId} AND start_date<=${date}::date ORDER BY org_id, start_date DESC, version_no DESC
      ), up AS (
        SELECT org_id AS id, org_id, 0 AS depth FROM versions WHERE org_id=ANY(${`{${ids.join(',')}}`}::uuid[])
        UNION ALL
        SELECT up.id, h.parent_org_id, up.depth + 1 FROM up JOIN versions v ON v.org_id=up.org_id
          JOIN org_hierarchy_links h ON h.tenant_id=${tenantId} AND h.version_id=v.id AND h.dimension='admin'
        WHERE up.depth < 64
      ) SELECT id, max(depth)::int AS depth FROM up GROUP BY id`),
  );
  return new Map(rows.map((row) => [row.id, row.depth]));
}

/**
 * 变更行在“生效日当前树叠加同单全部变更”的新树里，上行祖先链上有几个同单变更目标：祖先先于后代执行。
 * 链会穿过没有变更明细的中间组织（根→A→B→P，A 挂 P、B 移根时，A 须排在 B 之后）。
 */
async function changedAncestorCounts(
  tx: Tx,
  tenantId: string,
  leads: readonly OrgExecutionItem[],
  byId: ReadonlyMap<string, OrgExecutionItem>,
  date: string,
) {
  const changes = leads.filter((i) => i.adjustType === 2);
  const moved = new Set(changes.map((i) => i.targetOrgId!));
  const requested = new Map(changes.map((i) => [i.targetOrgId!, resolveParent(i, byId)]));
  const start = [...moved, ...[...requested.values()].filter((id): id is string => !!id)];
  const current = await adminParentsAt(tx, tenantId, start, date);
  const parentOf = (orgId: string) => (moved.has(orgId) && requested.get(orgId)) || current.get(orgId) || null;
  const counts = new Map<string, number>();
  for (const item of changes) {
    const seen = new Set<string>([item.targetOrgId!]);
    let count = 0;
    for (let cur = parentOf(item.targetOrgId!); cur && !seen.has(cur); cur = parentOf(cur)) {
      seen.add(cur);
      if (moved.has(cur)) count++;
    }
    counts.set(item.id, count);
  }
  return counts;
}

/** 生效日当前树中这些组织及其全部祖先的行政上级：orgId → parentOrgId。 */
async function adminParentsAt(tx: Tx, tenantId: string, ids: readonly string[], date: string) {
  if (!ids.length) return new Map<string, string | null>();
  const rows = rowsOf<{ org_id: string; parent_org_id: string | null }>(
    await tx.execute(sql`WITH RECURSIVE versions AS (
        SELECT DISTINCT ON (org_id) id, org_id FROM org_versions
        WHERE tenant_id=${tenantId} AND start_date<=${date}::date ORDER BY org_id, start_date DESC, version_no DESC
      ), up AS (
        SELECT v.org_id, h.parent_org_id FROM versions v
          JOIN org_hierarchy_links h ON h.tenant_id=${tenantId} AND h.version_id=v.id AND h.dimension='admin'
        WHERE v.org_id=ANY(${`{${ids.join(',')}}`}::uuid[])
        UNION
        SELECT v.org_id, h.parent_org_id FROM up JOIN versions v ON v.org_id=up.parent_org_id
          JOIN org_hierarchy_links h ON h.tenant_id=${tenantId} AND h.version_id=v.id AND h.dimension='admin'
      ) SELECT org_id, parent_org_id FROM up`),
  );
  return new Map(rows.map((row) => [row.org_id, row.parent_org_id]));
}

/** 新建行引用同单新建行时，沿引用链取第一个已存在的组织（§2.6）。 */
function resolveParent(
  item: OrgExecutionItem | undefined,
  byId: ReadonlyMap<string, OrgExecutionItem>,
  seen = 0,
): string | null {
  if (!item || seen > 64) return null;
  return item.parentOrgId ?? resolveParent(byId.get(item.parentItemId ?? ''), byId, seen + 1);
}

/** §7.6 涉及组织集合：审批时写成 S、执行开始按当前树重算 S′；只计非暂存行。 */
export async function groupScope(
  tx: Tx,
  tenantId: string,
  group: ExecutionGroup,
  items: readonly ExecutionItem[],
  date: string,
  partTimeSnapshot?: ReadonlyMap<string, PartTimeSource>,
): Promise<string[]> {
  const byId = new Map(items.filter(isOrg).map((item) => [item.id, item]));
  const scope = new Set<string>();
  const subtrees: string[] = [];
  const add = (id: string | null | undefined) => id && scope.add(id);
  for (const item of group.items) {
    if (item.adjustType === 'position') {
      for (const id of await positionOrganizations(tx, { ...item, adjustType: item.operation }, date)) add(id);
      continue;
    }
    if (item.adjustType === 'establishment') {
      add(item.orgId ?? (await anchorOrg(tx, item)));
      continue;
    }
    if (item.adjustType === 'part_time') {
      const sources = partTimeSnapshot ?? (await partTimeSources(tx, tenantId, sourceIds([item]), date));
      add(sources.get(item.partTimeRecordId ?? '')?.departmentId);
      add(item.departmentId ?? resolveParent(byId.get(item.departmentItemId ?? ''), byId));
      continue;
    }
    if (item.adjustType === 'transfer') {
      const source = await findCurrentRecord(tx, tenantId, item.employeeId, date);
      add(source?.fields.departmentId);
      add(item.departmentId ?? resolveParent(byId.get(item.departmentItemId ?? ''), byId));
      continue;
    }
    if (item.adjustType === 1) add(resolveParent(item, byId));
    else add(item.targetOrgId);
    if (item.adjustType === 2) add(item.parentOrgId);
    if (item.adjustType === 3 || (item.adjustType === 2 && item.addEmployment)) subtrees.push(item.targetOrgId!);
    add(item.transferToOrgId);
    if (item.transferToItemId) add(resolveParent(byId.get(item.transferToItemId), byId));
  }
  for (const id of await orgSubtreeAt(tx, tenantId, subtrees, date)) scope.add(id);
  return [...scope].sort();
}

/** 按物理表读写组员，仍在同一 fenced 事务中。 */
export function executionPartitions(items: readonly ExecutionItem[]) {
  const orgIds: string[] = [];
  const partTimeIds: string[] = [];
  const transferIds: string[] = [];
  const positionIds: string[] = [];
  const establishmentIds: string[] = [];
  for (const item of items) {
    if (isOrg(item)) orgIds.push(item.id);
    else if (item.adjustType === 'transfer') transferIds.push(item.id);
    else if (item.adjustType === 'part_time') partTimeIds.push(item.id);
    else if (item.adjustType === 'establishment') establishmentIds.push(item.id);
    else positionIds.push(item.id);
  }
  return [
    { table: sql.identifier('org_adjustment_org_items'), ids: orgIds },
    { table: sql.identifier('org_adjustment_part_time_items'), ids: partTimeIds },
    { table: sql.identifier('org_adjustment_transfer_items'), ids: transferIds },
    { table: sql.identifier('org_adjustment_position_items'), ids: positionIds },
    { table: sql.identifier('org_adjustment_establishment_items'), ids: establishmentIds },
  ].filter(({ ids }) => ids.length);
}

export function executionRefs(item: ExecutionItem) {
  if (isOrg(item)) return [item.parentItemId, item.transferToItemId];
  if (item.adjustType === 'position' || item.adjustType === 'establishment') return [item.orgItemId];
  // 调动与兼职都引用部门、职位和来源明细。
  return [item.departmentItemId, item.positionItemId, item.generatedByItemId];
}
