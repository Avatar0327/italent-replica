import {
  and,
  asc,
  desc,
  eq,
  gte,
  lte,
  orgLegalEntityVersions,
  orgObjects,
  orgVersions,
  contractCompanies,
  type Tx,
} from '@italent/db';
import { buttonResource, legalEntityAsOf, MODULE_OBJECTS, ORG_LEGAL_ENTITY_BUTTON } from '@italent/domain';
import { recordAudit } from '../../audit/record.js';
import type { Authorizer } from '../../authorization.js';
import { auditActor } from '../../system-actor.js';
import type { TenantContext } from '../../tenant-context.js';
import { AppError } from '../../errors.js';
import { lockOrganizationSettings } from './locks.js';
import { date, invalid } from './validation.js';

export const LEGAL_ENTITY_AUDIT_TYPE = 'org-legal-entity';
const OBJECT = MODULE_OBJECTS.organization.code;

export async function maySetLegalEntity(authorize: Authorizer, ctx: TenantContext): Promise<boolean> {
  return (
    (await authorize({
      ...ctx,
      action: 'object.update',
      resource: OBJECT,
      fields: ['companyId', 'startDate'],
    })) &&
    authorize({
      ...ctx,
      action: 'object.button',
      resource: buttonResource(OBJECT, ORG_LEGAL_ENTITY_BUTTON, 'detail'),
    })
  );
}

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

const versionKey = (tenantId: string, orgId: string) =>
  and(eq(orgLegalEntityVersions.tenantId, tenantId), eq(orgLegalEntityVersions.orgId, orgId));

/** F-574 内部时点查询。用户出口须先校验 F-602 写权限与组织范围。 */
export async function legalEntityOf(
  tx: Tx,
  tenantId: string,
  orgId: string,
  asOf: string,
): Promise<LegalEntityAttribution | null> {
  return (await readLegalEntityAt(tx, tenantId, orgId, asOf)).attribution;
}

export async function readLegalEntityAt(tx: Tx, tenantId: string, orgId: string, asOf: string) {
  date(asOf, 'asOf');
  // 回查的 revision 是归属链最新版本号，与查询日的归属取自同一次读取。
  const rows = await tx
    .select()
    .from(orgLegalEntityVersions)
    .where(versionKey(tenantId, orgId))
    .orderBy(desc(orgLegalEntityVersions.versionNo));
  const revision = rows[0]?.versionNo ?? 0;
  const hit = legalEntityAsOf(rows, asOf);
  if (!hit) return { revision, attribution: null };
  const { id: versionId, versionNo, companyId, startDate, stopDate } = hit;
  return { revision, attribution: { versionId, versionNo, companyId, startDate, stopDate } };
}

export async function requireLegalEntityDepartment(tx: Tx, tenantId: string, orgId: string) {
  const [org] = await tx
    .select({ id: orgObjects.id })
    .from(orgObjects)
    .where(and(eq(orgObjects.tenantId, tenantId), eq(orgObjects.id, orgId)));
  if (!org || orgId === tenantId) throw new AppError('NOT_FOUND', '组织不存在');
}

async function latestVersion(tx: Tx, tenantId: string, orgId: string) {
  const [previous] = await tx
    .select({ id: orgLegalEntityVersions.id, versionNo: orgLegalEntityVersions.versionNo })
    .from(orgLegalEntityVersions)
    .where(versionKey(tenantId, orgId))
    .orderBy(desc(orgLegalEntityVersions.versionNo))
    .limit(1);
  return previous;
}

/** 追加一版部门法人归属：版本号接上一版，previous 指向上一版；取租户组织锁以串行化同租户的版本号分配。 */
export async function appendLegalEntityVersion(
  tx: Tx,
  tenantId: string,
  input: LegalEntityVersionInput,
): Promise<{ versionId: string; versionNo: number }> {
  const stopDate = input.stopDate ?? OPEN_END;
  // 复用组织模块的业务日期校验（下限 0001-01-01）：年零日期在读写两侧都是 VALIDATION_FAILED
  date(input.startDate, 'startDate');
  date(stopDate, 'stopDate');
  if (stopDate < input.startDate) throw invalid('stopDate', '结束日期不能早于开始日期');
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
  return insertVersion(tx, tenantId, input, await latestVersion(tx, tenantId, input.orgId));
}

async function insertVersion(
  tx: Tx,
  tenantId: string,
  input: LegalEntityVersionInput,
  previous: Awaited<ReturnType<typeof latestVersion>>,
) {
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
      stopDate: input.stopDate ?? OPEN_END,
    })
    .returning({ id: orgLegalEntityVersions.id });
  return { versionId: created!.id, versionNo };
}

/** F-602 命令入口：组织设置锁把生效日、启用状态及归属链 revision 的校验和写入串在一起。 */
export async function setLegalEntityVersion(
  tx: Tx,
  ctx: TenantContext & { expectedRevision: number; commandId: string; now: Date },
  input: Omit<LegalEntityVersionInput, 'stopDate'>,
) {
  const { tenantId, expectedRevision } = ctx;
  const { orgId, companyId, startDate } = input;
  date(startDate, 'startDate');
  await lockOrganizationSettings(tx, tenantId);
  await requireLegalEntityDepartment(tx, tenantId, orgId);
  const previous = await latestVersion(tx, tenantId, orgId);
  const actual = previous?.versionNo ?? 0;
  if (actual !== expectedRevision) {
    throw new AppError('REVISION_CONFLICT', '部门法人归属已被他人修改，请刷新后显式重提', {
      expected: expectedRevision,
      actual,
    });
  }
  await assertActiveDepartment(tx, tenantId, orgId, startDate);
  await assertAvailableCompany(tx, tenantId, companyId);
  await assertAppendDate(tx, tenantId, orgId, startDate);
  const before = await legalEntityOf(tx, tenantId, orgId, startDate);
  const created = await insertVersion(tx, tenantId, input, previous);
  await recordAudit(tx, {
    tenantId,
    actorUserId: auditActor(ctx.userId),
    action: 'org.legal-entity.append',
    objectType: LEGAL_ENTITY_AUDIT_TYPE,
    objectId: orgId,
    scope: { orgId },
    before: before && { companyId: before.companyId, startDate: before.startDate, stopDate: before.stopDate },
    after: { companyId, startDate, stopDate: OPEN_END },
    commandId: ctx.commandId,
    occurredAt: ctx.now,
  });
  return { revision: created.versionNo };
}

async function assertActiveDepartment(tx: Tx, tenantId: string, orgId: string, startDate: string) {
  const [version] = await tx
    .select({ enabled: orgVersions.enabled, stopDate: orgVersions.stopDate })
    .from(orgVersions)
    .where(and(eq(orgVersions.tenantId, tenantId), eq(orgVersions.orgId, orgId), lte(orgVersions.startDate, startDate)))
    .orderBy(desc(orgVersions.startDate), desc(orgVersions.versionNo))
    .limit(1);
  if (!version?.enabled || version.stopDate < startDate)
    throw new AppError('VALIDATION_FAILED', '部门在生效日尚未启用、已停用或已失效', {
      reason: 'ORG_LEGAL_ENTITY_DEPARTMENT_INACTIVE',
    });
}

async function assertAvailableCompany(tx: Tx, tenantId: string, companyId: string) {
  // 与停用法人并发时，由主数据行锁确定先后。
  const [company] = await tx
    .select({ id: contractCompanies.id })
    .from(contractCompanies)
    .where(
      and(
        eq(contractCompanies.tenantId, tenantId),
        eq(contractCompanies.id, companyId),
        eq(contractCompanies.enabled, true),
      ),
    )
    .for('share');
  if (!company)
    throw new AppError('VALIDATION_FAILED', '法人公司不存在或已停用', {
      field: 'companyId',
      reason: 'ORG_LEGAL_ENTITY_COMPANY_UNAVAILABLE',
    });
}

async function assertAppendDate(tx: Tx, tenantId: string, orgId: string, startDate: string) {
  const [scheduled] = await tx
    .select({ startDate: orgLegalEntityVersions.startDate })
    .from(orgLegalEntityVersions)
    .where(and(versionKey(tenantId, orgId), gte(orgLegalEntityVersions.startDate, startDate)))
    .orderBy(asc(orgLegalEntityVersions.startDate))
    .limit(1);
  if (scheduled?.startDate === startDate)
    throw new AppError('CONFLICT', '该生效日已有部门法人归属版本', { reason: 'ORG_LEGAL_ENTITY_DATE_CONFLICT' });
  if (scheduled) throw new AppError('ORG_FUTURE_VERSION_EXISTS', '部门法人归属已有后续版本');
}
