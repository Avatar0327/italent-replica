import { randomUUID } from 'node:crypto';
import { sql, type Tx } from '@italent/db';
import type { SQL } from 'drizzle-orm';
import { resolveLateExecution } from '@italent/domain';
import { validateTransferReposition } from './write-service.js';
import { personnelHooks } from './personnel-hooks.js';
import { rederiveRepositionedStatus } from './employee-status.js';
import { REBUILD_REQUIRED } from './activation-store.js';
import type { ModuleScope } from '../permission/scope-types.js';
import { auditEmployment } from './context.js';
import { businessVisibleSql } from './late-window-visible.js';
import { insertEmploymentRow, rowsOf, type LockedEmploymentBusiness } from './record-store.js';
import { insertEmploymentTimeline, operationKey, plannedEffectiveDate, timelinePosition } from './timeline.js';
import type { EmploymentContext, EmploymentRecord } from './types.js';

export { REBUILD_REQUIRED };

/** 失败 detail 里最多保留的区间内记录数；超过时仍记 REBUILD_REQUIRED，只标 truncated（设计 §2.3）。 */
export const LATE_WINDOW_LIMIT = 1000;

export interface LateWindowBlocker {
  readonly id: string;
  readonly kind: string;
  readonly effectiveDate: string;
  /** true = 已落地的任职版本；false = 未落地的申请单（草稿 / 审批中 / 已批准 / 已驳回）。 */
  readonly materialized: boolean;
}

export interface LateWindow {
  readonly blockers: LateWindowBlocker[];
  readonly truncated: boolean;
}

/**
 * 条件 h（离职 / 退休）失败时门禁那条 SQL 纳入的完整拦路成员（F-036 §6.4，DEC-1147），按 (计划日, id)。
 * 名单放在私有字段里：对象展开、JSON 序列化、util.inspect 都读不到，只有写失败尝试时经 ids() 取出（F-641 第 7 轮）。
 */
export class ExitWindowMembers {
  readonly #ids: readonly string[];

  constructor(ids: readonly string[]) {
    this.#ids = Object.freeze([...ids]);
  }

  ids(): readonly string[] {
    return this.#ids;
  }
}

/** 条件 h 的门禁结果：窗口样本与完整成员分开放，传窗口的地方不会顺带传成员。 */
export interface ExitWindowGate {
  readonly window: LateWindow;
  readonly members: ExitWindowMembers;
}

/**
 * 迟到调动 L 在时间轴上的位置：已落地取现有行（之后的行算区间内，严格大于）；未落地按 DEC-108 算出它落在计划日的
 * 插入位置（该位置及之后的行会随它插入而后移，算区间内，大于等于）。
 */
async function lateWindowPoint(
  tx: Tx,
  ctx: Pick<EmploymentContext, 'tenantId'>,
  business: Pick<LockedEmploymentBusiness, 'id' | 'employeeId'>,
  plannedEffectiveDate: string,
) {
  const [existing] = rowsOf<{ date: string; order: number }>(
    await tx.execute(sql`
    SELECT start_date::text AS date, sort_order AS "order" FROM employment_timeline
    WHERE tenant_id=${ctx.tenantId} AND record_id=${business.id}::uuid`),
  );
  if (existing) return { date: existing.date, order: Number(existing.order), inclusive: false };
  const position = await timelinePosition(tx, ctx, business.employeeId, plannedEffectiveDate, business.id);
  return { date: position.date, order: position.order, inclusive: true };
}

/**
 * [计划日, 实际执行日) 内、排在迟到调动 L 之后的其他任职版本（组织调整、其他调动、离职等，不分 kind），以及尚未落地、
 * 原计划日落在区间内且排在 L 之后的其他申请单（草稿 / 审批中 / 已批准 / 已驳回都算，DEC-278 补登）。“之后”用 C-3 的
 * 同日规则：原计划日更晚，或同日而操作序号更晚（与 timelinePosition 同一口径）；排在 L 之前的记录不随它移动，不算区间内。
 * limit 只供测试缩小上限。这是内部全量窗口（迟到调动重建）：只给样本与 truncated，不产生完整成员；
 * 条件 h 的受限操作人可见过滤与完整成员走 exitWindowGate（F-641 第 7 轮 P2-10）。
 */
export async function lateWindowBlockers(
  tx: Tx,
  ctx: Pick<EmploymentContext, 'tenantId'>,
  business: Pick<LockedEmploymentBusiness, 'id' | 'employeeId'>,
  planned: string,
  executionDate: string,
  limit = LATE_WINDOW_LIMIT,
): Promise<LateWindow> {
  const window = await lateWindowRows(tx, ctx, business, planned, executionDate, undefined);
  const rows = rowsOf<LateWindowBlocker>(
    await tx.execute(sql`SELECT w.id, w.kind, w."effectiveDate", w.materialized FROM (${window}) w
      ORDER BY w."effectiveDate", w.id LIMIT ${limit + 1}`),
  );
  return sampleOf(rows, limit);
}

/**
 * 条件 h（离职 / 退休）专用的窗口门禁：与 lateWindowBlockers 同一段窗口 SQL，另在同一条语句里聚合完整成员。
 * READ COMMITTED 下两条语句各取快照，锁外的汇报线 / 部门归属可能在两条之间变化（P2-8），所以样本与成员必须同出一条。
 * 成员只经这里取得（F-641 第 7 轮 P2-10）：共享窗口函数不产生成员，调动重建与以后的调用方默认拿不到。
 * visibleTo：真实注入的受限操作人——可见性谓词在 LIMIT 之前过滤（DEC-1147），看不见的项既不进明细、不进成员，
 * 也不占上限、不触发 truncated；不传是内部全量窗口（系统、HR 重试）。
 */
export async function exitWindowGate(
  tx: Tx,
  ctx: Pick<EmploymentContext, 'tenantId'>,
  business: Pick<LockedEmploymentBusiness, 'id' | 'employeeId'>,
  planned: string,
  executionDate: string,
  visibleTo: ModuleScope | undefined,
  limit = LATE_WINDOW_LIMIT,
): Promise<ExitWindowGate> {
  const window = await lateWindowRows(tx, ctx, business, planned, executionDate, visibleTo);
  // 完整成员只挂在第一行，不随每条样本重复；窗口为空时仍有一行（样本列为空）带回空数组。
  const rows = rowsOf<Partial<LateWindowBlocker> & { members: string[] | null }>(
    await tx.execute(sql`WITH w AS (${window}),
      m AS (SELECT COALESCE(jsonb_agg(w.id ORDER BY w."effectiveDate", w.id), '[]'::jsonb) AS members FROM w),
      s AS (SELECT w.*, row_number() OVER (ORDER BY w."effectiveDate", w.id) AS n FROM w
        ORDER BY w."effectiveDate", w.id LIMIT ${limit + 1})
      SELECT s.id, s.kind, s."effectiveDate", s.materialized,
        CASE WHEN s.n IS NULL OR s.n = 1 THEN m.members END AS members
      FROM m LEFT JOIN s ON true ORDER BY s.n`),
  );
  // 窗口为空时那一行没有样本列；sampleOf 只取四个样本字段，成员列不会混进 blockers
  const blockers = rows.filter(({ id }) => typeof id === 'string') as LateWindowBlocker[];
  return { window: sampleOf(blockers, limit), members: new ExitWindowMembers(rows[0]?.members ?? []) };
}

/** 取到的 limit + 1 行截成样本：多出的一行只用来判定 truncated。 */
const sampleOf = (rows: readonly LateWindowBlocker[], limit: number): LateWindow => ({
  blockers: rows.slice(0, limit).map(({ id, kind, effectiveDate, materialized }) => ({
    id,
    kind,
    effectiveDate,
    materialized,
  })),
  truncated: rows.length > limit,
});

/** 窗口查询本体（不排序、不截断）：lateWindowBlockers 与 exitWindowGate 共用，各自在同一条语句里取样。 */
async function lateWindowRows(
  tx: Tx,
  ctx: Pick<EmploymentContext, 'tenantId'>,
  business: Pick<LockedEmploymentBusiness, 'id' | 'employeeId'>,
  planned: string,
  executionDate: string,
  visibleTo: ModuleScope | undefined,
): Promise<SQL> {
  const point = await lateWindowPoint(tx, ctx, business, planned);
  const after = point.inclusive ? sql`>=` : sql`>`;
  const plannedOf = plannedEffectiveDate(ctx.tenantId, sql`b.id`, sql`p.effective_date`);
  const visible = (id: SQL) => businessVisibleSql(ctx.tenantId, visibleTo, sql`${business.employeeId}::uuid`, id);
  return sql`
    SELECT t.record_id AS id, r.kind, t.start_date::text AS "effectiveDate", true AS materialized
    FROM employment_timeline t
    JOIN employment_records r ON r.tenant_id=t.tenant_id AND r.id=t.record_id
    WHERE t.tenant_id=${ctx.tenantId} AND t.employee_id=${business.employeeId}::uuid
      AND (t.start_date,t.sort_order) ${after} (${point.date}::date,${point.order})
      AND t.start_date<${executionDate}::date AND ${visible(sql`t.record_id`)}
    UNION ALL
    SELECT b.id, p.kind, p.effective_date::text AS "effectiveDate", false AS materialized
    FROM employment_business_objects b
    JOIN LATERAL (SELECT kind, effective_date FROM employment_payload_versions p
      WHERE p.tenant_id=b.tenant_id AND p.business_id=b.id ORDER BY p.version_no DESC LIMIT 1) p ON true
    JOIN LATERAL (SELECT state FROM employment_state_events s
      WHERE s.tenant_id=b.tenant_id AND s.business_id=b.id ORDER BY s.event_no DESC LIMIT 1) s ON true
    WHERE b.tenant_id=${ctx.tenantId} AND b.employee_id=${business.employeeId}::uuid AND b.id<>${business.id}::uuid
      AND s.state IN ('draft','in_review','approved','rejected') AND ${visible(sql`b.id`)}
      AND NOT EXISTS (SELECT 1 FROM employment_records r WHERE r.tenant_id=b.tenant_id AND r.id=b.id)
      -- DEC-677：依赖本退休的返聘会顺延到退休后，不能反过来阻塞退休的迟到落地。
      AND NOT EXISTS (SELECT 1 FROM retire_rehire_dependencies d WHERE d.tenant_id=b.tenant_id
        AND d.business_id=b.id AND d.retirement_id=${business.id}::uuid AND d.invalidated_at IS NULL)
      AND ${plannedOf}>=${planned}::date AND ${plannedOf}<${executionDate}::date
      AND (${plannedOf}>${planned}::date
        OR ${operationKey(ctx.tenantId, sql`b.id`)}>${operationKey(ctx.tenantId, sql`${business.id}::uuid`)})`;
}

export async function postponeLateTransfer(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  today: string,
  record: EmploymentRecord | null,
) {
  const previous = business.payload;
  // 是否追加改期版本只看最新载荷（DEC-272）：已顺延到执行日的不再追加。
  if (!resolveLateExecution({ plannedEffectiveDate: previous.effectiveDate, executionDate: today }).late) return;
  const next = {
    ...previous,
    id: randomUUID(),
    versionNo: previous.versionNo + 1,
    previousVersionId: previous.id,
    effectiveDate: today,
    commandId: ctx.commandId,
    triggerBusinessId: business.id,
    ...(record
      ? { fields: record.fields, customFields: record.customFields, isRecordSnapshot: true, deferredFieldCodes: [] }
      : {}),
  };
  const { fields, ...metadata } = next;
  const markers = await insertEmploymentRow(
    tx,
    'employment_payload_versions',
    { ...metadata, ...fields, createdAt: ctx.now.toISOString() },
    { ctx, origins: 'carry-only' },
  );
  business.payload = { ...next, ...markers };
  await auditEmployment(
    tx,
    ctx,
    'employment.transfer.rescheduled',
    'employment-business',
    business.id,
    { effectiveDate: previous.effectiveDate },
    // versionNo：业务内单调序号（F-140 约束 1），排序与计划日只读版本，不读本事件的时间戳。
    { originalEffectiveDate: previous.effectiveDate, effectiveDate: today, versionNo: next.versionNo },
  );
  if (record) await repositionEffectiveRecord(tx, ctx, business, record);
}

/** F-140 §3.4：同一业务重定位；调动顺延与人工离职更正共用时间轴内核。 */
export async function repositionEffectiveRecord(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  record: EmploymentRecord,
  beforeInsert?: () => Promise<void>,
) {
  const [point] = rowsOf<{ startDate: string; sortOrder: number }>(
    await tx.execute(sql`
      SELECT start_date::text AS "startDate",sort_order AS "sortOrder" FROM employment_timeline
      WHERE tenant_id=${ctx.tenantId} AND record_id=${business.id}::uuid`),
  );
  const [before] = rowsOf<{ id: string }>(
    await tx.execute(sql`
      SELECT record_id AS id FROM employment_timeline WHERE tenant_id=${ctx.tenantId}
        AND employee_id=${business.employeeId}::uuid
        AND (start_date,sort_order)<(${point!.startDate}::date,${point!.sortOrder})
      ORDER BY start_date DESC,sort_order DESC LIMIT 1`),
  );
  const [after] = rowsOf<{ date: string }>(
    await tx.execute(sql`
      SELECT start_date::text AS date FROM employment_timeline WHERE tenant_id=${ctx.tenantId}
        AND employee_id=${business.employeeId}::uuid
        AND (start_date,sort_order)>(${point!.startDate}::date,${point!.sortOrder})
      ORDER BY start_date,sort_order LIMIT 1`),
  );
  await tx.execute(
    sql`DELETE FROM employment_timeline WHERE tenant_id=${ctx.tenantId} AND record_id=${business.id}::uuid`,
  );
  if (before)
    await tx.execute(sql`UPDATE employment_timeline
      SET valid_during=daterange(start_date,${after?.date ?? null}::date,'[)')
      WHERE tenant_id=${ctx.tenantId} AND record_id=${before.id}::uuid`);
  await beforeInsert?.();
  await validateTransferReposition(tx, ctx, business, record);
  await insertEmploymentTimeline(
    tx,
    ctx,
    business.employeeId,
    business.id,
    record.staffId,
    business.payload.effectiveDate,
  );
  // F-022：移到当天后按新位置的前一条重新确定人员状态（跨过转正时取正式，不沿用原日期下的试用）
  await rederiveRepositionedStatus(tx, ctx, business);
  await personnelHooks.sync(
    tx,
    ctx,
    business.employeeId,
    business.id,
    business.payload.kind,
    business.payload.effectiveDate,
  );
}
