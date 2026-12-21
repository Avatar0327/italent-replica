/**
 * AC-TRF-68 上限边界夹具（第 3 轮 P2-1 / P2-2）：把真实的在途草稿 / 已落地独立业务批量复制到真实边界附近。
 * 复制的是真实入口产生的行（保留全部约束，同员工同周期），不手写形状。
 */
import { randomUUID } from 'node:crypto';
import { sql, withTenant, type Db } from '@italent/db';

/** 业务 ID 排序的两端（uuid 按字节比较）：隐藏候选放在最前 / 最后，固定它与“前 1001 条”截断边界的相对位置。 */
export const FIRST_ID = '00000000-0000-4000-8000-000000000000';
export const LAST_ID = 'ffffffff-ffff-4fff-bfff-ffffffffffff';

/** 已落地副本的生效日：计划日 10-05 之后、原业务 10-07 之前。 */
const COPY_DATE = '2026-10-06';

type Fragment = ReturnType<typeof sql>;
const copiesOf = (count: number, ids?: readonly string[]) =>
  sql`jsonb_to_recordset(${JSON.stringify(
    Array.from({ length: count }, (_, n) => ({
      b: ids?.[n] ?? randomUUID(),
      p: randomUUID(),
      e: randomUUID(),
      n: n + (ids ? 500000 : 0),
    })),
  )}::jsonb) AS c(b uuid, p uuid, e uuid, n int)`;

/** 把 `source` 查询的每一行与 `rows` 交叉，用 `replacements` 覆盖列后原样插入 `table`。 */
const insertCopies = (
  tx: Parameters<Parameters<typeof withTenant>[2]>[0],
  table: string,
  source: Fragment,
  rows: Fragment,
  replacements: Fragment,
) =>
  tx.execute(sql`INSERT INTO ${sql.identifier(table)}
    SELECT (jsonb_populate_record(NULL::${sql.identifier(table)}, to_jsonb(s) || ${replacements})).*
    FROM (${source}) s CROSS JOIN ${rows}`);

/**
 * 复制真实草稿的最新载荷版本与最新状态事件 `count` 份（独立业务 ID，其余列原样保留）。
 * `ids` 指定各份的业务 ID（排序位置）；`departmentId` 把副本的部门改成另一个部门（受限角色看不到的候选）。
 */
export async function cloneDraft(
  db: Db,
  tenantId: string,
  draftId: string,
  count: number,
  options: { ids?: readonly string[]; departmentId?: string } = {},
) {
  const rows = copiesOf(count, options.ids);
  const department = options.departmentId ? sql`, 'department_id', ${options.departmentId}::uuid` : sql``;
  await withTenant(db, tenantId, async (tx) => {
    await insertCopies(
      tx,
      'employment_business_objects',
      sql`SELECT * FROM employment_business_objects WHERE tenant_id=${tenantId} AND id=${draftId}::uuid`,
      rows,
      sql`jsonb_build_object('id', c.b)`,
    );
    await insertCopies(
      tx,
      'employment_payload_versions',
      sql`SELECT * FROM employment_payload_versions WHERE tenant_id=${tenantId} AND business_id=${draftId}::uuid
        ORDER BY version_no DESC LIMIT 1`,
      rows,
      sql`jsonb_build_object('id', c.p, 'business_id', c.b${department})`,
    );
    await insertCopies(
      tx,
      'employment_state_events',
      sql`SELECT * FROM employment_state_events WHERE tenant_id=${tenantId} AND business_id=${draftId}::uuid
        ORDER BY event_no DESC LIMIT 1`,
      rows,
      sql`jsonb_build_object('id', c.e, 'business_id', c.b, 'payload_version_id', c.p, 'event_seq', 1000000 + c.n)`,
    );
  });
}

/**
 * 复制已落地独立业务 `count` 份：业务头、最新载荷与状态、任职记录、时间轴行与字段来源行。
 * 副本的生效日固定在 `COPY_DATE`（晚于迟到调动的计划日、早于原业务与实际执行日），区间为空：不触碰区间排他约束，
 * 也不会成为 L 落地时“紧邻的前一条”被重设区间（应用角色对时间轴只能改区间）。`departmentId` 把副本的部门改成另一个部门。
 * `origins: false` 不复制字段来源行：隐藏副本只用来撑大候选数，来源行是最慢的一张表，而受限操作人从不读它们。
 * 副本都挂在同一个员工下，“时间轴完整”的延迟约束触发器对每一行都聚合该员工的全部记录（平方级），所以已落地副本
 * 不宜到十万级（应用角色也无权暂停触发器）；十万级的物理熔断只用草稿副本验证。
 */
export async function cloneLanded(
  db: Db,
  tenantId: string,
  landedId: string,
  count: number,
  options: { ids?: readonly string[]; departmentId?: string; origins?: boolean } = {},
) {
  const rows = copiesOf(count, options.ids);
  const department = options.departmentId ? sql`, 'department_id', ${options.departmentId}::uuid` : sql``;
  await withTenant(db, tenantId, async (tx) => {
    await insertCopies(
      tx,
      'employment_business_objects',
      sql`SELECT * FROM employment_business_objects WHERE tenant_id=${tenantId} AND id=${landedId}::uuid`,
      rows,
      sql`jsonb_build_object('id', c.b)`,
    );
    await insertCopies(
      tx,
      'employment_payload_versions',
      sql`SELECT * FROM employment_payload_versions WHERE tenant_id=${tenantId} AND business_id=${landedId}::uuid
        ORDER BY version_no DESC LIMIT 1`,
      rows,
      sql`jsonb_build_object('id', c.p, 'business_id', c.b${department})`,
    );
    await insertCopies(
      tx,
      'employment_state_events',
      sql`SELECT * FROM employment_state_events WHERE tenant_id=${tenantId} AND business_id=${landedId}::uuid
        ORDER BY event_no DESC LIMIT 1`,
      rows,
      sql`jsonb_build_object('id', c.e, 'business_id', c.b, 'payload_version_id', c.p, 'event_seq', 1000000 + c.n)`,
    );
    await insertCopies(
      tx,
      'employment_records',
      sql`SELECT * FROM employment_records WHERE tenant_id=${tenantId} AND id=${landedId}::uuid`,
      rows,
      sql`jsonb_build_object('id', c.b, 'payload_version_id', c.p, 'start_date', ${COPY_DATE}::date${department})`,
    );
    await insertCopies(
      tx,
      'employment_timeline',
      sql`SELECT * FROM employment_timeline WHERE tenant_id=${tenantId} AND record_id=${landedId}::uuid`,
      rows,
      sql`jsonb_build_object('record_id', c.b, 'start_date', ${COPY_DATE}::date, 'sort_order', 1000 + c.n,
        'valid_during', 'empty')`,
    );
    if (options.origins === false) return;
    await insertCopies(
      tx,
      'employment_field_origins',
      sql`SELECT * FROM employment_field_origins WHERE tenant_id=${tenantId} AND business_id=${landedId}::uuid`,
      rows,
      sql`jsonb_build_object('id', gen_random_uuid(), 'business_id', c.b, 'payload_version_id', c.p,
        'record_id', c.b)`,
    );
  });
}
