/**
 * 调动明细增改删（R2-T08 §6.1 路由 16～18，BE-11c-b）。每次写：锁申请单 → revision → 申请人与状态（同改头）→
 * 500 条上限 → 同员工只一行 → 员工现行任职基线 → 授权与调动表单校验（gate，与人工调动同一条链）→
 * 调整范围 → 写行 → revision + 1 → 每行一条审计。
 * 基线（`base_record_id` + `base_employee_revision`）在建行时取生效日现行任职；“变更前”部门不单独建列（硬规则 3）。
 * 授权与表单校验由调用方注入（`TransferGate`）：服务本身不碰权限与请求上下文，首次与幂等重放用同一个 gate。
 */
import { randomUUID } from 'node:crypto';
import { sql, type Tx } from '@italent/db';
import { isInAdjustmentRange } from '@italent/domain';
import { z } from 'zod';
import { AppError } from '../../errors.js';
import { findCurrentRecord } from '../employment/read-model.js';
import { rowsOf } from '../employment/record-store.js';
import type { PresetFields } from '../employment/types.js';
import { invalid } from '../org/validation.js';
import type { TransferInput } from '../transfer/service.js';
import { TRANSFER_DEPARTMENT_FIELD, TRANSFER_POSITION_MISMATCH } from './envelope.js';
import { ROW_NOT_FOUND } from './hidden-rows.js';
import { bumpRevision } from './items-store.js';
import { itemRef, loadWorld, orgRef, OUT_OF_RANGE, rangeNodes, type ItemWorld } from './item-tree.js';
import type { CopyNeed } from './deactivation-transfer.js';
import { jobOrgsAt, positionMissing, type PositionChange } from './position-items.js';
import { editable, type AdjustmentView, type WriteContext } from './service.js';
import {
  auditTransfer,
  deleteTransfer,
  insertTransfer,
  nextTransferSeq,
  updateTransfer,
  type TransferItem,
} from './transfer-items-store.js';

export const TRANSFER_ITEM_LIMIT = 500;
/** 非空部门停用转移（§8.4，BE-11d2）生成调动行的原因。 */
export const DEACTIVATION_TRANSFER = 'deactivation_transfer';

const uuid = z.uuid().transform((value) => value.toLowerCase());
const reference = z.union([z.strictObject({ orgId: uuid }), z.strictObject({ itemId: uuid })]);
const content = {
  department: reference,
  positionId: uuid.nullable().optional(),
  positionItemId: uuid.nullable().optional(),
  postId: uuid.nullable().optional(),
  levelId: uuid.nullable().optional(),
  directManagerId: uuid.nullable().optional(),
  // 显式给 null 表示清空虚线经理；不给则继承调动表单（11c-a 交接记录 be11ca_dev_result_r1.md 的 dottedManagerSpecified）
  dottedManagerId: uuid.nullable().optional(),
  transferTypeCode: z.string().min(1).max(64),
  // 新增必须给表单 ID（第 2 轮 P2-3 保守口径：不按调动类型取默认表单）；PATCH 为 partial，可不给
  formId: z.string().min(1).max(128),
  reasonCode: z.string().min(1).max(64).nullable().optional(),
  withEstablishment: z.boolean().optional(),
  // 联动选项的结构与业务校验交 normalizeLinkage / normalizeTransferInput，这里只收对象
  linkage: z.record(z.string(), z.unknown()).nullable().optional(),
};
export const addTransferSchema = z.strictObject({ employeeId: uuid, ...content });
export const patchTransferSchema = z
  .strictObject(content)
  .partial()
  .refine((value) => Object.keys(value).length > 0, '至少修改一个字段');
export type AddTransferInput = z.infer<typeof addTransferSchema>;
export type TransferPatch = z.infer<typeof patchTransferSchema>;

/**
 * 授权与调动表单校验（路由层注入）：全部在命令事务内、锁住申请单之后判，新旧两侧都判（§6.3）。
 * `before` 为修改前的整行（新建为 null）；`save` 返回规范化后的调动输入。
 */
export interface TransferGate {
  save(
    tx: Tx,
    view: Pick<AdjustmentView, 'id' | 'approvalSubjectOrgId' | 'effectiveDate'>,
    employeeId: string,
    draft: TransferContent,
    before: TransferItem | null,
  ): Promise<TransferInput>;
  remove(
    tx: Tx,
    view: Pick<AdjustmentView, 'id' | 'approvalSubjectOrgId' | 'effectiveDate'>,
    row: TransferItem,
  ): Promise<void>;
  /**
   * 只判员工是否可达（范围外 404）：换负责人在判经理、上限、重复之前先对每名受影响员工过一遍（P2-02）。
   * 给了 `target` 时连同目标按调动同一套目标任职范围判（停用转移生成在查候选职位之前，P2-1）。
   */
  reach(
    tx: Tx,
    employeeId: string,
    target?: {
      readonly view: Pick<AdjustmentView, 'id' | 'approvalSubjectOrgId' | 'effectiveDate'>;
      draft: TransferContent;
    },
  ): Promise<void>;
  /** 分批改目标（§8.4）：先判范围与可达，再查目标部门的职位候选；范围外的部门不会因有无同名职位而回执不同（P2-1）。 */
  authorizeRetarget(
    tx: Tx,
    view: Pick<AdjustmentView, 'id' | 'approvalSubjectOrgId' | 'effectiveDate'>,
    row: TransferItem,
    draft: TransferContent,
  ): Promise<void>;
  /** 换负责人生成行用的 gate：复用发起它的组织行的按钮，不另判编辑明细按钮，其余授权链与手写行相同（P2-10）。 */
  generated(): TransferGate;
  /** 审批中新建生成行：先按原顺序判所有来源，再批量准备同一生效日的调动表单。 */
  headBatch?(
    tx: Tx,
    view: Pick<AdjustmentView, 'approvalSubjectOrgId' | 'effectiveDate'>,
    ids: readonly string[],
  ): Promise<{
    currentFields(employeeId: string): Promise<PresetFields | undefined>;
    save(employeeId: string, draft: TransferContent): Promise<TransferInput>;
  }>;
  /** 停用转移（§8.4）生成的职位停用行：写前按职位写权与范围判（与手写职位停用行同一条链），不另判按钮以外的东西。 */
  authorizePositions(tx: Tx, view: AdjustmentView, changes: readonly PositionChange[]): Promise<void>;
  /** 幂等重放（保存类）：结果行与（有则）变更前的行，按新旧两侧用当前权限再判，不重写。 */
  rejudge(
    tx: Tx,
    view: AdjustmentView,
    rows: readonly TransferItem[],
    previous?: readonly (TransferItem | null)[],
  ): Promise<void>;
  /** 幂等重放（删除类）：被删的行是旧值，按删除口径再判。 */
  rejudgeRemoved(tx: Tx, view: AdjustmentView, rows: readonly TransferItem[]): Promise<void>;
}

/** 同日快照与调动保存使用同一组输入字段；现有明细中仅虚线经理能区分未填与显式清空。 */
export function transferTargetFields(row: TransferContent): Partial<PresetFields> {
  const fields: Record<string, string | null> = {};
  for (const key of ['departmentId', 'positionId', 'postId', 'levelId', 'directManagerId'] as const) {
    if (row[key]) fields[key] = row[key];
  }
  if (row.dottedManagerSpecified) fields.dottedManagerId = row.dottedManagerId;
  return fields;
}

/** 行内容 → normalizeTransferInput 的原始入参（HR 入口、直接生效口径，与执行器同形）。 */
export function transferRaw(effectiveDate: string, row: TransferContent): Record<string, unknown> {
  const linkage = row.linkage;
  const trial = linkage?.onTrial;
  return {
    initiator: 'hr',
    transferTypeCode: row.transferTypeCode,
    ...(row.reasonCode ? { reasonCode: row.reasonCode } : {}),
    mode: 'direct',
    effectiveDate,
    formId: row.formId,
    fields: transferTargetFields(row),
    submit: false,
    withEstablishment: row.withEstablishment,
    ...(linkage
      ? {
          linkage: { ...linkage, ...(trial ? { onTrial: { ...trial, startDate: trial.startDate ?? undefined } } : {}) },
        }
      : {}),
  };
}

export type TransferContent = Pick<
  TransferItem,
  | 'departmentId'
  | 'departmentItemId'
  | 'positionId'
  | 'positionItemId'
  | 'postId'
  | 'levelId'
  | 'directManagerId'
  | 'dottedManagerId'
  | 'dottedManagerSpecified'
  | 'transferTypeCode'
  | 'formId'
  | 'reasonCode'
  | 'withEstablishment'
  | 'linkage'
>;

export interface TransferResult {
  readonly adjustmentId: string;
  readonly revision: number;
  readonly items: TransferItem[];
  /**
   * 内部列（响应前由 trimTransfers 剥掉）：与 items 同序的“变更前的行”（新建为 null），台账里随结果保存，
   * 同键重放按新旧两侧重判（第 3 轮 P2-1：清空合同联动这类只在旧侧才有的授权不能在重放时丢掉）。
   */
  readonly previous?: readonly (TransferItem | null)[];
  /** 内部列：本命令实际新增 / 删除的职位明细（分批改目标的复制行），重放按两侧复核当前授权（P2-12）。 */
  readonly positions?: readonly PositionChange[];
}

export interface TransferWrite {
  readonly status: 200 | 201;
  readonly result: TransferResult;
}

/**
 * 路由 16：新增一行；同单已有该员工、超过 500 条、目标 / 来源不在调整范围均拒绝。员工的范围与授权已在命令守卫里
 * 先判（路由 `check`），这里的上限 / 重复回执只按申请人可见的行（`hiddenTransfers` 为读接口看不到的调动行，P2-02）；
 * 调动分区整区不可见时为 null，413 只按实际总数拒绝、不回显行数（第 5 轮 P2-02）。
 */
export async function addTransferItem(
  tx: Tx,
  ctx: WriteContext,
  id: string,
  input: AddTransferInput,
  gate: TransferGate,
  hidden: ReadonlySet<string>,
  hiddenTransfers: ReadonlySet<string> | null,
): Promise<TransferWrite> {
  const view = await editable(tx, ctx, id);
  const world = await loadWorld(tx, ctx.tenantId, view);
  const shown = hiddenTransfers && world.transfers.filter((row) => !hiddenTransfers.has(row.id)).length + 1;
  assertTransferLimit(world.transfers.length + 1, shown ?? undefined);
  if (world.transfers.some((row) => row.employeeId === input.employeeId)) throw duplicate(input.employeeId);
  const draft = draftOf(EMPTY, input);
  assertOrgItemTarget(world, draft, hidden);
  const prepared = await gate.save(tx, view, input.employeeId, draft, null);
  const base = await captureBaseline(tx, ctx.tenantId, input.employeeId, view.effectiveDate);
  const seq = await nextTransferSeq(tx, ctx.tenantId, id);
  const row = newTransferRow(ctx, id, input.employeeId, draft, prepared, seq, base, null);
  assertTransferInRange(world, row, base.departmentId);
  await assertTransferPosition(tx, row, view.effectiveDate);
  await insertTransfer(tx, row);
  return { status: 201, result: await finish(tx, ctx, world, 'org-adjustment.transfer-item.create', [[null, row]]) };
}

/**
 * 500 条上限（§5.6）：`total` 为写入后的总数（含申请人看不到的行），只用来判；回执的 `count` 只给申请人可见的行数
 * （`shown`，含本次），不给则不回显。手写行与换负责人生成行共用；生成行的候选含范围外员工，不回显（P2-02）。
 */
export function assertTransferLimit(total: number, shown?: number) {
  if (total <= TRANSFER_ITEM_LIMIT) return;
  throw new AppError('PAYLOAD_TOO_LARGE', `调动明细最多 ${TRANSFER_ITEM_LIMIT} 条`, {
    reason: 'ORG_ADJUSTMENT_LIMIT_EXCEEDED',
    section: 'transfer',
    limit: TRANSFER_ITEM_LIMIT,
    ...(shown === undefined ? {} : { count: shown }),
  });
}

/** 新行：内容 + gate 规范化结果 + 基线；生成行（11c2）带来源组织行与原因，手写行传 null。 */
export function newTransferRow(
  ctx: WriteContext,
  adjustmentId: string,
  employeeId: string,
  draft: TransferContent,
  prepared: TransferInput,
  seq: number,
  base: { readonly recordId: string; readonly revision: number },
  generated: { readonly itemId: string; readonly reason: string } | null,
): TransferItem {
  return {
    ...draft,
    ...resolved(prepared),
    id: randomUUID(),
    tenantId: ctx.tenantId,
    adjustmentId,
    seq,
    employeeId,
    baseRecordId: base.recordId,
    baseEmployeeRevision: base.revision,
    generatedByItemId: generated?.itemId ?? null,
    generatedReason: generated?.reason ?? null,
    createdBusinessId: null,
    inPlaceBusinessId: null,
    linkageVersionId: null,
    execPhase: 0,
    executionResult: null,
    executionReason: null,
    executionMessage: null,
  };
}

/** 路由 17：改一行内容（员工与基线不变）。生成行（11c2）不能单独改。 */
export async function patchTransferItem(
  tx: Tx,
  ctx: WriteContext,
  id: string,
  itemId: string,
  patch: TransferPatch,
  gate: TransferGate,
  hidden: ReadonlySet<string>,
): Promise<TransferWrite> {
  const view = await editable(tx, ctx, id);
  const world = await loadWorld(tx, ctx.tenantId, view);
  const before = world.transfers.find((item) => item.id === itemId);
  if (!before) throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
  const { draft, copy } = await patchDraft(tx, view, before, patch, gate, world);
  assertOrgItemTarget(world, draft, hidden);
  // 目标部门没有同名职位时由系统落一条复制明细，调动行引用它（DEC-1082①）；它须先落库，保存校验才读得到
  const placed = copy ? await placeCopy(tx, ctx, world, gate, before, draft, copy) : null;
  const merged = placed ? { ...draft, positionItemId: placed.row.id, positionId: null } : draft;
  const prepared = await gate.save(tx, view, before.employeeId, merged, before);
  const after: TransferItem = { ...before, ...merged, ...resolved(prepared) };
  assertTransferInRange(world, after, world.transferSources.get(before.id) ?? null);
  await assertTransferPosition(tx, after, view.effectiveDate);
  await updateTransfer(tx, after);
  const positions = before.generatedByItemId ? await settle(tx, ctx, world, gate, after, placed?.change ?? null) : [];
  const result = await finish(tx, ctx, world, 'org-adjustment.transfer-item.update', [[before, after]]);
  return { status: 200, result: positions.length ? { ...result, positions } : result };
}

async function placeCopy(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  row: TransferItem,
  draft: TransferContent,
  copy: CopyNeed,
) {
  const { ensureCopyRow } = await import('./deactivation-transfer.js');
  return ensureCopyRow(tx, ctx, world, gate, row, draft, copy);
}

async function settle(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  gate: TransferGate,
  after: TransferItem,
  added: PositionChange | null,
) {
  const { settleCopies } = await import('./deactivation-transfer.js');
  return settleCopies(tx, ctx, world, gate, after, added);
}

/** 路由 18：删一行。被删的行随结果返回，供重放复核范围。 */
export async function deleteTransferItem(
  tx: Tx,
  ctx: WriteContext,
  id: string,
  itemId: string,
  gate: TransferGate,
): Promise<TransferWrite> {
  const view = await editable(tx, ctx, id);
  const world = await loadWorld(tx, ctx.tenantId, view);
  const before = ownRow(world, itemId);
  await gate.remove(tx, view, before);
  await deleteTransfer(tx, before);
  const result = await finish(tx, ctx, world, 'org-adjustment.transfer-item.delete', [[before, null]]);
  return { status: 200, result };
}

export const EMPTY: TransferContent = {
  departmentId: null,
  departmentItemId: null,
  positionId: null,
  positionItemId: null,
  postId: null,
  levelId: null,
  directManagerId: null,
  dottedManagerId: null,
  dottedManagerSpecified: false,
  transferTypeCode: '',
  formId: '',
  reasonCode: null,
  withEstablishment: false,
  linkage: null,
};

/** 请求里给了的键才覆盖（PATCH 没给的保持原值）；联动传入时先规范化再存。 */
function contentOf(input: Partial<AddTransferInput>): Partial<TransferContent> {
  const out: Partial<Record<keyof TransferContent, unknown>> = {};
  for (const key of ['positionId', 'postId', 'levelId', 'directManagerId', 'reasonCode', 'transferTypeCode'] as const) {
    if (input[key] !== undefined) out[key] = input[key];
  }
  if (input.formId !== undefined) out.formId = input.formId;
  if (input.withEstablishment !== undefined) out.withEstablishment = input.withEstablishment;
  if (input.dottedManagerId !== undefined) {
    out.dottedManagerId = input.dottedManagerId;
    out.dottedManagerSpecified = true;
  }
  if (input.linkage !== undefined) out.linkage = input.linkage;
  return out as Partial<TransferContent>;
}

/** gate 规范化后的值落库：表单 ID（缺省取类型默认表单）与联动选项以规范化结果为准。 */
export function resolved(input: TransferInput) {
  return { formId: input.employment.formId, linkage: input.linkage, reasonCode: input.reasonCode ?? null };
}

/** 请求内容叠到现有内容上（新增时现有内容为空）；路由守卫与写服务共用，两边算出同一份调动表单入参。 */
export function draftOf(base: TransferContent, input: Partial<AddTransferInput>): TransferContent {
  const department = input.department
    ? 'orgId' in input.department
      ? { departmentId: input.department.orgId, departmentItemId: null }
      : { departmentId: null, departmentItemId: input.department.itemId }
    : {};
  if (input.positionId && input.positionItemId) throw invalid('positionId', '只能选择一个职位');
  const position =
    input.positionItemId !== undefined || input.positionId !== undefined
      ? { positionItemId: input.positionItemId ?? null, positionId: input.positionId ?? null }
      : {};
  return { ...base, ...department, ...contentOf(input), ...position };
}

/** 目标引用本单新增组织行时：行须存在且是新增（隐藏行与不存在同一 404）。 */
export function assertOrgItemTarget(world: ItemWorld, draft: TransferContent, hidden: ReadonlySet<string>) {
  if (!draft.departmentItemId) return;
  const item = world.items.find((row) => row.id === draft.departmentItemId);
  if (!item || hidden.has(item.id)) throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
  if (item.adjustType !== 1) throw invalid('department', '调动目标只能引用本单新增的组织明细');
}

/** DEC-1575①：整单按生效日批取已有职位。新组织还没有正式 ID，不可能拥有已有职位。 */
export async function transferPositionIssues(
  tx: Tx,
  tenantId: string,
  date: string,
  rows: readonly TransferItem[],
  mode: 'save' | 'check',
) {
  const manual = rows.flatMap((row) =>
    !row.generatedByItemId && row.positionId ? [{ row, positionId: row.positionId }] : [],
  );
  if (!manual.length) return [];
  const ids = [...new Set(manual.map(({ positionId }) => positionId))];
  const positions = await jobOrgsAt(tx, tenantId, ids, date);
  return manual.flatMap(({ row, positionId }) => {
    const position = positions.get(positionId);
    // 写入陌生 ID 与引用陌生职位明细同形；整单检查须保留行问题，交给信封折叠和裁剪。
    if (!position && mode === 'save') throw positionMissing();
    if (row.departmentId && position?.orgId === row.departmentId) return [];
    return [{ section: 'transfer' as const, itemId: row.id, seq: row.seq, ...TRANSFER_POSITION_MISMATCH }];
  });
}

/** 只在首次保存或单行刷新、完成授权后调用。提交和审批编辑由整单检查列出问题行，重放不重判归属。 */
export async function assertTransferPosition(tx: Tx, row: TransferItem, date: string) {
  const [problem] = await transferPositionIssues(tx, row.tenantId, date, [row], 'save');
  if (problem) {
    const { reason, message, fields } = problem;
    throw new AppError('VALIDATION_FAILED', message, { reason, fields });
  }
}

const generatedError = () =>
  new AppError('CONFLICT', '系统生成的调动明细随来源行，不能单独修改或删除', {
    reason: 'ORG_ADJUSTMENT_ITEM_GENERATED',
  });

function ownRow(world: ItemWorld, itemId: string): TransferItem {
  const row = world.transfers.find((item) => item.id === itemId);
  if (!row) throw new AppError('NOT_FOUND', ROW_NOT_FOUND);
  if (row.generatedByItemId) throw generatedError();
  return row;
}

/** 分批改目标允许改的字段：目标部门、直线经理、虚线经理（DEC-1082②，可单改也可同改）。 */
const RETARGET_KEYS = new Set(['department', 'directManagerId', 'dottedManagerId']);

/** 批量转移开启时，停用转移生成行只允许分批改目标部门与上级（DEC-1082②）；其余生成行一律不能单独改。 */
export function retargetable(world: Pick<ItemWorld, 'items'>, row: TransferItem, patch: TransferPatch) {
  if (row.generatedReason !== DEACTIVATION_TRANSFER) return false;
  const source = world.items.find((item) => item.id === row.generatedByItemId);
  const keys = Object.keys(patch);
  return source?.batchTransfer === true && keys.length > 0 && keys.every((key) => RETARGET_KEYS.has(key));
}

/**
 * 改调动行的草稿：手写行直接叠加；停用转移生成行分批改目标时，职位引用只按他新部门重算（DEC-1082②），
 * 路由守卫与写服务共用，两边判同一份草稿。
 */
export async function patchDraft(
  tx: Tx,
  view: AdjustmentView,
  row: TransferItem,
  patch: TransferPatch,
  gate: TransferGate,
  world?: ItemWorld,
): Promise<{ draft: TransferContent; copy: CopyNeed | null }> {
  const draft = draftOf(row, patch);
  if (!row.generatedByItemId) return { draft, copy: null };
  const loaded = world ?? (await loadWorld(tx, row.tenantId, view));
  if (!retargetable(loaded, row, patch)) throw generatedError();
  // 先授权再查候选；部门引用实际变了才按新部门重算职位，原样带回部门的经理编辑保持职位引用（P2-1、P2-6）
  await gate.authorizeRetarget(tx, view, row, draft);
  const moved = draft.departmentId !== row.departmentId || draft.departmentItemId !== row.departmentItemId;
  if (!moved) return { draft, copy: null };
  const { retargetPosition } = await import('./deactivation-transfer.js');
  return retargetPosition(tx, loaded, row, draft);
}

export const duplicate = (employeeId: string) =>
  new AppError('CONFLICT', '本单已有该员工的调动明细', { reason: 'ORG_ADJUSTMENT_ITEM_DUPLICATE', employeeId });

/** 生效日现行任职 + 员工 revision；没有现行任职的员工不能调动。 */
export async function captureBaseline(tx: Tx, tenantId: string, employeeId: string, effectiveDate: string) {
  const record = await findCurrentRecord(tx, tenantId, employeeId, effectiveDate);
  if (!record) throw invalid('employeeId', '员工在生效日没有现行任职');
  const [employee] = rowsOf<{ revision: number }>(
    await tx.execute(sql`SELECT revision FROM employment_employees
      WHERE tenant_id = ${tenantId} AND id = ${employeeId}::uuid`),
  );
  return {
    recordId: record.id,
    revision: employee!.revision,
    departmentId: (record.fields.departmentId as string | null | undefined) ?? null,
  };
}

/** §5.6：来源（基线任职）与目标部门都须在调整范围内；目标是本单新增组织时按行 ID 判。 */
export function assertTransferInRange(world: ItemWorld, row: TransferItem, source: string | null) {
  const miss = transferMiss(world, row, source);
  if (miss) {
    throw new AppError('VALIDATION_FAILED', '组织不在本单调整范围内', {
      reason: OUT_OF_RANGE,
      section: 'transfer',
      orgId: miss,
      field: TRANSFER_DEPARTMENT_FIELD,
    });
  }
}

/** 返回第一个不在范围内的组织（来源部门或目标部门）；都在范围内返回 undefined。 */
export function transferMiss(world: ItemWorld, row: TransferItem, source: string | null): string | undefined {
  const nodes = rangeNodes(world, world.items);
  const target = row.departmentId
    ? orgRef(row.departmentId)
    : row.departmentItemId
      ? itemRef(row.departmentItemId)
      : null;
  const refs = [source ? orgRef(source) : null, target].filter((ref) => ref !== null);
  return refs.find((ref) => !isInAdjustmentRange(ref, world.view.adjustmentRange, nodes))?.id;
}

async function finish(
  tx: Tx,
  ctx: WriteContext,
  world: ItemWorld,
  action: string,
  changes: readonly (readonly [TransferItem | null, TransferItem | null])[],
): Promise<TransferResult> {
  const adjustmentId = world.view.id;
  const revision = await bumpRevision(tx, ctx, adjustmentId);
  const scope = { adjustmentId, subjectOrgId: world.view.approvalSubjectOrgId };
  for (const [before, after] of changes) await auditTransfer(tx, ctx, action, scope, before, after);
  return {
    adjustmentId,
    revision,
    items: changes.map(([before, after]) => (after ?? before)!),
    previous: changes.map(([before]) => before),
  };
}

/**
 * 审批中编辑（BE-11c-b 第 2 轮 P2-1）：已授权、已按候选状态校验过的改动一次落库（不 bump revision，由编辑入口统一 + 1）。
 * 每行一条明细审计，与申请人改行同一动作名。
 */
export async function persistTransferEdits(
  tx: Tx,
  ctx: WriteContext,
  view: Pick<AdjustmentView, 'id' | 'approvalSubjectOrgId'>,
  edits: readonly (readonly [before: TransferItem, after: TransferItem])[],
): Promise<void> {
  const scope = { adjustmentId: view.id, subjectOrgId: view.approvalSubjectOrgId };
  for (const [before, after] of edits) {
    await updateTransfer(tx, after);
    await auditTransfer(tx, ctx, 'org-adjustment.transfer-item.update', scope, before, after);
  }
}

/** 改头收窄范围 / 改生效日时，已有调动明细仍须在范围内（§5.6）；列出不在范围的行（只带行 ID）。 */
export function transferMisses(world: ItemWorld) {
  return world.transfers
    .filter((row) => transferMiss(world, row, world.transferSources.get(row.id) ?? null))
    .map((row) => ({ section: 'transfer' as const, itemId: row.id }));
}
