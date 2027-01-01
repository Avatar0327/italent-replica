/**
 * 撤销离职的下游数据清单与探针端口（R2-T03 设计 §7.4，DEC-275①，DM-R5 / 原站 W-517）。
 * 清单固定四类，顺序固定：合同、职责转交、离职交接、薪资档案；合同与职责转交按 exit_effects 真实历史填充，离职交接按关联交接单
 * 填充（F-302），薪资档案（复刻中尚无薪资模块）默认 not_connected 占位。其他台账效果（被作废的在途任职申请、被撤回的合同申请、
 * 挂回的未来调动、编制预减收回）作为 additional 附加项列在四类之后。探针按 kind 登记，后续模块（兼职 PT6b、F-140 改期）用
 * registerDownstreamProbe 接入或替换，不改本文件；入口签名 probeDownstream 保持稳定。
 * 目标按查看人裁剪（trimDownstream）：合同按合同对象查看权，任职业务 / 职责转交下属按 DEC-177 可见范围，不可见的只计 hiddenCount。
 */
import { sql, type Tx } from '@italent/db';
import { CONTRACT_FIELDS, CONTRACT_OBJECT, MODULE_OBJECTS, tenantLocalDate } from '@italent/domain';
import { getModuleViewableFieldsInTransaction, resolveModuleScopeInTransaction } from '../permission/module-access.js';
import { EMPLOYMENT_OBJECT } from './context.js';
import { downstreamVisibilityOf } from './exit-downstream-visibility.js';
import { exitListOrder } from './exit-list-order.js';
import { batchDisclose } from './exit-gate.js';
import { loadEmploymentBusiness } from './read-model.js';
import { rowsOf } from './record-store.js';
import type { EmploymentContext } from './types.js';
import { visibleEmploymentRecords } from './visibility.js';

export type DownstreamStatus = 'found' | 'none' | 'not_connected';

export interface DownstreamTarget {
  readonly type: string;
  readonly id: string;
  /** 目标所属员工（职责转交为下属）；可见性判定用，不一定回传。 */
  readonly employeeId?: string;
  readonly departmentId?: string | null;
  readonly detail?: Readonly<Record<string, unknown>>;
}

export interface DownstreamItem {
  readonly kind: string;
  readonly status: DownstreamStatus;
  readonly targets: readonly DownstreamTarget[];
  readonly hiddenCount: number;
}

export interface DownstreamInput {
  readonly employeeId: string;
  /** 被检查离职的最后工作日（最终值）；未生效的离职为计划值。 */
  readonly lastWorkDate: string | null;
  /** 被检查的离职业务（台账按它查）。 */
  readonly businessId: string;
}

/** 探针：返回该类目的状态与（未按查看人裁剪的）目标。 */
export interface DownstreamProbe {
  readonly kind: string;
  probe(
    tx: Tx,
    ctx: EmploymentContext,
    input: DownstreamInput,
  ): Promise<{ readonly status: DownstreamStatus; readonly targets: readonly DownstreamTarget[] }>;
}

/** 固定四类的顺序（DM-R5）。 */
export const FIXED_DOWNSTREAM_KINDS = ['contract', 'duty_transfer', 'handover', 'payroll'] as const;

interface EffectRow {
  readonly kind: string;
  readonly phase: string;
  readonly targetType: string;
  readonly targetId: string | null;
  readonly detail: Record<string, unknown>;
  readonly departmentId: string | null;
  /** 目标记录当前是否在时间轴上（被摘下的调动撤销后挂回才在；已删除的不在）。 */
  readonly onTimeline: boolean;
}

/** 离职台账（只追加）的全部行，附目标业务最新载荷的部门（可见性判定用）。 */
async function effectsOf(tx: Tx, ctx: EmploymentContext, businessId: string): Promise<EffectRow[]> {
  return rowsOf<EffectRow>(
    await tx.execute(sql`
    WITH RECURSIVE chain AS (
      SELECT business_id,supersedes_business_id FROM exit_requests
      WHERE tenant_id=${ctx.tenantId} AND business_id=${businessId}::uuid
      UNION ALL SELECT r.business_id,r.supersedes_business_id FROM exit_requests r JOIN chain c
        ON r.business_id=c.supersedes_business_id WHERE r.tenant_id=${ctx.tenantId}
    )
    SELECT x.kind, x.phase, x.target_type AS "targetType", x.target_id::text AS "targetId", x.detail,
      (SELECT p.department_id::text FROM employment_payload_versions p
        WHERE p.tenant_id=x.tenant_id AND p.business_id=x.target_id
        ORDER BY p.version_no DESC LIMIT 1) AS "departmentId",
      EXISTS (SELECT 1 FROM employment_timeline tl
        WHERE tl.tenant_id=x.tenant_id AND tl.record_id=x.target_id) AS "onTimeline"
    FROM exit_effects x WHERE x.tenant_id=${ctx.tenantId} AND x.business_id IN (SELECT business_id FROM chain)
    ORDER BY ${exitListOrder('effectTargets').order}`),
  );
}

const ledgerTargets = (rows: readonly EffectRow[], kinds: readonly string[]): DownstreamTarget[] =>
  rows
    .filter((row) => kinds.includes(row.kind) && row.targetId)
    .map((row) => ({
      type: row.targetType,
      id: row.targetId!,
      ...(row.targetType === 'transfer-linkage-item' && typeof row.detail.subordinateId === 'string'
        ? { employeeId: row.detail.subordinateId }
        : {}),
      ...(row.departmentId ? { departmentId: row.departmentId } : {}),
      detail: { effect: row.kind, ...row.detail },
    }));

const ledgerProbe = (kind: string, effects: readonly string[]): DownstreamProbe => ({
  kind,
  probe: async (tx, ctx, input) => {
    const targets = ledgerTargets(await effectsOf(tx, ctx, input.businessId), effects);
    return { status: targets.length ? 'found' : 'none', targets };
  },
});

const notConnected = (kind: string): DownstreamProbe => ({
  kind,
  probe: async () => ({ status: 'not_connected', targets: [] }),
});

const HANDOVER_TARGET = 'exit-handover-request';

/** F-302 / DM-R5：保存撤销前的交接快照；终止仍由同事务内的 onCancelled 钩子完成，已完成记录保留。 */
const handoverProbe: DownstreamProbe = {
  kind: 'handover',
  async probe(tx, ctx, input) {
    const requests = rowsOf<{ id: string; state: string }>(
      await tx.execute(sql`SELECT x.id, x.state FROM exit_handover_requests x
        WHERE x.tenant_id=${ctx.tenantId} AND x.exit_request_id=${input.businessId}::uuid
          AND x.employee_id=${input.employeeId}::uuid ORDER BY ${exitListOrder('effectTargets').order}`),
    );
    const targets = requests.map((row) => ({
      type: HANDOVER_TARGET,
      id: row.id,
      detail: { stateBefore: row.state },
    }));
    return { status: targets.length ? 'found' : 'none', targets };
  },
};

const probes = new Map<string, DownstreamProbe>([
  ['contract', ledgerProbe('contract', ['contract_terminated', 'contract_deleted'])],
  ['duty_transfer', ledgerProbe('duty_transfer', ['duty_transferred', 'duty_failed'])],
  ['handover', handoverProbe],
  ['payroll', notConnected('payroll')],
]);

/** 登记 / 替换某一类目的探针；固定四类保持原位，新类目追加在其后。 */
export function registerDownstreamProbe(probe: DownstreamProbe): void {
  probes.set(probe.kind, probe);
}

/** 附加项：台账里其他效果，按“撤销后对 HR 意味着什么”分三种动作。 */
const ADDITIONAL = [
  { effect: 'application_voided', action: 'reinitiate' },
  { effect: 'contract_request_withdrawn', action: 'reinitiate' },
  { effect: 'future_transfer_detached', action: 'reattached' },
  { effect: 'establishment_pre_released', action: 'restored' },
] as const;

export interface DownstreamAdditional extends Omit<DownstreamItem, 'status'> {
  /** reinitiate：保持作废 / 撤回，需重新发起；reattached：已按原窗口挂回；restored：占用已收回。 */
  readonly action: (typeof ADDITIONAL)[number]['action'];
}

export interface Downstream {
  readonly items: DownstreamItem[];
  readonly additional: DownstreamAdditional[];
}

/** 撤销清单（未按查看人裁剪）：四类固定 + 已登记的其他探针 + 附加项。 */
export async function probeDownstream(tx: Tx, ctx: EmploymentContext, input: DownstreamInput): Promise<Downstream> {
  const order = [
    ...FIXED_DOWNSTREAM_KINDS,
    ...[...probes.keys()].filter((kind) => !FIXED_DOWNSTREAM_KINDS.includes(kind as never)),
  ];
  const items: DownstreamItem[] = [];
  for (const kind of order) {
    const result = await probes.get(kind)!.probe(tx, ctx, input);
    items.push({ kind, status: result.status, targets: result.targets, hiddenCount: 0 });
  }
  const effects = await effectsOf(tx, ctx, input.businessId);
  const additional: DownstreamAdditional[] = [];
  for (const { effect, action } of ADDITIONAL) {
    // “已挂回”只报实际回到时间轴的调动；撤销前已被 HR 删除的不报（P2-1）
    const rows = effects.filter(
      (row) => row.kind === effect && (effect !== 'future_transfer_detached' || row.onTimeline),
    );
    if (!rows.length) continue;
    additional.push({ kind: effect, action, targets: ledgerTargets(rows, [effect]), hiddenCount: 0 });
  }
  return { items, additional };
}

// ---- 按查看人裁剪 ----------------------------------------------------------------------------------------------

export async function allowed(ctx: EmploymentContext, resource: string) {
  return ctx.authorize ? Boolean(await ctx.authorize({ ...ctx, action: 'object.view', resource })) : true;
}

export { registerDownstreamVisibility } from './exit-downstream-visibility.js';

const DEPARTMENT_SCOPED_TYPES = ['employment-business', 'employment-record', 'part-time-request'];

/**
 * 与 GET exits/:id/handover 同按父离职单的当前读权和 DEC-177 范围披露；使用用户维度取离职创建者，不能拿交接发起员工代替。
 * 从当前租户记录解析父单，不信任台账内的权限坐标；只投影交接 ID 与可见的状态快照，不输出员工、部门或审批参与人。
 */
async function discloseHandovers(
  tx: Tx,
  ctx: EmploymentContext,
  targets: readonly DownstreamTarget[],
  employeeId: string,
): Promise<Map<string, DownstreamTarget>> {
  const handovers = targets.filter((target) => target.type === HANDOVER_TARGET);
  const result = new Map<string, DownstreamTarget>();
  const objectCode = MODULE_OBJECTS.employmentRecord.code;
  if (!handovers.length || !(await allowed(ctx, objectCode))) return result;
  if (ctx.authorize && !(await ctx.authorize({ ...ctx, action: 'tenant.employment.read', resource: employeeId })))
    return result;
  const fields = ctx.authorize
    ? await getModuleViewableFieldsInTransaction(
        { authorize: ctx.authorize, clock: () => ctx.now },
        ctx,
        objectCode,
        tx,
      )
    : undefined;
  if (fields && !fields.has('id')) return result;
  const ids = `{${handovers.map((target) => target.id).join(',')}}`;
  const requests = rowsOf<{ id: string; exitId: string }>(
    await tx.execute(sql`SELECT id, exit_request_id AS "exitId" FROM exit_handover_requests
      WHERE tenant_id=${ctx.tenantId} AND employee_id=${employeeId}::uuid AND id=ANY(${ids}::uuid[])`),
  );
  const visibleExits = new Set<string>();
  const today = tenantLocalDate(ctx.now, ctx.timezone);
  for (const exitId of new Set(requests.map((row) => row.exitId))) {
    const business = await loadEmploymentBusiness(tx, ctx.tenantId, exitId, today, ctx.scope);
    if (business?.kind === 'leave') visibleExits.add(exitId);
  }
  const visibleIds = new Set(requests.filter((row) => visibleExits.has(row.exitId)).map((row) => row.id));
  for (const target of handovers) {
    if (!visibleIds.has(target.id)) continue;
    const detail = !fields || fields.has('status') ? target.detail : undefined;
    result.set(target.id, {
      type: HANDOVER_TARGET,
      id: target.id,
      ...(detail ? { detail: { stateBefore: detail.stateBefore } } : {}),
    });
  }
  return result;
}

const CONTRACT_TARGETS = ['contract', 'contract-request'];
const DUTY_TARGET = 'transfer-linkage-item';

/**
 * 合同类目标在合同对象查看权之外还要过合同的数据范围（F-246）：合同对象自己的范围（不是任职范围），
 * 按所属员工与合同 / 申请的真实创建人判定，同合同模块的 checkScope 用同一个判定函数。无授权器的内部调用不裁剪。
 */
async function contractsInScope(
  tx: Tx,
  ctx: EmploymentContext,
  targets: readonly DownstreamTarget[],
  employeeId: string,
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>();
  if (!targets.length) return result;
  if (!ctx.authorize) return new Map(targets.map((target) => [target.id, true]));
  const scope = await resolveModuleScopeInTransaction(
    { authorize: ctx.authorize, clock: () => ctx.now },
    ctx,
    tx,
    CONTRACT_OBJECT,
    `${CONTRACT_OBJECT}.list`,
  );
  const ids = `{${targets.map((target) => target.id).join(',')}}`;
  const creators = new Map(
    rowsOf<{ id: string; createdBy: string }>(
      await tx.execute(sql`SELECT id::text AS id, created_by::text AS "createdBy" FROM contract_records
        WHERE tenant_id=${ctx.tenantId} AND id=ANY(${ids}::uuid[])
        UNION ALL SELECT id::text, created_by::text FROM contract_requests
        WHERE tenant_id=${ctx.tenantId} AND id=ANY(${ids}::uuid[])`),
    ).map((row) => [row.id, row.createdBy]),
  );
  const shown = await visibleEmploymentRecords(
    tx,
    ctx.tenantId,
    scope,
    targets.map((target) => ({ employeeId, departmentId: null, creatorId: creators.get(target.id) ?? null })),
  );
  targets.forEach((target, index) => result.set(target.id, shown[index] === true));
  return result;
}

/** 每个目标是否对查看人可见：合同类按合同对象查看权 + 合同数据范围，任职业务按 DEC-177，职责转交按下属可见，编制按编制对象查看权。 */
async function visibleMap(tx: Tx, ctx: EmploymentContext, targets: readonly DownstreamTarget[], employeeId: string) {
  const visible = new Map<string, boolean>();
  const key = (target: DownstreamTarget) => `${target.type}:${target.id}`;
  const contract = await allowed(ctx, CONTRACT_OBJECT);
  const capacity = await allowed(ctx, MODULE_OBJECTS.establishment.code);
  const contractScope = contract
    ? await contractsInScope(
        tx,
        ctx,
        targets.filter((target) => CONTRACT_TARGETS.includes(target.type)),
        employeeId,
      )
    : new Map<string, boolean>();
  const handovers = await discloseHandovers(tx, ctx, targets, employeeId);
  // 兼职申请（PT-6b，kind = 'part-time'）与任职业务同按 DEC-177 以所属部门判定；其余未知类型仍走失败即关
  const businesses = targets.filter((target) => DEPARTMENT_SCOPED_TYPES.includes(target.type));
  const shown = businesses.length
    ? await batchDisclose(
        tx,
        ctx,
        employeeId,
        businesses.map((target) => ({ id: target.id, effectiveDate: '', departmentId: target.departmentId ?? null })),
      )
    : { items: [] };
  const shownBusiness = new Set(shown.items.map((item) => item.businessId));
  const linked = targets.filter((target) => target.type === 'transfer-linkage-item');
  const linkedVisible = linked.length
    ? await visibleEmploymentRecords(
        tx,
        ctx.tenantId,
        ctx.scope,
        linked.map((target) => ({ employeeId: target.employeeId ?? employeeId, departmentId: null, creatorId: null })),
      )
    : [];
  for (const target of targets) {
    const subscriber = downstreamVisibilityOf(target.type);
    if (subscriber) visible.set(key(target), await subscriber(tx, ctx, target));
    else if (CONTRACT_TARGETS.includes(target.type)) visible.set(key(target), contractScope.get(target.id) === true);
    else if (target.type === 'establishment-capacity') visible.set(key(target), capacity);
    else if (target.type === 'transfer-linkage-item')
      visible.set(key(target), linkedVisible[linked.indexOf(target)] ?? false);
    else if (target.type === HANDOVER_TARGET) visible.set(key(target), handovers.has(target.id));
    else visible.set(key(target), shownBusiness.has(target.id));
  }
  return { visible, key, handovers };
}

/** 对象的可见字段；undefined = 无字段限制（含无授权器的内部调用）。 */
async function viewableFields(tx: Tx, ctx: EmploymentContext, objectCode: string) {
  if (!ctx.authorize) return undefined;
  return getModuleViewableFieldsInTransaction({ authorize: ctx.authorize, clock: () => ctx.now }, ctx, objectCode, tx);
}

/** detail 里属于合同字段的键（类型、生效日、终止日等）按合同字段查看权裁剪，无权缺席；离职侧的键（effect 等）照常（F-246）。 */
function trimContractDetail(
  detail: Readonly<Record<string, unknown>>,
  fields: ReadonlySet<string> | undefined,
): Readonly<Record<string, unknown>> {
  if (!fields) return detail;
  const contractKeys = new Set<string>(CONTRACT_FIELDS);
  return Object.fromEntries(Object.entries(detail).filter(([name]) => !contractKeys.has(name) || fields.has(name)));
}

/**
 * 职责转交目标（F-807，DEC-1642②④）：失败原因对谁都不给，只留结果标记 `effect`；看不到任职对象 `dutyTransfer` 字段的人
 * （与退休单据读取转交安排同一字段）连转交内容也不给。台账里照存。
 */
function trimDutyDetail(
  { failureCode: _code, failureRule: _rule, ...detail }: Readonly<Record<string, unknown>>,
  fields: ReadonlySet<string> | undefined,
): Readonly<Record<string, unknown>> {
  return !fields || fields.has('dutyTransfer') ? detail : { effect: detail.effect };
}

/** 响应前按查看人裁剪：不可见的目标移除并计入 hiddenCount；可见目标不回传 employeeId / departmentId 等判定用字段。 */
export async function trimDownstream(
  tx: Tx,
  ctx: EmploymentContext,
  downstream: Downstream,
  employeeId: string,
): Promise<Downstream> {
  const all = [...downstream.items, ...downstream.additional].flatMap((entry) => entry.targets);
  const { visible, key, handovers } = await visibleMap(tx, ctx, all, employeeId);
  const contractFields = all.some((target) => CONTRACT_TARGETS.includes(target.type))
    ? await viewableFields(tx, ctx, CONTRACT_OBJECT)
    : undefined;
  const dutyFields = all.some((target) => target.type === DUTY_TARGET)
    ? await viewableFields(tx, ctx, EMPLOYMENT_OBJECT)
    : undefined;
  const trimDetail = (type: string, detail: Readonly<Record<string, unknown>>) => {
    if (CONTRACT_TARGETS.includes(type)) return trimContractDetail(detail, contractFields);
    return type === DUTY_TARGET ? trimDutyDetail(detail, dutyFields) : detail;
  };
  const trim = <T extends { targets: readonly DownstreamTarget[] }>(entry: T) => {
    const shown = entry.targets.filter((target) => visible.get(key(target)));
    return {
      ...entry,
      targets: shown.map(({ type, id, detail }) =>
        type === HANDOVER_TARGET
          ? handovers.get(id)!
          : { type, id, ...(detail ? { detail: trimDetail(type, detail) } : {}) },
      ),
      hiddenCount: entry.targets.length - shown.length,
    };
  };
  return { items: downstream.items.map(trim) as DownstreamItem[], additional: downstream.additional.map(trim) };
}

/** 改期按方向检查旧最后工作日上的数据，未连接探针保留状态，不伪造命中（DM-R7）。 */
export async function probeRescheduleDownstream(
  tx: Tx,
  ctx: EmploymentContext,
  employeeId: string,
  businessId: string,
  before: string,
  after: string,
): Promise<Downstream> {
  const kinds = ['payroll', 'social_insurance'];
  if (after > before) kinds.push('leave_balance', 'compensatory_leave', 'parental_leave');
  if (after > before && after > tenantLocalDate(ctx.now, ctx.timezone)) kinds.push('duty_transfer');
  const items: DownstreamItem[] = [];
  for (const kind of kinds) {
    const result = await (probes.get(kind) ?? notConnected(kind)).probe(tx, ctx, {
      employeeId,
      businessId,
      lastWorkDate: before,
    });
    items.push({ kind, ...result, hiddenCount: 0 });
  }
  return { items, additional: [] };
}

/** 已生效改期的历史副作用仅提示，不反向改合同或复活已作废申请。 */
export async function effectiveRescheduleHints(tx: Tx, ctx: EmploymentContext, employeeId: string, businessId: string) {
  const downstream = await probeDownstream(tx, ctx, { employeeId, businessId, lastWorkDate: null });
  return [
    ...downstream.items
      .filter((item) => item.kind === 'contract' && item.status === 'found')
      .map((item) => ({
        ...item,
        targets: item.targets.map((target) => ({
          ...target,
          detail: { ...target.detail, message: '合同实际终止日需手工更正' },
        })),
      })),
    ...downstream.additional
      .filter((item) => item.action === 'reinitiate')
      .map((item) => ({
        ...item,
        status: 'found' as const,
        targets: item.targets.map((target) => ({ ...target, detail: { ...target.detail, message: '需重新发起' } })),
      })),
  ];
}
