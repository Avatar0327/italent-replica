/**
 * 校验信封与校验类错误的字段裁剪（R2-T08 §6.3，F-339 ②）：信封不是对象字段，但问题里带的组织 ID 会泄露看不到的字段值。
 * - 明细问题（带 section）与顶层 `orgId` 随 `orgItems.targetOrgId` 查看权；
 * - 头问题（`ORG_INACTIVE`）的 `orgIds` 随 `approvalSubjectOrgId` 与 `adjustmentRange` 查看权（两者都可见才给）。
 * - 编码重复（`ORG_CODE_DUPLICATE`）带出的被占用编码随 `orgItems.code` 查看权（F-343 ②）。
 * - 调动撞车（同员工已有行）带出的 `employeeId` 随 `transferItems.employeeId` 查看权（P2-02）。
 * 整单校验（路由 7）、提交 / 重提（路由 10）的 400 / 409、审批人编辑、明细与头写入的错误共用；
 * `viewable` 为 undefined 表示不受限。
 */
import type { CommandFailure, Tx } from '@italent/db';
import { ORG_ADJUSTMENT_CONTRACT_CONTAINER, ORG_ADJUSTMENT_OBJECT_CODE } from '@italent/domain';
import { AppError } from '../../errors.js';
import type { ApprovalContext } from '../approval/context.js';
import { HIDDEN_INVALID } from '../transfer/linkage/reasons.js';
import { POSITION_STILL_REFERENCED } from './position-moves.js';
import { ORG_INACTIVE } from './range.js';

type Viewable = ReadonlySet<string> | undefined;
type Issue = Readonly<Record<string, unknown>>;

const sees = (viewable: Viewable, ...codes: string[]) => !viewable || codes.every((code) => viewable.has(code));
const without = (issue: Issue, key: string) => Object.fromEntries(Object.entries(issue).filter(([k]) => k !== key));

/**
 * 越界 / 停用等错误里的组织 ID 来自哪个对象字段（第 6 轮 P2-1）：问题或错误 details 可带 `field`（内部标记，输出前一律去掉），
 * 组织 ID 随该字段的查看权；缺省 = 目标组织。命中新上级时按 `orgItems.parentOrgId` 判，不拿目标组织的权限代判。
 */
export const TARGET_ORG_FIELD = 'orgItems.targetOrgId';
export const PARENT_ORG_FIELD = 'orgItems.parentOrgId';
export const TRANSFER_DEPARTMENT_FIELD = 'transferItems.departmentId';
const EMPLOYEE_FIELD = 'transferItems.employeeId';
const HIDDEN_VALIDATION_MESSAGE = HIDDEN_INVALID.message;
const POSITION_MESSAGE = '职位必须属于任职部门';
const positionFields = {
  transfer: `transferItems.positionId,${TRANSFER_DEPARTMENT_FIELD}`,
  partTime: 'partTimeItems.positionId,partTimeItems.departmentId',
};

/** 联动内容问题的字段来源（内部标记，F-804）。 */
export const linkageFields = {
  contract: ORG_ADJUSTMENT_CONTRACT_CONTAINER,
  dutyTransfer: 'transferItems.dutyTransfer',
} as const;
/** 已判定读者看不到的联动问题：不论字段查看权都只给通用提示。 */
const HIDDEN_LINKAGE = 'hiddenLinkage';
const isLinkage = ({ field }: Issue) =>
  field === linkageFields.contract || field === linkageFields.dutyTransfer || field === HIDDEN_LINKAGE;
/** 隐藏集合里的合同键：该行目标合同对读者不可见（hidden-rows.ts），行本身仍可能可见。 */
export const hiddenContractKey = (itemId: string) => `contract:${itemId}`;

/** 看不到的问题只留行身份和通用提示；`field` 是内部标记，裁剪时去掉。 */
export const hiddenIssue = <R extends { section?: unknown; itemId?: unknown; seq?: unknown }>(row: R) => ({
  section: row.section as R['section'],
  itemId: row.itemId as R['itemId'],
  seq: row.seq as R['seq'],
  reason: 'VALIDATION_FAILED',
  message: HIDDEN_VALIDATION_MESSAGE,
  field: HIDDEN_LINKAGE,
});

// DEC-1591：回执标出实际引用列，查看权与 projectPartTime 一致，两种职位共用同一表单字段。
export function positionMismatch(section: keyof typeof positionFields, key: 'positionId' | 'positionItemId') {
  return {
    reason: 'VALIDATION_FAILED',
    field: positionFields[section],
    message: POSITION_MESSAGE,
    fields: { [key]: POSITION_MESSAGE },
  } as const;
}

/** DEC-1486：类型随员工授权，兼容性提示同时依赖两列。写入校验和执行回执都按当前查看权披露。 */
export function transferMismatchMessage(viewable: Viewable, message: string) {
  return sees(viewable, EMPLOYEE_FIELD, 'transferItems.reasonCode') ? message : HIDDEN_VALIDATION_MESSAGE;
}

const FIELD_KEY = 'field';
/**
 * 停用的新上级（ORG_INACTIVE）命中的是新上级字段，审批节点只按 `orgItems.parentOrgId` 判（第 7 轮 P2①，与读接口同口径）。
 * 只有发起人重提出口（F-427，`initiator`）保留既有口径：随目标组织查看权，且新上级自己的字段也须可见，两个都看得到才带出。
 */
const sourceFields = (issue: Issue, initiator = false): string[] => {
  const fields = typeof issue[FIELD_KEY] === 'string' ? issue[FIELD_KEY].split(',') : [TARGET_ORG_FIELD];
  const widened = initiator && issue.reason === ORG_INACTIVE && fields.includes(PARENT_ORG_FIELD);
  return widened ? [...fields, TARGET_ORG_FIELD] : fields;
};

/** DEC-1576：用内部字段来源标记披露条件，失败审计和公开回执只保留通用原因码；联动内容问题同口径（F-804）。 */
function hidePositionMismatch(issue: Issue, viewable: Viewable) {
  const mismatch = issue.field === positionFields.transfer || issue.field === positionFields.partTime;
  return issue.field === HIDDEN_LINKAGE || ((mismatch || isLinkage(issue)) && !sees(viewable, ...sourceFields(issue)));
}

export const ORG_CODE_DUPLICATE = 'ORG_CODE_DUPLICATE';
/** 编码重复的文案；看不到 `orgItems.code` 时不带编码（保存的 409 与整单校验问题共用）。 */
export const codeUsedMessage = (code?: string) =>
  code ? `组织编码【${code}】在生效日已被使用` : '组织编码在生效日已被使用';

/** 编码重复的问题 / 错误：看不到 `orgItems.code` 时去掉 `code` 并换成不带编码的文案。 */
function hideUsedCode(issue: Issue, viewable: Viewable): Issue {
  const holder = issue.details && typeof issue.details === 'object' ? (issue.details as Issue) : issue;
  if (holder.reason !== ORG_CODE_DUPLICATE || sees(viewable, 'orgItems.code')) return issue;
  const message = codeUsedMessage();
  return holder === issue
    ? { ...without(issue, 'code'), message }
    : { ...issue, message, details: without(holder, 'code') };
}

/** 逐条裁剪问题；看得见时原样返回。 */
export function trimIssues<T extends object>(issues: readonly T[], viewable: Viewable, initiator = false): T[] {
  const headOrgs = sees(viewable, 'approvalSubjectOrgId', 'adjustmentRange');
  const hiddenRows = new Set<unknown>();
  // 同一行看不到的联动问题只留首条，条数不带出隐藏了几项；截断在此之后（F-804）
  const merged = issues.filter((issue) => {
    const row = issue as Issue;
    if (!isLinkage(row) || !hidePositionMismatch(row, viewable)) return true;
    return !hiddenRows.has(row.itemId) && hiddenRows.add(row.itemId);
  });
  return merged.map((issue) => {
    if ('section' in issue) {
      const row = issue as Issue;
      if (hidePositionMismatch(row, viewable)) return without(hiddenIssue(row), FIELD_KEY) as T;
      const shown = sees(viewable, ...sourceFields(row, initiator)) ? row : without(row, 'orgId');
      return hideUsedCode(without(shown, FIELD_KEY), viewable) as T;
    }
    return (headOrgs ? issue : without(issue as Issue, 'orgIds')) as T;
  });
}

export const HIDDEN_ROW_INVALID = 'ORG_ADJUSTMENT_HIDDEN_ROW_INVALID';

/**
 * 整单校验信封里隐藏行（组织范围外）的问题折叠成一条固定形状的汇总：不带 itemId / orgId / 原因 / 业务文案，
 * 也不带条数，调用方无法由汇总反推无权明细的数量（F-339 ②）。汇总放在末尾；没有隐藏行问题时原样返回。
 */
export function foldHiddenRowIssues<T extends object>(issues: readonly T[], hiddenItemIds: ReadonlySet<string>) {
  const visible: T[] = [];
  let hasHidden = false;
  for (const issue of issues) {
    const row = issue as Issue;
    const related = row.relatedTransferIds;
    const relatedHidden = Array.isArray(related) && related.every((id) => hiddenItemIds.has(id));
    if (hiddenItemIds.has(row.itemId as string) || relatedHidden) {
      hasHidden = true;
    } else if (row.field === linkageFields.contract && hiddenItemIds.has(hiddenContractKey(row.itemId as string))) {
      visible.push(hiddenIssue(row) as T);
    } else {
      visible.push(Array.isArray(related) ? (without(row, 'relatedTransferIds') as T) : issue);
    }
  }
  if (!hasHidden) return visible;
  return [...visible, { section: 'org', reason: HIDDEN_ROW_INVALID, message: '有无权查看的明细行未通过校验' }];
}

/** 信封最多 CHECK_LIMIT 条；超出标 truncated。必须在折叠隐藏行与裁剪之后调用，隐藏问题的条数不经截断外露（DEC-1016）。 */
export const CHECK_LIMIT = 200;

export function capIssues<T>(issues: readonly T[]): { errors: T[]; truncated?: true } {
  return { errors: issues.slice(0, CHECK_LIMIT), ...(issues.length > CHECK_LIMIT ? { truncated: true as const } : {}) };
}

const BASELINE_STALE = 'ORG_ADJUSTMENT_BASELINE_CHANGED';

type WholeIssue = {
  readonly reason: string;
  readonly message?: string;
  readonly section?: string;
  readonly itemId?: string;
  readonly relatedTransferIds?: readonly string[];
};

/**
 * 提交 / 重提、审批编辑与同意共用。公开的基线变化或职位搬动冲突为 409，其余为 400。
 * 状态、文案、错误清单按折叠后的结果确定，裁剪和截断统一交给 trimError。
 */
function wholeVerdict(issues: readonly WholeIssue[], hidden: ReadonlySet<string>) {
  const items = foldHiddenRowIssues(issues, hidden);
  const conflicts = items.filter((item) => item.reason === BASELINE_STALE || item.reason === POSITION_STILL_REFERENCED);
  const first = conflicts[0] ?? items[0]!;
  const message = first.message ?? '申请单校验未通过';
  if (conflicts.length) {
    const summary = items.filter((item) => item.reason === HIDDEN_ROW_INVALID);
    const rows = conflicts.map((item) =>
      'itemId' in item && (item.section === 'org' || item.section === 'transfer')
        ? { section: item.section, itemId: item.itemId, reason: item.reason }
        : item,
    );
    return { code: 'CONFLICT', message, details: { reason: first.reason, items: [...rows, ...summary] } } as const;
  }
  return { code: 'VALIDATION_FAILED', message, details: { reason: first.reason, items } } as const;
}

/** 整单校验错误：保留全部原始问题，供按操作人的隐藏集合重新折叠、重选状态（foldHiddenError）。 */
export class WholeCheckError extends AppError {
  constructor(
    readonly issues: readonly WholeIssue[],
    hidden: ReadonlySet<string> = new Set(),
  ) {
    const verdict = wholeVerdict(issues, hidden);
    super(verdict.code, verdict.message, verdict.details);
  }
}

/**
 * 错误 details 里的 `items` 同样折叠隐藏行（缩小调整范围的 400 等，F-343 ⑤）；没有 `items` 或没有隐藏行问题原样返回。
 * 顶层状态 / 原因 / 文案取自第一条问题时随折叠重算（DEC-1149⑦）：首条是隐藏行问题就改取折叠后的首条；
 * 基线变化（409）折叠后一条公开的都不剩，改成与其它隐藏问题同形的 400 汇总，不让状态码区分隐藏问题的种类。
 */
export function foldHiddenError(error: unknown, hiddenItemIds: ReadonlySet<string>): unknown {
  if (error instanceof WholeCheckError) return new WholeCheckError(error.issues, hiddenItemIds);
  if (!(error instanceof AppError) || !error.details || typeof error.details !== 'object') return error;
  const details = error.details as Issue;
  if (!Array.isArray(details.items)) return error;
  const original = details.items as Issue[];
  const items = foldHiddenRowIssues(original, hiddenItemIds);
  const folded = items.length !== original.length || items.some((item, i) => item !== original[i]);
  const first = items[0] as { reason?: string; message?: string } | undefined;
  const topFromFirst = details.reason === (original[0] as Issue | undefined)?.reason;
  const publicLeft = items.some((item) => (item as Issue).reason !== HIDDEN_ROW_INVALID);
  if (!folded || !first || !topFromFirst) return new AppError(error.code, error.message, { ...details, items });
  if (error.code === 'CONFLICT' && details.reason === BASELINE_STALE && !publicLeft)
    return new AppError('VALIDATION_FAILED', first.message ?? error.message, {
      ...details,
      reason: first.reason,
      items,
    });
  if (error.code !== 'VALIDATION_FAILED') return new AppError(error.code, error.message, { ...details, items });
  return new AppError(error.code, first.message ?? error.message, { ...details, reason: first.reason, items });
}

/** 校验类错误的 details：`items` 逐条裁剪；顶层 `orgIds` / `orgId` 与头 / 明细问题同口径。其它错误原样返回。 */
export function trimError(error: unknown, viewable: Viewable, initiator = false): unknown {
  if (!(error instanceof AppError) || !error.details || typeof error.details !== 'object') return error;
  const hidden = hideUsedCode({ message: error.message, details: error.details }, viewable);
  const message = hidden.message as string;
  let details = hidden.details as Issue;
  // 整单 400 的顶层文案来自折叠后的首条问题，行裁剪前保留它的字段来源。
  const top = error instanceof WholeCheckError && Array.isArray(details.items) ? details.items[0] : details;
  if (Array.isArray(details.items)) {
    const { errors, truncated } = capIssues(trimIssues(details.items as Issue[], viewable, initiator));
    details = { ...details, items: errors, ...(truncated && { truncated }) };
  }
  if (top && hidePositionMismatch(top, viewable)) {
    const safe = { ...(details.items ? details : {}), reason: 'VALIDATION_FAILED' };
    return new AppError(error.code, HIDDEN_VALIDATION_MESSAGE, safe);
  }
  // 顶层组织 ID 随命中的字段（缺省目标组织）；带 field 的 `orgIds` 同样按该字段判，不带 field 的是头问题。
  const fields = sourceFields(details, initiator);
  if (!sees(viewable, ...fields)) details = without(details, 'orgId');
  const headIds = FIELD_KEY in details ? fields : ['approvalSubjectOrgId', 'adjustmentRange'];
  if (!sees(viewable, ...headIds)) details = without(details, 'orgIds');
  // 撞车等错误带出的员工 ID 随 transferItems.employeeId 查看权，手写行与生成行同一出口（P2-02）
  if (!sees(viewable, EMPLOYEE_FIELD)) details = without(details, 'employeeId');
  const shown = new AppError(error.code, message, without(details, FIELD_KEY));
  if (!top || !isLinkage(top)) return shown;
  // 有权的人看得到具体原因；失败审计的读者不一定有权，只记通用原因码（DEC-1576，F-804）。
  const failure: CommandFailure = {
    outcome: 'business_failed',
    errorCode: shown.code,
    reason: 'VALIDATION_FAILED',
    httpStatus: shown.status,
  };
  return Object.assign(shown, { failure });
}

/**
 * 审批引擎回调（审批人编辑 / 同意兜底、发起人重提）里的错误信封按当前操作人的披露裁剪（F-339 ②、F-427）：
 * 有审批人授权能力且带单据 ID 时，行折叠与字段裁剪都用读接口同一份节点披露（hidden-rows.ts `envelopeViewForViewer`）；
 * 否则按对象级字段查看权，未注入字段访问按看不到处理（context.ts 同口径，fail-closed）。
 * `initiator` = 发起人重提出口（F-427）：停用的新上级沿用“随目标组织查看权”的既有口径；审批人出口不传，按新上级字段判。
 */
export async function trimmedForViewer(
  tx: Tx,
  ctx: ApprovalContext,
  work: () => Promise<void>,
  adjustmentId?: string,
  initiator = false,
): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (adjustmentId && ctx.exitEditAuthorize) {
      const deps = { authorize: ctx.exitEditAuthorize, clock: () => ctx.now };
      const { envelopeViewForViewer } = await import('./hidden-rows.js');
      // 审批人出口按审批中心的节点字段 ∩ 对象字段权披露，不让 HR 查看权抢先；发起人出口保持 F-427 口径（DEC-1010）
      const view = await envelopeViewForViewer(tx, deps, ctx, adjustmentId, !initiator);
      throw trimError(foldHiddenError(error, view.hidden), view.fields, initiator);
    }
    const viewable = ctx.fields
      ? await ctx.fields.viewable(tx, ctx.userId, ORG_ADJUSTMENT_OBJECT_CODE)
      : new Set<string>();
    throw trimError(error, viewable, initiator);
  }
}
