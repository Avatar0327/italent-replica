/**
 * 组织明细与生效日行政树的叠加（R2-T08 §5.2 / §5.6）：写入、整单校验、改头收窄范围共用同一份快照与口径。
 * 范围判定按生效日原树 + 本单新增行（不以明细拟变更上级扩大已有组织范围）；循环 / 层级 / 停用整支 / 引用交 `planOrgTree`。
 */
import { loadEstablishments, type EstablishmentRow } from './establishment-items.js';
import type { Tx } from '@italent/db';
import {
  isInAdjustmentRange,
  planOrgTree,
  type AdjustmentOrgRef,
  type AdjustmentRangeNode,
  type OrgPlanIssue,
  type OrgPlanItem,
  type OrgPlanReason,
} from '@italent/domain';
import { AppError } from '../../errors.js';
import { loadOrgSnapshot, type OrgRecord } from '../org/read-model.js';
import type { OrgWriteContext } from '../org/validation.js';
import { PARENT_ORG_FIELD, TARGET_ORG_FIELD } from './envelope.js';
import { loadItems, type OrgItem } from './items-store.js';
import type { AdjustmentView, WriteContext } from './service.js';
import { loadTransfers, sourceDepartments, type TransferItem } from './transfer-items-store.js';

import { loadPartTimes, type PartTimeItem } from './part-time-items.js';
import { loadPositions, type PositionRow } from './position-items.js';

export const OUT_OF_RANGE = 'ORG_ADJUSTMENT_OUT_OF_RANGE';
export const PLAN_MESSAGES: Record<OrgPlanReason, string> = {
  ORG_ADJUSTMENT_CYCLE: '上级组织不能是该组织自己或其下级',
  ORG_ADJUSTMENT_LEVEL_EXCEEDED: '组织层级不能超过 10 级',
  ORG_ADJUSTMENT_PARENT_STOPPED: '上级组织在本单中已停用',
  ORG_ADJUSTMENT_ITEM_REFERENCE: '引用的组织或明细不存在',
};

type Actor = Pick<WriteContext, 'userId' | 'timezone'>;
export interface ItemWorld {
  readonly tenantId: string;
  /** 当前操作人和租户时区：只有做整单校验的入口才带，职责转交、变更合同按这两项判（F-804）。 */
  readonly operator?: Actor | undefined;
  readonly view: AdjustmentView;
  readonly items: OrgItem[];
  /** 生效日快照（含停用组织）。 */
  readonly orgs: ReadonlyMap<string, OrgRecord>;
  /** 调动明细（BE-11c-b）与各行基线任职里的来源部门（“变更前”不单独建列）。 */
  readonly transfers: TransferItem[];
  readonly positions: PositionRow[];
  readonly partTimes: PartTimeItem[];
  readonly establishments: EstablishmentRow[];
  readonly transferSources: ReadonlyMap<string, string | null>;
}

/** 生成行跟随暂存的来源组织行（§3 暂存明细，DEC-644 A-8）：只做授权与格式校验，不进业务校验、基线、生成依据与执行。 */
export const followsStaged = (row: { readonly generatedByItemId: string | null }, staged: ReadonlySet<string>) =>
  row.generatedByItemId !== null && staged.has(row.generatedByItemId);

/**
 * 参加整单业务校验与基线的调动行（P2-09）：去掉跟随暂存来源的生成行。提交 / 重提、审批中编辑、同意前兜底与路由 7
 * 都经 `assertWhole` / `checkWorld` 用这一份；授权（§6.3）仍对全部行判。
 */
export function liveTransfers(world: Pick<ItemWorld, 'items' | 'transfers'>): TransferItem[] {
  const staged = new Set(world.items.filter((item) => item.isStaged).map((item) => item.id));
  return world.transfers.filter((row) => !followsStaged(row, staged));
}

/** `view` 可以是改后的头（审批中编辑的候选状态）；组织快照按它的生效日取。 */
export async function loadWorld(tx: Tx, tenantId: string, view: AdjustmentView, operator?: Actor): Promise<ItemWorld> {
  const items = await loadItems(tx, tenantId, view.id);
  const snapshot = await loadOrgSnapshot(tx, tenantId, view.effectiveDate);
  const transfers = await loadTransfers(tx, tenantId, view.id);
  const transferSources = await sourceDepartments(tx, tenantId, transfers);
  const positions = await loadPositions(tx, tenantId, view.id);
  const establishments = await loadEstablishments(tx, tenantId, view.id);
  return {
    tenantId,
    operator,
    view,
    items,
    positions,
    establishments,
    partTimes: await loadPartTimes(tx, tenantId, view.id),
    orgs: new Map(snapshot.map((org) => [org.id, org])),
    transfers,
    transferSources,
  };
}

/** 复用组织模块只读判断所需的上下文：只用到租户与当前时刻（编码预占是否过期），不落组织版本。 */
export function orgContext(tenantId: string, now = new Date(0)): OrgWriteContext {
  return { tenantId, userId: '', timezone: 'UTC', rootName: '', now, commandId: '', expectedRevision: 0 };
}

export const orgRef = (id: string): AdjustmentOrgRef => ({ kind: 'org', id });
export const itemRef = (id: string): AdjustmentOrgRef => ({ kind: 'item', id });
const parentRef = (item: OrgItem) =>
  item.parentOrgId ? orgRef(item.parentOrgId) : item.parentItemId ? itemRef(item.parentItemId) : null;

export function rangeNodes(world: ItemWorld, items: readonly OrgItem[]): AdjustmentRangeNode[] {
  const nodes: AdjustmentRangeNode[] = [...world.orgs.values()].map((org) => ({
    ref: orgRef(org.id),
    parent: org.parents.admin?.parentId ? orgRef(org.parents.admin.parentId) : null,
  }));
  for (const item of items) if (item.adjustType === 1) nodes.push({ ref: itemRef(item.id), parent: parentRef(item) });
  return nodes;
}

/**
 * 行的目标与新上级须在调整范围内；返回第一个不在范围的组织（新增行取行 ID）。连带行也判目标：建行时按原树天然
 * 在范围内，但之后可能被外部移出，刷新基线不豁免（第 3 轮 P2-R2-2）。
 */
export function outOfRange(world: ItemWorld, items: readonly OrgItem[], range: readonly string[]) {
  const nodes = rangeNodes(world, items);
  const misses: { itemId: string; orgId: string; field: string }[] = [];
  for (const item of items) {
    // 每个待判的组织带上它的字段来源：信封里的 orgId 随命中字段的查看权，不一律按目标组织（第 6 轮 P2-1）。
    const refs = [
      { ref: item.adjustType === 1 ? itemRef(item.id) : orgRef(item.targetOrgId!), field: TARGET_ORG_FIELD },
    ];
    const parent = item.adjustType === 2 ? parentRef(item) : null;
    if (parent) refs.push({ ref: parent, field: PARENT_ORG_FIELD });
    const miss = refs.find(({ ref }) => !isInAdjustmentRange(ref, range, nodes));
    if (miss) misses.push({ itemId: item.id, orgId: miss.ref.id, field: miss.field });
  }
  return misses;
}

export function assertInRange(world: ItemWorld, items: readonly OrgItem[], item: OrgItem) {
  const [miss] = outOfRange(world, items, world.view.adjustmentRange).filter((m) => m.itemId === item.id);
  if (miss) {
    throw new AppError('VALIDATION_FAILED', '组织不在本单调整范围内', {
      reason: OUT_OF_RANGE,
      orgId: miss.orgId,
      field: miss.field,
    });
  }
}

export function planIssues(world: ItemWorld, items: readonly OrgItem[]): OrgPlanIssue[] {
  const root = world.tenantId;
  const orgs = [...world.orgs.values()].map((org) => ({
    id: org.id,
    parentId: org.parents.admin?.parentId ?? (org.id === root ? null : root),
  }));
  const planItems = items.map((item): OrgPlanItem => ({
    id: item.id,
    adjustType: item.adjustType,
    targetOrgId: item.targetOrgId,
    parent: parentRef(item),
    isStaged: item.isStaged,
  }));
  return planOrgTree({ rootId: root, orgs, items: planItems });
}

/**
 * 写入时只拦本次操作新造成的问题：按“原因 + 违规节点”比较操作前后（问题行只是归属，可能落在别的行上，第 2 轮 P2-5）；
 * 操作前已有的问题保留，由整单校验列出。
 */
export function assertPlan(world: ItemWorld, before: readonly OrgItem[], after: readonly OrgItem[]) {
  const existing = new Set(planIssues(world, before).flatMap((i) => i.nodes.map((node) => `${i.reason}:${node}`)));
  const hit = planIssues(world, after).find((i) => i.nodes.some((node) => !existing.has(`${i.reason}:${node}`)));
  if (hit)
    throw new AppError('VALIDATION_FAILED', PLAN_MESSAGES[hit.reason], { reason: hit.reason, itemId: hit.itemId });
}
