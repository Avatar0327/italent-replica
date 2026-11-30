/**
 * 部门法人归属（F-574，DEC-1025；R2-T08 AC-OA-09 的部门归属侧）。
 * 独立于 org_versions 的只增不改版本链：一次归属变化追加一行，按开始 / 结束日期排列，不覆盖当前值。
 * 法人公司引用合同域主数据 contract_companies；本表不设写路由，写入口另派（F-602）。
 */
import { sql } from 'drizzle-orm';
import {
  check,
  date,
  foreignKey,
  index,
  integer,
  pgTable,
  timestamp,
  unique,
  uuid,
  type PgTableExtraConfigValue,
} from 'drizzle-orm/pg-core';
import { contractCompanies } from './contracts.js';
import { orgObjects } from './org.js';
import { tenants } from './tenancy.js';

export const orgLegalEntityVersions = pgTable(
  'org_legal_entity_versions',
  {
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    orgId: uuid('org_id').notNull(),
    versionNo: integer('version_no').notNull(),
    previousVersionId: uuid('previous_version_id'),
    companyId: uuid('company_id').notNull(),
    startDate: date('start_date', { mode: 'string' }).notNull(),
    stopDate: date('stop_date', { mode: 'string' }).notNull().default('9999-12-31'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique('org_legal_entity_versions_tenant_id').on(t.tenantId, t.id),
    unique('org_legal_entity_versions_tenant_org_id').on(t.tenantId, t.orgId, t.id),
    unique('org_legal_entity_versions_tenant_org_version').on(t.tenantId, t.orgId, t.versionNo),
    foreignKey({
      name: 'org_legal_entity_versions_org_fk',
      columns: [t.tenantId, t.orgId],
      foreignColumns: [orgObjects.tenantId, orgObjects.id],
    }),
    foreignKey({
      name: 'org_legal_entity_versions_previous_fk',
      columns: [t.tenantId, t.orgId, t.previousVersionId],
      foreignColumns: [t.tenantId, t.orgId, t.id],
    }),
    foreignKey({
      name: 'org_legal_entity_versions_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [contractCompanies.tenantId, contractCompanies.id],
    }),
    index('org_legal_entity_versions_as_of').on(t.tenantId, t.orgId, t.startDate, t.versionNo),
    check('org_legal_entity_versions_version_positive', sql`${t.versionNo} > 0`),
    check('org_legal_entity_versions_dates_valid', sql`${t.stopDate} >= ${t.startDate}`),
  ],
);
