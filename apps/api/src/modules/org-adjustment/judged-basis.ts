/**
 * 首次授权实际判过的依据（DEC-1204 ⓐ、DEC-1150 ⑥）：按钮、锚点组织、每次写权检查的对象与字段编码（含复制补齐的字段）。
 * 首次授权直接返回它，随内部回执保存；提交、审批编辑、删除级联的同键重放一律按它用现权复核，
 * 不从当前行、当前组织树或当前来源版本重新推算（行改绑 / 删除、来源清空字段之后仍复核首次那一侧）。
 */
import type { Tx } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import type { TenantContext } from '../../tenant-context.js';
import { authorizeInTransaction } from '../permission/module-access.js';
import { requireObjectWrite } from '../permission/object-write.js';
import { asAdjustmentMissing, authorizeItem, orgScopeAuthorizer, type ItemAuthorization } from './access.js';
import { establishmentMissing, ESTABLISHMENT } from './establishment-items.js';
import { anchorsReachable, positionMissing } from './position-items.js';
import type { AdjustmentView } from './service.js';
import type { TransferAuthorityDeps } from './transfer-access.js';

export interface JudgedWrite {
  readonly objectCode: string;
  readonly operation: 'create' | 'update';
  readonly fields: readonly string[];
}

export interface JudgedBasis {
  /** 明细所属对象，决定锚点的数据范围与“不可达”时的错误。 */
  readonly objectCode: string;
  readonly button?: ItemAuthorization['button'];
  readonly anchors: readonly string[];
  readonly writes: readonly JudgedWrite[];
}

/** 一次写权检查的载荷 → 依据里的写字段；与 requireObjectWrite 判的字段集相同（载荷键）。 */
export function judgedWrite(objectCode: string, operation: 'create' | 'update', payload: object): JudgedWrite {
  return { objectCode, operation, fields: Object.keys(payload) };
}

/** 按保存的依据用现权复核：按钮与主体组织 → 锚点范围（范围外按行不存在）→ 首次判过的每一次写权。 */
export async function rejudgeBasis(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: AdjustmentView,
  basis: JudgedBasis,
) {
  await rejudgeScope(tx, deps, ctx, view, basis);
  await rejudgeWrites(tx, deps, ctx, basis);
}

export async function rejudgeScope(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: AdjustmentView,
  basis: JudgedBasis,
) {
  await authorizeItem(tx, deps, ctx, { button: basis.button, subjectOrgId: view.approvalSubjectOrgId, orgIds: [] });
  if (basis.objectCode === MODULE_OBJECTS.organization.code) {
    await asAdjustmentMissing(() => orgScopeAuthorizer(deps, ctx)(tx, basis.anchors));
  } else if (!(await anchorsReachable(tx, deps, ctx, view, basis.objectCode, basis.anchors))) {
    throw basis.objectCode === ESTABLISHMENT ? establishmentMissing() : positionMissing();
  }
}

export async function rejudgeWrites(tx: Tx, deps: TransferAuthorityDeps, ctx: TenantContext, basis: JudgedBasis) {
  const authorize = authorizeInTransaction(deps.authorize, tx);
  for (const write of basis.writes) {
    const payload = Object.fromEntries(write.fields.map((field) => [field, null]));
    await requireObjectWrite(authorize, ctx, { objectCode: write.objectCode, operation: write.operation, payload });
  }
}

export async function rejudgeBases(
  tx: Tx,
  deps: TransferAuthorityDeps,
  ctx: TenantContext,
  view: AdjustmentView,
  bases: readonly JudgedBasis[] | undefined,
) {
  for (const basis of bases ?? []) await rejudgeBasis(tx, deps, ctx, view, basis);
}
