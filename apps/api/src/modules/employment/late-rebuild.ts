import { randomUUID } from 'node:crypto';
import type { SQL } from 'drizzle-orm';
import { sql, type Tx } from '@italent/db';
import { addDays, resolveLateExecution, resolveLateLeave, tenantLocalDate } from '@italent/domain';
import { defaultAuthorizer, type Authorizer } from '../../authorization.js';
import { AppError } from '../../errors.js';
import { SYSTEM_USER_ID } from '../../system-actor.js';
import { lockEstablishment } from '../establishment/store.js';
import { EMPTY_SCOPE, type ModuleScope } from '../permission/scope-types.js';
import { ruleRejection } from './activation-checks.js';
import { REBUILD_REQUIRED, type ActivationTrigger } from './activation-store.js';
import { auditEmployment } from './context.js';
import {
  LATE_WINDOW_LIMIT,
  lateWindowBlockers,
  lateWindowRows,
  postponeLateTransfer,
  type LateWindow,
} from './late-transfer.js';
import { applyRebuildPlan, readRebuildInput, type RebuildInput } from './late-rebuild-input.js';
import { loadEmploymentRecord } from './read-model.js';
import { insertEmploymentRow, type LockedEmploymentBusiness } from './record-store.js';
import { loadPlannedEffectiveDate } from './timeline.js';
import type { EmploymentContext, EmploymentRecord } from './types.js';
import { materializeEmploymentRecord } from './write-service.js';

/**
 * §6.4：只有调度队列构造系统身份，操作人缺少注入时按空范围。injected = 范围是调用方真实解析出来的（哪怕解析结果为空）；
 * 未注入的（EMPTY_ACTOR、没有范围的内部入口）是内部全量窗口，不能与“真实审批人范围为空”混为一谈（DEC-1147）。
 */
export type RebuildActor =
  | { readonly kind: 'system' }
  | {
      readonly kind: 'operator';
      readonly scope: ModuleScope;
      readonly authorize: Authorizer;
      readonly injected?: boolean;
    };

export function operatorRebuildActor({
  scope,
  authorize = defaultAuthorizer,
}: Pick<EmploymentContext, 'scope' | 'authorize'> = {}): RebuildActor {
  return { kind: 'operator', scope: scope ?? EMPTY_SCOPE, authorize, injected: scope !== undefined };
}

export const EMPTY_ACTOR = operatorRebuildActor();

export interface LandingOptions {
  readonly trigger: ActivationTrigger;
  readonly actor: RebuildActor;
}

type ExitDates = { postponed: boolean; effectiveDate: string; lastWorkDate: string };
interface Landing {
  readonly business: LockedEmploymentBusiness;
  readonly record: EmploymentRecord | null;
  readonly exit?: ExitDates;
  readonly late: false | LateLanding;
}

interface LateLanding {
  readonly p: string;
  readonly a: string;
  readonly baselineWindow: LateWindow;
  readonly actor: RebuildActor;
  readonly input?: RebuildInput;
  readonly prechecked?: boolean;
  readonly repositionFailure?: unknown;
}

const landingTransactions = new WeakMap<Landing, Tx>();

function bindLanding<T extends Landing>(tx: Tx, landing: T): T {
  landingTransactions.set(landing, tx);
  return landing;
}

function assertNoRebuildRequired({ p, a, baselineWindow }: LateLanding) {
  const { blockers, truncated } = baselineWindow;
  if (!blockers.length && !truncated) return;
  throw new AppError('CONFLICT', '迟到执行需重建，待 HR 处理', {
    reason: REBUILD_REQUIRED,
    activationFailure: {
      reason: REBUILD_REQUIRED,
      detail: { plannedEffectiveDate: p, executionDate: a, blockers, truncated },
    },
  });
}

function landingActor(ctx: EmploymentContext, options: LandingOptions): RebuildActor {
  const scheduler = options.trigger === 'scheduler' && options.actor.kind === 'system' && ctx.userId === SYSTEM_USER_ID;
  return scheduler || options.actor.kind === 'operator' ? options.actor : EMPTY_ACTOR;
}

/**
 * 条件 h（离职 / 退休）的窗口可见过滤（DEC-1147）：真实注入的受限操作人在 SQL 里先按可见性过滤、再截断；
 * 系统、未注入身份、看全部的操作人用全量窗口（重建 g 不经这里）。
 */
function exitWindowScope(actor: RebuildActor) {
  return actor.kind === 'operator' && actor.injected && !actor.scope.all ? actor.scope : undefined;
}

/**
 * 离职 / 退休条件 h 失败时这次尝试实际纳入的完整拦路成员（F-036 §6.4，DEC-1147）：与门禁同一窗口、同一操作人可见过滤，
 * 不截断，只在 SQL 里聚合，随失败尝试一起写入 detail.members。门禁在保存点内任何写入之前抛出，保存点回滚后本事务看到的
 * 窗口与门禁读取时相同；读侧只按读者当前范围投影这份集合，失败之后窗口里新增、改期的申请都不改变历史原因。
 */
export async function exitRebuildMembers(
  tx: Tx,
  ctx: EmploymentContext,
  business: Pick<LockedEmploymentBusiness, 'id' | 'employeeId'>,
  options: LandingOptions,
  failure: { readonly reason: string; readonly detail?: Record<string, unknown> },
): Promise<SQL | undefined> {
  const { plannedEffectiveDate: p, executionDate: a } = failure.detail ?? {};
  if (failure.reason !== REBUILD_REQUIRED || typeof p !== 'string' || typeof a !== 'string') return undefined;
  const window = await lateWindowRows(tx, ctx, business, p, a, exitWindowScope(landingActor(ctx, options)));
  return sql`(SELECT COALESCE(jsonb_agg(w.id ORDER BY w."effectiveDate", w.id), '[]'::jsonb) FROM (${window}) w)`;
}

/** F-036 §10.2：条件 h 决定是否读取重建候选，其余条件由同事务的周期、时间轴和台账快照决定。 */
const canRebuild = (landing: LateLanding) => landing.input !== undefined;

export async function beginLanding(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  options: LandingOptions,
  exitPlan: string,
): Promise<Landing & { readonly exit: ExitDates }>;
export async function beginLanding(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  options: LandingOptions,
): Promise<Landing>;
export async function beginLanding(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  options: LandingOptions,
  exitPlan?: string,
): Promise<Landing> {
  const a = tenantLocalDate(ctx.now, ctx.timezone);
  const { kind, effectiveDate } = business.payload;
  const base = { business, record: null };
  if (kind !== 'transfer' && exitPlan === undefined) return bindLanding(tx, { ...base, late: false });
  const record = kind === 'transfer' ? await loadEmploymentRecord(tx, ctx.tenantId, business.id, a) : null;
  const p =
    exitPlan ?? record?.effectiveDate ?? (await loadPlannedEffectiveDate(tx, ctx.tenantId, business.id, effectiveDate));
  const resolved =
    exitPlan === undefined ? undefined : resolveLateLeave({ lastWorkDate: addDays(p, -1), executionDate: a });
  const exit = resolved && { ...resolved, postponed: resolved.late };
  if (!(resolved?.late ?? resolveLateExecution({ plannedEffectiveDate: p, executionDate: a }).late))
    return bindLanding(tx, { ...base, record, exit, late: false });

  const actor = landingActor(ctx, options);
  const rebuild = kind === 'transfer';
  // 员工闭包和业务头由各入口先取齐，重建规划只取组织、编制锁。
  if (rebuild) await lockEstablishment(tx, { ...ctx, userId: null }, { initializeDefault: false });
  // 段 ①：保留 L 改期之前的窗口和候选。C/C′ 的 L 重定位后，旧区间无法再从它的时间轴位置还原。
  const visibleTo = rebuild ? undefined : exitWindowScope(actor);
  const baselineWindow = await lateWindowBlockers(tx, ctx, business, p, a, LATE_WINDOW_LIMIT, visibleTo);
  const input = rebuild ? await readRebuildInput(tx, ctx, business, record, p, a, baselineWindow, actor) : undefined;
  const late = { p, a, baselineWindow, input, actor };
  const precheck = options.trigger === 'approval' || !!exit;
  const prechecked = precheck ? canRebuild(late) : undefined;
  if (prechecked === false) assertNoRebuildRequired(late);

  let repositionFailure: unknown;
  try {
    if (resolved) await postponeLateExit(tx, ctx, business, resolved);
    else await postponeLateTransfer(tx, ctx, business, a, record);
  } catch (error) {
    if (!record || !ruleRejection(error)) throw error;
    // 重定位自身的规则失败留到段 ④。未接管时原区间门禁优先，包括区间内已有离职的情形。
    repositionFailure = error;
  }
  return bindLanding(tx, { ...base, record, exit, late: { ...late, prechecked, repositionFailure } });
}

export async function finishLanding(tx: Tx, ctx: EmploymentContext, landing: Landing): Promise<void> {
  if (tx !== landingTransactions.get(landing)) throw new TypeError('迟到落地必须使用准备时的事务与未消费凭据');
  landingTransactions.delete(landing);
  const { business, record, exit, late } = landing;
  if (late) {
    const enabled = late.prechecked ?? canRebuild(late);
    if (!enabled) assertNoRebuildRequired(late);
    if (late.repositionFailure) throw late.repositionFailure;
    if (enabled && late.input) {
      await applyRebuildPlan(tx, ctx, business, record, late.input, late.a, late.actor);
      return;
    }
  }
  if (!record)
    await materializeEmploymentRecord(tx, ctx, business, exit && { forwardUpdate: false, skipStatusPropagation: true });
}

async function postponeLateExit(
  tx: Tx,
  ctx: EmploymentContext,
  business: LockedEmploymentBusiness,
  resolved: ReturnType<typeof resolveLateLeave>,
) {
  if (!resolved.late) return;
  const previous = business.payload;
  const next = {
    ...previous,
    id: randomUUID(),
    versionNo: previous.versionNo + 1,
    previousVersionId: previous.id,
    effectiveDate: resolved.effectiveDate,
    lastWorkDate: resolved.lastWorkDate,
    commandId: ctx.commandId,
    triggerBusinessId: business.id,
  };
  const { fields, ...metadata } = next;
  const markers = await insertEmploymentRow(
    tx,
    'employment_payload_versions',
    { ...metadata, ...fields, createdAt: ctx.now.toISOString() },
    {
      ctx,
      recordId: business.id,
      origins: [
        {
          fieldCode: 'preset:lastWorkDate',
          originKind: 'system-input',
          value: resolved.lastWorkDate,
          reason: 'late-execution',
        },
      ],
    },
  );
  business.payload = { ...next, ...markers };
  await auditEmployment(
    tx,
    ctx,
    business.payload.kind === 'retirement' ? 'employment.retirement.rescheduled' : 'employment.leave.rescheduled',
    'employment-business',
    business.id,
    { effectiveDate: previous.effectiveDate, lastWorkDate: previous.lastWorkDate },
    {
      reason: 'late-execution',
      originalLastWorkDate: previous.lastWorkDate,
      originalEffectiveDate: previous.effectiveDate,
      lastWorkDate: resolved.lastWorkDate,
      effectiveDate: resolved.effectiveDate,
      executedAt: ctx.now.toISOString(),
    },
  );
}
