/**
 * 组织调整申请头的写授权（R2-T08 §6.3 授权矩阵前两层；DEC-644 A-3 三层取严，F-287）。
 * ① 按钮 + OrganizationApproval 字段编辑权，审批主体组织在 OrganizationApproval 范围；
 * ② 调整范围所选组织逐个在组织对象范围（与 `authorizeOrgResult` 同口径）。范围外一律 404（同无范围口径）。
 * 不写字段的动作（作废、整单校验）走 `authorizeHeadAction`：同样的按钮与范围，没有字段这一层。
 * 当前审批人（审批编辑，BE-10c）另须 `EditApprovalIngApply@detail`，范围按审批人自己的权限判，不豁免主体组织。
 * 撤回（路由 11）没有按钮：主对象 update 数据操作 + 主体组织与调整范围（`authorizeWithdraw`）。
 * 调用方在事务内调用：命令守卫（首次与重放都经过）与审批适配器 `edit` 共用这一个入口。
 * 组织明细（10b2）走 `authorizeItem`：入口 / 行按钮 + 主体组织在主对象范围 + 行涉及的组织（目标、新上级、转移目标）
 * 逐个在组织对象范围；停用整支的连带下级在写服务展开时经 `orgScopeAuthorizer` 同口径判。调整范围本身不在这一层重判。
 */
import { type Tx } from '@italent/db';
import { buttonResource, MODULE_OBJECTS, ORG_ADJUSTMENT_OBJECT_CODE, type ButtonLevel } from '@italent/domain';
import type { CascadeAuthorizer } from '../org/deactivation.js';
import { requirePermission, type Authorizer } from '../../authorization.js';
import { AppError } from '../../errors.js';
import type { TenantContext } from '../../tenant-context.js';
import { authorizeInTransaction, resolveModuleScopeInTransaction, scopeAllows } from '../permission/module-access.js';
import { requireObjectWrite } from '../permission/object-write.js';
import { authorizeOrgResult } from '../permission/org-result-scope.js';
import { visible } from '../permission/module-route-access.js';
import { creatorsOf } from '../permission/scope-audit.js';

const OBJECT = ORG_ADJUSTMENT_OBJECT_CODE;
export type HeadButton = readonly [code: string, level: ButtonLevel];
export const HEAD_BUTTONS = {
  create: ['AddAdjustOrgApprovalBtn', 'list'],
  update: ['EditAdjustOrgDetailBtn', 'detail'],
  void: ['OrganizationApprovalDelete', 'list_row'],
  approve: ['EditApprovalIngApply', 'detail'],
} as const satisfies Record<string, HeadButton>;

/** 申请单不存在的文案；范围外与不存在共用（读接口的 `notFound()` 同文案）。 */
export const ADJUSTMENT_NOT_FOUND = '组织调整申请不存在';

/**
 * 由库里现值（或缓存回执）推出的组织范围判定：范围外的组织与不存在的申请单同一错误（F-339 ③），不能经文案推断存在性。
 * 请求里新给的组织不包这一层——那是调用方自己输入的，仍报“组织不存在”。
 */
export async function asAdjustmentMissing<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AppError && error.code === 'NOT_FOUND') throw new AppError('NOT_FOUND', ADJUSTMENT_NOT_FOUND);
    throw error;
  }
}

export interface HeadAuthorization {
  readonly actor: 'applicant' | 'current_approver';
  readonly operation: 'create' | 'update';
  /** 本次写入的头字段编码。 */
  readonly fields: readonly string[];
  readonly subjectOrgId: string;
  readonly rangeOrgIds: readonly string[];
  /**
   * 默认按操作取新建 / 编辑按钮；作废传 `HEAD_BUTTONS.void`。
   * 审批人编辑传 `null`，按钮只取 `EditApprovalIngApply@detail`（§6.3“不再逐入口判”）；撤回不经这里（`authorizeWithdraw`）。
   */
  readonly button?: HeadButton | null;
}

type ActionInput = Omit<HeadAuthorization, 'fields'>;

interface Deps {
  readonly authorize: Authorizer;
  readonly clock: () => Date;
}

export async function authorizeHead(tx: Tx, deps: Deps, ctx: TenantContext, input: HeadAuthorization): Promise<void> {
  const bound = { ...deps, authorize: authorizeInTransaction(deps.authorize, tx) };
  await requireButtons(bound, ctx, input);
  if (input.fields.length > 0) {
    await requireObjectWrite(bound.authorize, ctx, {
      objectCode: OBJECT,
      operation: input.operation,
      payload: Object.fromEntries(input.fields.map((field) => [field, true])),
    });
  }
  await requireScopes(tx, bound, ctx, input);
}

/** 不写字段的动作（作废、整单校验）：按钮 + 主体组织与调整范围。 */
export async function authorizeHeadAction(tx: Tx, deps: Deps, ctx: TenantContext, input: ActionInput): Promise<void> {
  const bound = { ...deps, authorize: authorizeInTransaction(deps.authorize, tx) };
  await requireButtons(bound, ctx, input);
  await requireScopes(tx, bound, ctx, input);
}

type OwnerScope = Pick<ActionInput, 'subjectOrgId' | 'rangeOrgIds'>;

/**
 * 申请人提交（路由 10 / 审批中心重提的发起人复核）：主对象 update 数据操作 + 编辑按钮（`button`）+ 主体组织与调整范围。
 * 数据范围与路由 1 同一口径（主体组织 + 调整范围）。
 */
export async function authorizeOwnerAction(
  tx: Tx,
  deps: Deps,
  ctx: TenantContext,
  owner: OwnerScope & { readonly button: HeadButton },
): Promise<void> {
  const bound = { ...deps, authorize: authorizeInTransaction(deps.authorize, tx) };
  const input = { ...owner, actor: 'applicant', operation: 'update' } as const;
  await requireObjectWrite(bound.authorize, ctx, { objectCode: OBJECT, operation: 'update', payload: {} });
  await requireButtons(bound, ctx, input);
  await requireScopes(tx, bound, ctx, input);
}

/** 提交 / 重提复核组织明细字段写权（F-428）：字段编码交 `requireObjectWrite`，任一不可写 → 403（既有字段写权错误码）。 */
export async function authorizeItemFieldWrites(
  tx: Tx,
  deps: Deps,
  ctx: TenantContext,
  fieldCodes: Readonly<Record<string, true>>,
): Promise<void> {
  if (Object.keys(fieldCodes).length === 0) return;
  const authorize = authorizeInTransaction(deps.authorize, tx);
  await requireObjectWrite(authorize, ctx, { objectCode: OBJECT, operation: 'update', payload: fieldCodes });
}

/** 申请人撤回（路由 11 / 审批中心撤回）：没有按钮（§6.3），只判主对象 update 数据操作 + 主体组织与调整范围。 */
export async function authorizeWithdraw(tx: Tx, deps: Deps, ctx: TenantContext, owner: OwnerScope): Promise<void> {
  const bound = { ...deps, authorize: authorizeInTransaction(deps.authorize, tx) };
  await requireObjectWrite(bound.authorize, ctx, { objectCode: OBJECT, operation: 'update', payload: {} });
  await requireScopes(tx, bound, ctx, { ...owner, actor: 'applicant', operation: 'update' });
}

/** 命令重放复核（F-339 ①）：结果里的主体组织与调整范围按当前权限判，与现值同一口径（`requireScopes`）。 */
export async function authorizeHeadScopes(
  tx: Tx,
  deps: Deps,
  ctx: TenantContext,
  input: Pick<ActionInput, 'subjectOrgId' | 'rangeOrgIds'>,
): Promise<void> {
  const bound = { ...deps, authorize: authorizeInTransaction(deps.authorize, tx) };
  await requireScopes(tx, bound, ctx, { ...input, actor: 'applicant', operation: 'update' });
}

async function requireButtons(bound: Deps, ctx: TenantContext, input: ActionInput) {
  const own = input.button === undefined ? HEAD_BUTTONS[input.operation] : input.button;
  const buttons: HeadButton[] = own ? [own] : [];
  if (input.actor === 'current_approver' && own?.[0] !== HEAD_BUTTONS.approve[0]) buttons.push(HEAD_BUTTONS.approve);
  for (const [buttonCode, buttonLevel] of buttons) {
    await requirePermission(bound.authorize, {
      ...ctx,
      action: 'object.button',
      resource: buttonResource(OBJECT, buttonCode, buttonLevel),
    });
  }
}

async function requireScopes(tx: Tx, bound: Deps, ctx: TenantContext, input: ActionInput) {
  const main = await resolveModuleScopeInTransaction(bound, ctx, tx, OBJECT);
  if (!scopeAllows(main, { orgId: input.subjectOrgId })) throw new AppError('NOT_FOUND', '组织调整申请不存在');
  const orgScope = await resolveModuleScopeInTransaction(bound, ctx, tx, MODULE_OBJECTS.organization.code);
  const creators = await creatorsOf(tx, ctx.tenantId, orgScope, input.rangeOrgIds);
  for (const orgId of input.rangeOrgIds) visible(orgScope, orgId, '组织不存在', creators.get(orgId));
}

export interface ItemAuthorization {
  /** 入口或行按钮：[对象编码, 按钮编码, 层级]；换负责人的生成行不另判按钮（§8.2），为空。 */
  readonly button?: readonly [objectCode: string, code: string, level: ButtonLevel];
  readonly subjectOrgId: string;
  /** 行涉及的已有组织（空值与重复自动略去）。 */
  readonly orgIds: readonly (string | null | undefined)[];
}

/** 组织明细写授权：按钮 → 主体组织在主对象范围（404 同申请单不存在）→ 行组织逐个在组织对象范围（404 同组织不存在）。 */
export async function authorizeItem(tx: Tx, deps: Deps, ctx: TenantContext, input: ItemAuthorization): Promise<void> {
  const bound = { ...deps, authorize: authorizeInTransaction(deps.authorize, tx) };
  if (input.button) {
    const [objectCode, code, level] = input.button;
    await requirePermission(bound.authorize, {
      ...ctx,
      action: 'object.button',
      resource: buttonResource(objectCode, code, level),
    });
  }
  const orgIds = [...new Set(input.orgIds.filter((orgId): orgId is string => Boolean(orgId)))];
  await requireScopes(tx, bound, ctx, {
    actor: 'applicant',
    operation: 'update',
    subjectOrgId: input.subjectOrgId,
    rangeOrgIds: orgIds,
  });
}

/** 组织明细载荷键 → 组织对象的字段编码（与 `PATCH organizations/:id` 的 `writeFields` 同一字段集，§6.3）。 */
const ORG_WRITE_FIELD: Readonly<Record<string, string>> = {
  name: 'name',
  code: 'code',
  shortName: 'shortName',
  displayOrder: 'displayOrder',
  personInChargeId: 'personInChargeId',
  hrbpId: 'hrbpId',
  enabled: 'enabled',
  parent: 'parents',
  siblingOf: 'parents',
};

/**
 * 组织明细写入的组织对象字段编辑权（§6.3 “组织明细”行，F-343 ③）：新增组织按 create、改组织按 update；
 * 经调用方从调整动作映射出的组织字段（如停用的 enabled）同样复核。
 */
export async function authorizeOrgFields(
  tx: Tx,
  deps: Deps,
  ctx: TenantContext,
  operation: 'create' | 'update',
  keys: readonly string[],
) {
  const fields = [...new Set(keys.flatMap((key) => ORG_WRITE_FIELD[key] ?? []))];
  if (fields.length === 0) return;
  const bound = { ...deps, authorize: authorizeInTransaction(deps.authorize, tx) };
  const write = {
    objectCode: MODULE_OBJECTS.organization.code,
    operation,
    payload: Object.fromEntries(fields.map((field) => [field, true])),
  };
  await requireObjectWrite(bound.authorize, ctx, write);
  return write;
}

/** 停用整支展开时判连带下级（与 `authorizeItem` 的组织层同口径）。 */
export function orgScopeAuthorizer(deps: Deps, ctx: TenantContext): CascadeAuthorizer {
  return async (tx, orgIds) => {
    const bound = { ...deps, authorize: authorizeInTransaction(deps.authorize, tx) };
    const orgScope = await resolveModuleScopeInTransaction(bound, ctx, tx, MODULE_OBJECTS.organization.code);
    const scoped = { ...ctx, expectedRevision: 0, commandId: '', now: bound.clock() };
    for (const orgId of orgIds) await authorizeOrgResult(tx, scoped, orgScope, orgId, false);
  };
}
