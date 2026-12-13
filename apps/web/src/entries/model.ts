import dayjs from 'dayjs';
import { EMPLOYEE_STATUS, ENTRY_STATUS } from '@italent/domain';
import { ApiError, type ApiClient, type Command, type PageResult } from '../foundation/client.js';
import { messages as kernel } from '../foundation/forms/messages.js';
import { projectFields, isBlank, type Values } from '../foundation/forms/values.js';
import type { EntryViewItem } from '../../../api/src/modules/employment/entry-views.js';
export type Row = Partial<EntryViewItem> & { id: string; probation?: boolean | null };
export type View = 'all' | 'today' | 'cancelled' | 'hired';
export const base = '/api/tenant/employment';
export const collection = `${base}/pending-entries`;
export const object = 'TenantBase.EmploymentRecord';
export function pendingBody({ effectiveDate, loginEmail, probation, departmentId, employType }: Values) {
  return {
    kind: 'hire',
    mode: 'direct',
    pendingEntry: true,
    effectiveDate,
    ...(loginEmail ? { loginEmail } : {}),
    ...(typeof probation === 'boolean' ? { probation } : {}),
    fields: { departmentId, employType },
  };
}
// DEC-548 / F-192b 仅接已验证的新增入职分支；状态被裁剪时不据此推断状态，最终仍由后端校验。
export const cancelAvailable = (row: Values) =>
  row.kind === 'hire' &&
  row.entryStatus !== ENTRY_STATUS.cancelled &&
  (row.employeeStatus === undefined || row.employeeStatus === EMPLOYEE_STATUS.pendingEntry);
export const contractObject = 'TenantBase.EmploymentContract';
export const contractFields = ['companyId', 'typeId', 'termType', 'termMonths', 'endDate'];
export const editable = ['probation', 'probationMonths', 'probationEndDate', ...contractFields];
export const endOfTerm = (date: string, months: number) =>
  dayjs(date).add(months, 'month').subtract(1, 'day').format('YYYY-MM-DD');
export const hasContract = (values: Values) => contractFields.some((field) => !isBlank(values[field]));
/** 合同区有任一值才校验：公司 / 类型 / 期限类型必填，固定期限再要终止日期；全空不校验（EN-R10，F-434）。 */
export const contractRequired = (name: string, values: Values) =>
  hasContract(values) &&
  (['companyId', 'typeId', 'termType'].includes(name) || (name === 'endDate' && values.termType === 'fixed'));
/** date 为空 = 没有入职日期查看权（F-424）：不推导、不提交由它得来的试用开始日。 */
export function completeBody(values: Values, date: string | undefined, fields: readonly string[]) {
  const selected = projectFields(
    values,
    fields.filter((field) => contractFields.includes(field)),
  );
  const contract = Object.fromEntries(Object.entries(selected).filter(([, value]) => !isBlank(value)));
  if (values.probation === true && fields.includes('probationEndDate') && fields.includes('probationStartDate')) {
    if (date) contract.probationStartDate = date;
    if (date || !isBlank(values.probationEndDate)) contract.probationEndDate = values.probationEndDate;
  }
  return { probation: values.probation, ...(hasContract(selected) ? { contract } : {}) };
}
/** 保留服务端 message；共享客户端按其他模块要求保留了通用 403 文案，本模块按派发原样展示。 */
export async function request<T>(api: ApiClient, path: string, options?: Parameters<ApiClient['request']>[1]) {
  try {
    return await api.request<T>(path, options);
  } catch (error) {
    if (error instanceof ApiError && error.serverMessage) error.message = error.serverMessage;
    throw error;
  }
}
export async function readEntry(api: ApiClient, row: Row, fresh = false): Promise<Values> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const [business, record, employee] = await Promise.all([
      request<Values>(api, `${base}/businesses/${row.id}`),
      request<Values>(api, `${base}/records/${row.id}`),
      request<Values>(api, `${base}/employees/${row.employeeId}`),
    ]);
    if (!fresh && row.revision === business.revision && record.revision === business.revision)
      return {
        ...business,
        ...(record.fields as Values),
        name: employee.name,
        code: employee.code,
        probation: row.probation ?? null,
        cancelRemark: row.cancelRemark ?? null,
        // F-423：北森入职表单从待入职合同预填「法人公司」（34 补充 F-434）；与 probation 同取自同版本的列表行
        companyId: row.contractCompanyId ?? null,
      };
    // 列表与详情必须属于同一版本；更新列表后整条重读，不能把新 revision 配给旧值。
    row = await latestEntry(api, business);
    fresh = false;
  }
  throw new Error(kernel.unknown);
}
// F-188 只在四视图列表返回 probation；冲突重读不能拿旧行补成“最新值”。按服务端分页定位原单。
async function latestEntry(api: ApiClient, business: Values) {
  // 状态可能被字段权限裁剪；按原 ID 遍历互补视图，不能把缺失状态当成已入职。
  for (const view of ['all', 'cancelled', 'hired']) {
    for (let page = 1; ; page++) {
      const result = await request<PageResult<Row>>(api, `${collection}?view=${view}&page=${page}&pageSize=100`);
      const current = result.items.find((item) => item.id === business.id);
      if (current) {
        if (current.revision !== business.revision) throw new Error(kernel.unknown);
        return current;
      }
      if (result.items.length < 100) break;
    }
  }
  throw new Error(kernel.unknown);
}
export function receipt(value: unknown, row: Row, command: Command, action: string): Values {
  const result = value as Values | null;
  const valid = result && typeof result.id === 'string' && result.id && Number.isSafeInteger(result.revision);
  const identity = ['postpone', 'replace'].includes(action) ? result?.id !== row.id : result?.id === row.id;
  const revision = ['postpone', 'replace'].includes(action)
    ? Number(result?.revision) >= 1
    : Number(result?.revision) > Number(command.revision);
  if (!valid || !identity || !revision || result.employeeId !== row.employeeId) throw new Error(kernel.unknown);
  return result;
}
export function emailText(value: unknown): string {
  const result = value as Values | null;
  const rule = typeof result?.ruleId === 'string' && typeof result?.ruleName === 'string';
  if (result?.status === 'generated' && typeof result.email === 'string' && rule)
    return `${result.email}（${result.ruleName}）`;
  if (result?.status === 'no_rule') return 'no_rule';
  if (result?.status === 'skipped' && result.reason === 'REHIRE_NOT_GENERATED') return result.reason;
  if (result?.status === 'failed' && rule && ['PREFIX_EMPTY', 'PREFIX_ILLEGAL'].includes(String(result.reason)))
    return String(result.reason);
  throw new Error(kernel.unknown);
}
