/**
 * 调动明细分区的读取（R2-T08 §4.5 / §10 路由 13 / 14，BE-11c-b）：行可见性、列裁剪与投影。
 * - HR 路径：来源员工须在任职对象范围（员工 + 基线任职部门，与写路径 `requireScopedEmploymentObject` 同口径，范围为空 =
 *   全部隐去），目标部门须在组织对象范围，引用本单新增组织时该组织行也须可见；任一不满足整行隐去，只计 hiddenRowCount。
 * - 审批人路径（含冻结份）：范围为 null，全部行可见；列只留节点披露 ∩ 查看权里的 `transferItems.*`。
 * - 合同变更：容器 `transferItems.contractChange` 展开为逐行编码（`contractChangeFieldCode`），按各自编码裁剪，
 *   与行序无关；联动其余列（职责转交 / 试岗 / 调薪）按各自编码。
 * 冻结份是 P1 形状（无调动分区）时按“没有调动明细”读，不报错（旧形状容忍）。
 */
import { sql, type Tx } from '@italent/db';
import {
  CONTRACT_OBJECT,
  contractChangeFieldCode,
  ORG_ADJUSTMENT_CONTRACT_CONTAINER,
  ORG_ADJUSTMENT_ITEM_RESULT_LABELS,
} from '@italent/domain';
import { ORG_ADJUSTMENT_LINKAGE_PENDING } from '../employment/activation-store.js';
import { rowsOf } from '../org/read-model.js';
import { scopeSql } from '../permission/module-access.js';
import {
  CONTRACT_ROW_REASONS,
  DUTY_INVALID,
  DUTY_ROW_REASONS,
  GENERIC_ROW_REASONS,
  HIDDEN_INVALID,
} from '../transfer/linkage/reasons.js';
import { TRANSFER_REASON_MISMATCH } from '../transfer/service.js';
import type { OrgContent } from './content.js';
import { canSee, orgInScope, type Disclosure } from './disclosure.js';
import { transferMismatchMessage } from './envelope.js';
import {
  contractOwners,
  type ContractOwner,
  transferBaselineDepartment,
  transferBaselineFrom,
  type TransferItem,
} from './transfer-items-store.js';
import { contractEntries } from './transfer-snapshot.js';

export const TRANSFER_SECTION = 'transfer';

/** 调动分区是否对查看人披露：至少一个 `transferItems.*` 字段可见（逐行合同编码也算）。 */
export function transferSectionDisclosed(disclosure: Pick<Disclosure, 'fields'>): boolean {
  const { fields } = disclosure;
  return fields === undefined || [...fields].some((field) => field.startsWith('transferItems.'));
}

export const transfersOf = (source: Pick<OrgContent, 'transfers'>): readonly TransferItem[] => source.transfers ?? [];

/** 本人任职对象范围内的员工行（一次查询，不逐人调用）。 */
type RowScope = Pick<Disclosure, 'orgScope' | 'orgCreators' | 'employmentScope'>;

async function employmentAllowed(tx: Tx, tenantId: string, disclosure: RowScope, rows: readonly TransferItem[]) {
  const scope = disclosure.employmentScope;
  if (!scope) return new Set(rows.map((row) => row.id));
  if (!rows.length) return new Set<string>();
  const allowed = scopeSql(scope, { person: sql`t.employee_id`, org: transferBaselineDepartment });
  const found = rowsOf<{ id: string; allowed: boolean }>(
    await tx.execute(sql`SELECT t.id, ${allowed} AS allowed
      ${transferBaselineFrom}
      WHERE t.tenant_id = ${tenantId} AND t.id = ANY(${`{${rows.map((row) => row.id).join(',')}}`}::uuid[])`),
  );
  return new Set(found.filter((row) => row.allowed).map((row) => row.id));
}

export async function visibleTransfers(
  tx: Tx,
  tenantId: string,
  disclosure: RowScope,
  source: Pick<OrgContent, 'transfers'>,
  visibleOrgItemIds: ReadonlySet<string>,
) {
  const all = transfersOf(source);
  if (!disclosure.orgScope && !disclosure.employmentScope) return { rows: [...all], hiddenRowCount: 0 };
  const allowed = await employmentAllowed(tx, tenantId, disclosure, all);
  const rows = all.filter(
    (row) =>
      allowed.has(row.id) &&
      (!row.departmentId || orgInScope(disclosure, row.departmentId)) &&
      (!row.departmentItemId || visibleOrgItemIds.has(row.departmentItemId)),
  );
  return { rows, hiddenRowCount: all.length - rows.length };
}

type LinkageStatus =
  | { readonly status: 'pending' }
  | { readonly status: 'executed'; readonly failedItemCount: number }
  | { readonly status: 'failed'; readonly reason: string | null };

interface LinkageState {
  readonly id: string;
  readonly executed: boolean;
  readonly failedItemCount: number;
  readonly pending: boolean;
  readonly outcome: string | null;
  readonly reason: string | null;
}

/** §8.3：仅对已通过分区及行披露的明细读补齐项状态，冻结份按其原有执行态上限。 */
export async function sameDayLinkageStatuses(tx: Tx, tenantId: string, rows: readonly TransferItem[]) {
  const ids = rows.filter((row) => row.inPlaceBusinessId && row.linkageVersionId).map((row) => row.id);
  const statuses = new Map<string, LinkageStatus>();
  if (ids.length === 0) return statuses;
  const found = rowsOf<LinkageState>(
    await tx.execute(sql`
      SELECT t.id, r.business_id IS NOT NULL AS executed,
        (SELECT count(*)::int FROM transfer_linkage_items i WHERE i.tenant_id=t.tenant_id
          AND i.business_id=t.in_place_business_id AND i.status='failed') AS "failedItemCount",
        EXISTS (SELECT 1 FROM employment_outbox o WHERE o.tenant_id=t.tenant_id
          AND o.business_id=t.in_place_business_id AND o.event_type=${ORG_ADJUSTMENT_LINKAGE_PENDING}) AS pending,
        a.outcome, a.reason
      FROM org_adjustment_transfer_items t
      LEFT JOIN transfer_linkage_runs r ON r.tenant_id=t.tenant_id AND r.business_id=t.in_place_business_id
        AND r.version_id=t.linkage_version_id
      LEFT JOIN LATERAL (
        SELECT outcome, reason FROM employment_activation_attempts a
        WHERE a.tenant_id=t.tenant_id AND a.business_id=t.in_place_business_id
        ORDER BY a.attempt_no DESC LIMIT 1
      ) a ON true
      WHERE t.tenant_id=${tenantId} AND t.id=ANY(${`{${ids.join(',')}}`}::uuid[])`),
  );
  for (const row of found) {
    if (row.executed) statuses.set(row.id, { status: 'executed', failedItemCount: row.failedItemCount });
    else if (row.outcome === 'failed') statuses.set(row.id, { status: 'failed', reason: row.reason });
    else if (row.pending) statuses.set(row.id, { status: 'pending' });
  }
  return statuses;
}

export interface TransferContext {
  /** 本查看人可见的合同变更逐行编码（容器可见 ∧ 合同对象判定通过）。 */
  readonly contractCodes: ReadonlySet<string>;
  /** 本查看人可以看合同失败原文的行（`contractReasonRows`）。 */
  readonly contractReasons: ReadonlySet<string>;
  readonly fields: ReadonlySet<string> | undefined;
  readonly linkageStatuses: ReadonlyMap<string, LinkageStatus>;
  readonly names: ReadonlyMap<string, string>;
  readonly sources: ReadonlyMap<string, string | null>;
  readonly results: TransferResults;
  readonly sameDayTransfers: ReadonlySet<string>;
}

type TransferResults = ReadonlyMap<string, { result: 1 | 2 | null; reason: string | null; message: string | null }>;

/** 变更合同失败；带合同变更的行只有通用错误码时分不出是不是合同的原因，一并算（DEC-1647）。 */
const contractFailed = (row: TransferItem, reason: string | null | undefined) =>
  CONTRACT_ROW_REASONS.has(reason) || (!!row.linkage?.contract && GENERIC_ROW_REASONS.has(reason));

/**
 * 执行失败原因按读者给（DEC-1641④、DEC-1639③），库里照存具体原因。带职责转交的行因转交失败：看得到转交给统一文案，
 * 看不到给通用提示；变更合同失败：相关合同字段都看得到的人照原样，其余给通用提示（DEC-1651）。
 */
function executionFailure(row: TransferItem, { fields, contractReasons, results }: TransferContext) {
  const { reason = null, message = null } = results.get(row.id) ?? {};
  if (reason === TRANSFER_REASON_MISMATCH)
    return { reason: 'VALIDATION_FAILED', message: message && transferMismatchMessage(fields, message) };
  if (row.linkage?.dutyTransfer && DUTY_ROW_REASONS.has(reason))
    return canSee(fields, 'transferItems.dutyTransfer') ? DUTY_INVALID : HIDDEN_INVALID;
  if (contractFailed(row, reason) && !contractReasons.has(row.id)) return HIDDEN_INVALID;
  return { reason, message };
}

/** 行身份与基线列总是返回；内容列按 `transferItems.<字段>`；合同变更逐行编码各自裁剪。 */
export function projectTransfer(row: TransferItem, context: TransferContext) {
  const { fields, names } = context;
  const see = (field: string) => canSee(fields, `transferItems.${field}`);
  const orgName = (orgId: string | null) => (orgId ? (names.get(orgId) ?? null) : null);
  const out: Record<string, unknown> = {
    id: row.id,
    seq: row.seq,
    generatedByItemId: row.generatedByItemId,
    generatedReason: row.generatedReason,
    baseRecordId: row.baseRecordId,
    baseEmployeeRevision: row.baseEmployeeRevision,
  };
  if (see('employeeId')) {
    out.employeeId = row.employeeId;
    out.transferTypeCode = row.transferTypeCode;
    out.formId = row.formId;
    if (context.sameDayTransfers.has(row.id)) out.sameDay = true;
  }
  if (see('departmentId')) {
    const original = context.sources.get(row.id) ?? null;
    Object.assign(out, {
      departmentId: row.departmentId,
      departmentItemId: row.departmentItemId,
      departmentName: orgName(row.departmentId),
      originalDepartmentId: original,
      originalDepartmentName: orgName(original),
    });
  }
  if (see('positionId')) Object.assign(out, { positionId: row.positionId, positionItemId: row.positionItemId ?? null });
  for (const key of ['reasonCode', 'postId', 'levelId', 'directManagerId', 'withEstablishment'] as const) {
    if (see(key)) out[key] = row[key];
  }
  if (see('directManagerId')) Object.assign(out, { dottedManagerId: row.dottedManagerId });
  const linkage = row.linkage;
  if (see('dutyTransfer')) out.dutyTransfer = linkage?.dutyTransfer ?? null;
  if (see('trial')) out.trial = linkage?.onTrial ?? null;
  if (see('adjustSalary')) out.adjustSalary = linkage?.adjustSalary ?? false;
  out.contractChange = visibleContract(row, context.contractCodes);
  const status = context.linkageStatuses.get(row.id);
  if (status) out.linkageStatus = status;
  const code = context.results.get(row.id)?.result ?? null;
  const failure = executionFailure(row, context);
  return Object.assign(out, {
    executionResult: code,
    executionResultLabel: code ? ORG_ADJUSTMENT_ITEM_RESULT_LABELS[code] : null,
    executionReason: failure.reason,
    executionMessage: failure.message,
  });
}

/** 合同变更：只列查看人可见的逐行编码对应的字段；一个都不可见时为 null（不暴露“是否变更合同”）。 */
function visibleContract(row: TransferItem, codes: ReadonlySet<string>) {
  const shown = contractEntries(row).filter((entry) => codes.has(entry.code));
  return shown.length ? Object.fromEntries(shown.map((entry) => [entry.key, entry.value])) : null;
}

/**
 * 合同变更逐行编码的可见集（§4.5）：节点 / 查看权上有容器 `transferItems.contractChange`，且合同对象的查看权、
 * 该行目标合同的范围与合同字段查看权都通过（foreign-fields.ts）；目标合同查不到归属时视为不可见（fail-closed）。
 */
export async function visibleContractCodes(
  tx: Tx,
  tenantId: string,
  disclosure: Pick<Disclosure, 'fields' | 'foreign'>,
  rows: readonly TransferItem[],
): Promise<Set<string>> {
  const visible = new Set<string>();
  if (!canSee(disclosure.fields, ORG_ADJUSTMENT_CONTRACT_CONTAINER)) return visible;
  const owners = await contractOwners(tx, tenantId, rows);
  for (const row of rows) {
    const owner = row.linkage?.contract ? owners.get(row.linkage.contract.targetId) : undefined;
    if (!owner) continue;
    for (const entry of contractEntries(row)) {
      const field = {
        code: entry.code,
        container: ORG_ADJUSTMENT_CONTRACT_CONTAINER,
        objectCode: CONTRACT_OBJECT,
        field: entry.field,
        ...owner,
      };
      if (await disclosure.foreign(field)) visible.add(entry.code);
    }
  }
  return visible;
}

/** 合同校验会用到的目标合同字段：没填的由 contracts/service.ts 的 `prepare` 从原合同带过来一起校验（DEC-1651）。 */
const CONTRACT_CHECKED_FIELDS = [
  'number',
  'typeId',
  'companyId',
  'termType',
  'termMonths',
  'effectiveDate',
  'endDate',
  'probationStartDate',
  'probationEndDate',
  'employmentRecordId',
  'status',
  'approvalStatus',
] as const;

/**
 * 可以看合同失败原文的行（DEC-1651）：本行填了的全部合同字段和合同校验会用到的目标合同字段，查看人都看得到才算，
 * 否则原文会透出看不到的值。只算因合同失败的行。已办读还受办理时可见清单限制，没填的字段不在清单里，按看不到处理。
 */
export async function contractReasonRows(
  tx: Tx,
  tenantId: string,
  disclosure: Pick<Disclosure, 'foreign'>,
  { contractCodes, results }: Pick<TransferContext, 'contractCodes' | 'results'>,
  rows: readonly TransferItem[],
): Promise<Set<string>> {
  // 目标合同本身也是一项：容器不可见、合同已删或不在范围内时，这里就不成立。
  const filled = (row: TransferItem) => contractEntries(row).every((entry) => contractCodes.has(entry.code));
  const failed = rows.filter(
    (row) => row.linkage?.contract && contractFailed(row, results.get(row.id)?.reason) && filled(row),
  );
  const owners = await contractOwners(tx, tenantId, failed);
  const readable = new Set<string>();
  for (const row of failed) {
    const owner = owners.get(row.linkage!.contract!.targetId);
    if (owner && (await checkedFieldsVisible(row, owner, disclosure.foreign))) readable.add(row.id);
  }
  return readable;
}

async function checkedFieldsVisible(row: TransferItem, owner: ContractOwner, visible: Disclosure['foreign']) {
  for (const field of CONTRACT_CHECKED_FIELDS) {
    const code = contractChangeFieldCode(row.id, field);
    const target = { container: ORG_ADJUSTMENT_CONTRACT_CONTAINER, objectCode: CONTRACT_OBJECT, ...owner };
    if (!(await visible({ code, field, ...target }))) return false;
  }
  return true;
}
