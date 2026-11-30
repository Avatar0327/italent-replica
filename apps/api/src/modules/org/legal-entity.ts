/**
 * 部门法人归属服务（F-574，DEC-1025；R2-T08 AC-OA-09 部门归属侧）。
 * 读：legalEntityOf 按生效日取部门的法人公司，取值规则在领域纯函数 legalEntityAsOf。
 * 写：appendLegalEntityVersion 只追加版本，是内部服务原语——本单不加写路由、不加授权编码，
 * 授权、命令台账与字段级变更日志由写入口承担（F-602，权限类，待本单合入后另派）。
 */
import { and, desc, eq, orgLegalEntityVersions, orgObjects, contractCompanies, type Tx } from '@italent/db';
import { legalEntityAsOf } from '@italent/domain';
import { AppError } from '../../errors.js';
import { lockOrganizationSettings } from './locks.js';

export interface LegalEntityAttribution {
  readonly versionId: string;
  readonly versionNo: number;
  readonly companyId: string;
  readonly startDate: string;
  readonly stopDate: string;
}

export interface LegalEntityVersionInput {
  readonly orgId: string;
  readonly companyId: string;
  readonly startDate: string;
  /** 缺省 9999-12-31（长期有效）。 */
  readonly stopDate?: string;
}

const OPEN_END = '9999-12-31';

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function assertDate(value: string, label: string): void {
  if (!isIsoDate(value)) throw new AppError('VALIDATION_FAILED', `${label}不是有效日期`, { field: label });
}

/** 部门在 asOf 当天归属的法人公司；无版本、未开始或已结束 → null，不兜底。 */
export async function legalEntityOf(
  tx: Tx,
  tenantId: string,
  orgId: string,
  asOf: string,
): Promise<LegalEntityAttribution | null> {
  assertDate(asOf, '查询日期');
  const rows = await tx
    .select()
    .from(orgLegalEntityVersions)
    .where(and(eq(orgLegalEntityVersions.tenantId, tenantId), eq(orgLegalEntityVersions.orgId, orgId)));
  const hit = legalEntityAsOf(rows, asOf);
  if (!hit) return null;
  const { id: versionId, versionNo, companyId, startDate, stopDate } = hit;
  return { versionId, versionNo, companyId, startDate, stopDate };
}

/** 追加一版部门法人归属：版本号接上一版，previous 指向上一版；取租户组织锁以串行化同租户的版本号分配。 */
export async function appendLegalEntityVersion(
  tx: Tx,
  tenantId: string,
  input: LegalEntityVersionInput,
): Promise<{ versionId: string; versionNo: number }> {
  const stopDate = input.stopDate ?? OPEN_END;
  assertDate(input.startDate, '开始日期');
  assertDate(stopDate, '结束日期');
  if (stopDate < input.startDate) throw new AppError('VALIDATION_FAILED', '结束日期不能早于开始日期');
  await lockOrganizationSettings(tx, tenantId);
  const [org] = await tx
    .select({ id: orgObjects.id })
    .from(orgObjects)
    .where(and(eq(orgObjects.tenantId, tenantId), eq(orgObjects.id, input.orgId)));
  if (!org) throw new AppError('NOT_FOUND', '组织不存在');
  const [company] = await tx
    .select({ id: contractCompanies.id })
    .from(contractCompanies)
    .where(and(eq(contractCompanies.tenantId, tenantId), eq(contractCompanies.id, input.companyId)));
  if (!company) throw new AppError('VALIDATION_FAILED', '法人公司不存在', { field: 'companyId' });
  const [previous] = await tx
    .select({ id: orgLegalEntityVersions.id, versionNo: orgLegalEntityVersions.versionNo })
    .from(orgLegalEntityVersions)
    .where(and(eq(orgLegalEntityVersions.tenantId, tenantId), eq(orgLegalEntityVersions.orgId, input.orgId)))
    .orderBy(desc(orgLegalEntityVersions.versionNo))
    .limit(1);
  const versionNo = (previous?.versionNo ?? 0) + 1;
  const [created] = await tx
    .insert(orgLegalEntityVersions)
    .values({
      tenantId,
      orgId: input.orgId,
      versionNo,
      previousVersionId: previous?.id ?? null,
      companyId: input.companyId,
      startDate: input.startDate,
      stopDate,
    })
    .returning({ id: orgLegalEntityVersions.id });
  return { versionId: created!.id, versionNo };
}
