/**
 * R2-T08 §5.7 / §8.4 停用组织时结束整支的编制：停用的组织加级联下级，期间覆盖或晚于生效日的编制对象各追加一条
 * ended 版本（覆盖 E 的在 E 结束，更晚期间的在自己的期间起点结束，整组最多 120 个期间）。无论是否勾选“同步编制”
 * 都执行，与组织停用同组同事务；重跑时已结束的对象幂等跳过。
 */
import { sql, type Tx } from '@italent/db';
import { AppError } from '../../../errors.js';
import { rowsOf } from '../../approval/context.js';
import { endCapacity } from '../../establishment/capacity-service.js';
import { adminParents } from '../../establishment/org-reader.js';
import { lockEstablishment, type EstablishmentContext } from '../../establishment/store.js';
import { createGroupCollector, validateGroupCapacities } from '../../establishment/group-collector.js';
import type { GroupExecutor, GroupInput } from '../execution-groups.js';

const PERIOD_LIMIT = 120;

/** 组内编制写入的上下文：系统身份，带本单 ID（审计 trigger）与本组收集器（§5.8）。 */
export function establishmentContext(input: GroupInput, expectedRevision = 0): EstablishmentContext {
  return {
    tenantId: input.tenantId,
    userId: null, // 系统任务：审计操作人为空（EstablishmentContext 约定）
    timezone: input.timezone,
    now: input.now,
    commandId: input.commandId,
    expectedRevision,
    orgAdjustmentId: input.adjustment.id,
    orgAdjustmentGroup: input.establishment,
  };
}

export async function endSubtreeEstablishments(tx: Tx, input: GroupInput, orgIds: readonly string[]): Promise<void> {
  if (!orgIds.length) return;
  const date = input.adjustment.effectiveDate;
  // 先取编制锁再读 revision：endCapacity 里重取是可重入的，不会在两次读之间被别的写入推进版本
  await lockEstablishment(tx, establishmentContext(input));
  const objects = rowsOf<{ id: string; orgId: string; periodStart: string; revision: number }>(
    await tx.execute(sql`SELECT id, org_id AS "orgId", period_start::text AS "periodStart", revision
      FROM establishment_objects
      WHERE tenant_id=${input.tenantId} AND org_id=ANY(${`{${orgIds.join(',')}}`}::uuid[])
        AND period_end >= ${date}::date
      ORDER BY org_id, period_start`),
  );
  // §5.7 / §8.4：整组最多结束 120 个期间（不是每个部门各 120 个）
  if (objects.length > PERIOD_LIMIT) throw new AppError('PAYLOAD_TOO_LARGE', `整组最多结束 ${PERIOD_LIMIT} 个编制期间`);
  // 自底向上：按 E 当天组内真实父子关系拓扑排序（子先于父，同批按组织 ID），不依赖深度或 UUID 顺序；父级汇总校验推迟到组末
  const rank = bottomUpRank(orgIds, await adminParents(tx, input.tenantId, orgIds, date));
  objects.sort((a, b) => rank.get(a.orgId)! - rank.get(b.orgId)! || a.periodStart.localeCompare(b.periodStart));
  for (const object of objects) {
    const endDate = object.periodStart > date ? object.periodStart : date;
    await endCapacity(tx, establishmentContext(input, object.revision), object.id, endDate, {
      deferConstraints: true,
    });
  }
}

/**
 * 组内拓扑序（Kahn）：组内下级全部排过的组织才可出列，同批按组织 ID；成环（不应出现）的剩余组织按 ID 排在最后。
 * 父不在组内的边不计，组内关系只看直接上级：整支停用的组织集合是连通的子树。
 */
function bottomUpRank(orgIds: readonly string[], parents: ReadonlyMap<string, string>): Map<string, number> {
  const inGroup = new Set(orgIds);
  const pending = new Map<string, number>([...inGroup].map((id) => [id, 0]));
  for (const id of inGroup) {
    const parent = parents.get(id);
    if (parent && parent !== id && inGroup.has(parent)) pending.set(parent, pending.get(parent)! + 1);
  }
  const rank = new Map<string, number>();
  let ready = [...inGroup].filter((id) => pending.get(id) === 0).sort();
  while (ready.length) {
    const next: string[] = [];
    for (const id of ready) {
      rank.set(id, rank.size);
      const parent = parents.get(id);
      if (!parent || parent === id || !inGroup.has(parent)) continue;
      const left = pending.get(parent)! - 1;
      pending.set(parent, left);
      if (left === 0) next.push(parent);
    }
    ready = next.sort();
  }
  for (const id of [...inGroup].filter((id) => !rank.has(id)).sort()) rank.set(id, rank.size);
  return rank;
}

/**
 * §5.8 组内编制末级校验的包装：给执行器注入本组收集器，执行器返回后（仍在 fenced 组事务内、提交之前）把收集到的
 * 对象按末级状态统一校验；失败整组回滚，作为业务失败写回。嵌套调用（组执行器套源执行器）复用外层收集器。
 */
export function withEstablishmentGroup(executor: GroupExecutor): GroupExecutor {
  return async (tx, input) => {
    if (input.establishment) return executor(tx, input);
    const collector = createGroupCollector();
    const outcome = await executor(tx, { ...input, establishment: collector });
    await validateGroupCapacities(tx, establishmentContext({ ...input, establishment: collector }), collector);
    return outcome;
  };
}
