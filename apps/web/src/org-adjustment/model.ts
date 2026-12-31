import { messages } from '../foundation/forms/messages.js';
import type { TransferCatalog } from '../transfer/types.js';
import type { Values } from '../foundation/forms/values.js';
import type { text } from './messages.js';
import {
  ORG_ADJUSTMENT_APPROVAL_STATUS,
  ORG_ADJUSTMENT_STATUS_FILTERS,
  ORG_ITEM_ENTRY_BUTTONS,
  type OrgItemEntry,
} from '@italent/domain';
import type { PageRequest } from '../foundation/client.js';

export const collection = '/api/tenant/org-adjustment/adjustments';
export const path = '/org/adjustments';
export const approvalPath = '/approval/org-adjustment';
export const missing = '--';

export interface RangeOrg {
  orgId: string;
  label: string | null;
  name: string | null;
}
export interface Head {
  id: string;
  code?: string;
  subject?: string;
  effectiveDate?: string;
  approvalSubjectOrgId?: string;
  approvalSubjectOrgName?: string | null;
  adjustmentRange?: RangeOrg[];
  approvalStatus?: number;
  approvalStatusLabel?: string;
  executionStatusLabel?: string;
  executionNote?: string | null;
  createdBy?: string;
  createdByName?: string | null;
  createdAt?: string;
  content?: string | null;
}
export interface Detail extends Head {
  revision: number;
  approvalInstanceId: string | null;
  contentView: { mode: string };
  sections: Partial<Record<'org' | 'position' | 'transfer', { count: number; hiddenRowCount: number }>>;
}
export interface Trial {
  months: number;
  startDate: string | null;
}
export interface OrgItem {
  id: string;
  withEstablishment?: boolean;
  dutyTransfer?: Values | null;
  trial?: Trial | null;
  adjustSalary?: boolean;
  contractChange?: Values | null;
  linkageStatus?:
    | { status: 'pending' }
    | { status: 'executed'; failedItemCount: number }
    | { status: 'failed'; reason: string | null };
  employeeId?: string;
  departmentItemId?: string | null;
  generatedByItemId?: string | null;
  generatedReason?: string | null;
  baseRecordId?: string | null;
  positionItemId?: string | null;
  postId?: string | null;
  reasonCode?: string | null;
  transferTypeCode?: string;
  baseVersionId?: string | null;
  orgId?: string | { itemRef: string } | null;
  adjustType?: number;
  isStaged?: boolean;
  targetOrgId?: string | null;
  name?: string | null;
  code?: string | null;
  shortName?: string | null;
  targetOrgName?: string | null;
  originalParentOrgName?: string | null;
  parentOrgName?: string | null;
  personInChargeId?: string | null;
  hrbpId?: string | null;
  transferOldHeadSubordinates?: boolean | null;
  adjustNewHeadManager?: boolean | null;
  newHeadManagerId?: string | null;
  batchTransfer?: boolean;
  parentOrgId?: string | null;
  parentItemId?: string | null;
  transferToOrgId?: string | null;
  transferToItemId?: string | null;
  transferToOrgName?: string | null;
  stagedLabel?: string | null;
  executionResultLabel?: string | null;
  executionMessage?: string | null;
  executionReason?: string | null;
  employmentFailures?: { employeeId: string; employeeName: string; message: string }[];
  employmentFailureHiddenCount?: number;
}
export interface PreviewNode {
  orgId?: string | null;
  itemId?: string | null;
  key: string;
  name: string | null;
  personInChargeName: string | null;
  establishment: number | null;
  positionDelta?: number;
  establishmentDelta?: number;
  mark: 'added' | 'changed' | 'deactivated' | null;
  masked: string[];
  children: PreviewNode[];
}
export interface ExportFile {
  svg: string;
  fileName: string;
}

export const filters = {
  approvalSubjectOrgId: 'approvalSubjectOrgId',
  effectiveFrom: 'effectiveDate',
  effectiveTo: 'effectiveDate',
  approvalStatus: 'approvalStatus',
} as const;
type Filter = keyof typeof filters;
export const statusOptions = ORG_ADJUSTMENT_STATUS_FILTERS.map(({ code, label }) => ({ value: code, label }));

export function listPath(
  page: PageRequest,
  values: Partial<Record<Filter, string>>,
  visible: (field: string) => boolean,
) {
  const params = new URLSearchParams({ page: String(page.page), pageSize: String(page.pageSize) });
  for (const key of Object.keys(filters) as Filter[]) {
    const value = values[key];
    if (value && visible(filters[key])) params.set(key, value);
  }
  return `${collection}?${params}`;
}
export const detailPath = (id: string) => `${collection}/${encodeURIComponent(id)}`;
export const exportPath = (id: string, after: boolean) => `${detailPath(id)}/preview/export?after=${after}`;
export const display = <T extends string | number>(value: T | null | undefined) =>
  value === '' ? missing : (value ?? missing);
export const rangeLabel = (range?: RangeOrg[]) => range?.map(({ label }) => display(label)).join('、') || missing;

export function editableOrder(row: Head, userId?: string) {
  const { staged, rejected } = ORG_ADJUSTMENT_APPROVAL_STATUS;
  return !!userId && row.createdBy === userId && (row.approvalStatus === staged || row.approvalStatus === rejected);
}
export function previewRows(nodes: readonly PreviewNode[], after: boolean): PreviewNode[] {
  return nodes.flatMap((node) => {
    if (after && node.mark === 'deactivated') return [];
    return [
      {
        ...node,
        name: node.masked.includes('name') ? null : node.name,
        mark: after ? null : node.mark,
        children: previewRows(node.children, after),
      },
    ];
  });
}
export const downloadName = (name: string, format: 'png' | 'svg') =>
  `${Array.from(name, (char) => (char.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(char) ? '＿' : char)).join(
    '',
  )}.${format}`;

export type Entry = keyof typeof text.createOrg | 'detail.create';
export type OrgEntry = OrgItemEntry;
const refOf = (node: PreviewNode) => (node.orgId ? { orgId: node.orgId } : { itemId: node.itemId });
export function orgBody(entry: OrgEntry, node: PreviewNode, values: Values) {
  const { adjustType } = ORG_ITEM_ENTRY_BUTTONS[entry];
  if (adjustType !== 1) return { ...values, entry, adjustType, targetOrgId: node.orgId };
  return { ...values, entry, adjustType: 1, [entry === 'editor.peer' ? 'siblingOf' : 'parent']: refOf(node) };
}
/** 上级 / 转移组织在表单里存预览节点 key（= 组织 ID 或本单行 ID），提交时换成引用；PATCH 时清空发 null。 */
const REFS: Partial<Record<string, string>> = { parentKey: 'parent', transferKey: 'transferTo' };
export const headLinks = ['transferOldHeadSubordinates', 'adjustNewHeadManager', 'newHeadManagerId'] as const;
export function itemBody(
  values: Values,
  nodes: readonly PreviewNode[],
  patch: boolean,
  writable: readonly string[] = headLinks,
) {
  const body: Values = {};
  for (const [key, value] of Object.entries(values)) {
    const blank = value === '' || value === null || value === undefined;
    const node = nodes.find((n) => n.key === value);
    if (!blank || patch) body[REFS[key] ?? key] = blank ? null : REFS[key] ? node && refOf(node) : value;
  }
  // 路由 5 按键验权，清空时补齐可写的原空值，跳过可见且为空的只读字段。
  if (patch && body.personInChargeId === null) {
    for (const key of headLinks) if (writable.includes(key)) body[key] = null;
  }
  return body;
}
export const noParent = 'none';
export function positionBody(values: Values, nodes: PreviewNode[], adjustType?: number): Values {
  const { orgId, ...body } = itemBody(values, nodes, false);
  if (body.parentPositionId === noParent) body.parentPositionId = null;
  const org = nodes.find((node) => node.key === orgId);
  const reference = org && !org.orgId ? { orgItemId: org.itemId } : orgId !== undefined && { orgId };
  return { ...body, ...reference, ...(adjustType !== undefined && { adjustType }) };
}
// R2-T08 §8.4：分批转移只改目标与上级，职位由服务端按实际部门变化重算。
export const retargetFields = ['departmentId', 'directManagerId', 'dottedManagerId'];
export function isDeactivationTransfer(item?: OrgItem | Values) {
  return !!item?.generatedByItemId && item.generatedReason === 'deactivation_transfer';
}
export const linkageInputs = ['withEstablishment', 'trial', 'adjustSalary'];
/** 读回的合同变更是平铺的，自定义字段键带 `custom:` 前缀。null 和 false 也是变更内容，原样还原。 */
function contractInput({ targetId, ...entries }: Values) {
  const prefix = 'custom:';
  const fields: Values = {};
  const customFields: Values = {};
  for (const [key, value] of Object.entries(entries)) {
    if (key.startsWith(prefix)) customFields[key.slice(prefix.length)] = value;
    else fields[key] = value;
  }
  return { targetId, fields: Object.keys(customFields).length ? { ...fields, customFields } : fields };
}
/** DEC-1609：服务端整份替换补齐项，没改的几项按最新基线原样带回。全部清空时为空对象。 */
function linkageBody({ dutyTransfer, trial, adjustSalary, contractChange }: Partial<OrgItem>): Values {
  const onTrial = trial && { months: trial.months, ...(trial.startDate && { startDate: trial.startDate }) };
  return {
    ...(dutyTransfer && { dutyTransfer }),
    ...(onTrial && { onTrial }),
    ...(adjustSalary && { adjustSalary }),
    ...(contractChange && { contract: contractInput(contractChange) }),
  };
}
export function transferBody(values: Values, nodes: PreviewNode[], catalog: TransferCatalog, base?: Values): Values {
  const generated = isDeactivationTransfer(base);
  const changes = generated
    ? Object.fromEntries(Object.entries(values).filter(([key]) => retargetFields.includes(key)))
    : values;
  const { departmentId, trial, adjustSalary, ...body } = itemBody(changes, nodes, !!base);
  // 编辑时键在即有改动，清空最后一项也要提交。新增没填则不带。
  if (base ? trial !== undefined || adjustSalary !== undefined : trial || adjustSalary)
    body.linkage = linkageBody({ ...base, ...changes });
  if (!base || departmentId !== undefined) {
    const department = nodes.find((node) => node.key === departmentId);
    if (!department) throw new Error(messages.failedRead);
    body.department = refOf(department);
    // DEC-1575：只清除已披露的旧职位。被裁剪时不推测原值，由服务端校验归属（F-795）。
    if (!generated && (base?.positionId || base?.positionItemId) && !body.positionId && !body.positionItemId)
      body.positionId = null;
  }
  if (!base || body.transferTypeCode !== undefined) {
    const type = catalog.types.find((entry) => entry.code === body.transferTypeCode);
    if (!type) throw new Error(messages.failedRead);
    body.formId = type.formId;
    if (base?.reasonCode && !('reasonCode' in body)) {
      const reason = catalog.reasons.find((entry) => entry.code === base.reasonCode);
      if (reason?.transferTypeCode !== null && reason?.transferTypeCode !== type.code) body.reasonCode = null;
    }
  }
  // 两个职位键在服务端成对覆盖，换引用时不附带旧键的 null。
  if (body.positionItemId) delete body.positionId;
  else if ('positionId' in body) delete body.positionItemId;
  // 未选择继承表单，只有显式清空才发 null。
  if (body.dottedManagerId === 'clear') body.dottedManagerId = null;
  return body;
}
export function itemValues(item: OrgItem, section: 'org' | 'position' | 'transfer' = 'org'): Values {
  if (section === 'transfer')
    return item.departmentItemId ? { ...item, departmentId: item.departmentItemId } : { ...item };
  if (section === 'position') {
    const org = item.orgId;
    return org && typeof org === 'object' ? { ...item, orgId: org.itemRef } : { ...item };
  }
  const { parentOrgId, parentItemId, transferToOrgId, transferToItemId, ...rest } = item;
  return { ...rest, parentKey: parentOrgId ?? parentItemId, transferKey: transferToOrgId ?? transferToItemId };
}
/** 路由 5 回执的 items[0] 就是被编辑行：PATCH 时传 itemId 核对，错行按回执无效（结果未知）处理。 */
export function orgReceipt(raw: unknown, id: string, revision: number | undefined, itemId?: string, entry?: string) {
  const result = raw as { adjustmentId?: string; revision?: number; items?: { id: string }[] } | null;
  if (
    result?.adjustmentId !== id ||
    revision === undefined ||
    !Number.isSafeInteger(result.revision) ||
    result.revision !== revision + 1 ||
    !Array.isArray(result?.items) ||
    (entry !== 'rebaseAll' && !result.items.length) ||
    result.items.some((item) => typeof item?.id !== 'string' || !item.id) ||
    (itemId !== undefined &&
      (entry === 'delete' ? !result.items.some((item) => item.id === itemId) : result.items[0]?.id !== itemId))
  )
    throw new Error(messages.invalidReceipt);
  return { id };
}
