/**
 * R2-T08 §5.7 / §5.8 E3 的“实际写入编制对象”计划：停用整支之外，普通增减编（生效日现行对象）与带编调动
 * （调出侧本级、无编制时回退到最近有编制的行政祖先，调入侧本级）都在生效日 E 写入。提交 / 重提 / 同意与执行组首写前
 * 用同一份计划，对象在 E 之后另有版本时同样拒绝，而不是等执行写口才失败（P2-7）。纯只读。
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

export interface WritePlan {
  /** 普通增减编行的组织。 */
  readonly adjustOrgIds: readonly string[];
  readonly carried: readonly CarriedSides[];
}

export const NO_WRITES: WritePlan = { adjustOrgIds: [], carried: [] };

/** 增减编写入对象：期间覆盖生效日的编制对象（同组织期间不重叠，DEC-295①）。 */
async function adjustObjects(tx: Tx, tenantId: string, orgIds: readonly string[], date: string) {
  if (!orgIds.length) return [];
  return rowsOf<LaterVersionObject>(
    await tx.execute(sql`SELECT o.id AS "objectId", o.org_id AS "orgId" FROM establishment_objects o
      WHERE o.tenant_id=${tenantId} AND o.org_id=ANY(${`{${orgIds.join(',')}}`}::uuid[])
        AND o.period_start<=${date}::date AND o.period_end>=${date}::date`),
  );
}

/** 调出侧：本级有可用编制就用本级，否则沿行政链取最近有编制的祖先（DEC-295②，与带编写入同口径）。 */
async function sourceObjects(tx: Tx, tenantId: string, sourceId: string, date: string) {
  const seen = new Set<string>();
  for (let org: string | null = sourceId; org && !seen.has(org) && seen.size < 10000;) {
    seen.add(org);
    const found = await findCarriedCandidates(tx, tenantId, [org], date, date);
    if (found.length) return found.map((row) => ({ objectId: row.id, orgId: row.orgId }));
    org = await parentOrg(tx, tenantId, org, date);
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
    keep(await sourceObjects(tx, tenantId, sourceId, date));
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
