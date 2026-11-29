import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { orgObjects } from './org.js';
import { tenantMemberships, tenants } from './tenancy.js';

/** 码用途（R2-T01 §5.1）：采集通用码与扫码添加码互相隔离，各自只能换取本用途的说明。 */
export const onboardingCodePurposes = ['collection_shared', 'add_pending'] as const;
export type OnboardingCodePurpose = (typeof onboardingCodePurposes)[number];
/** 可复制码材料的密文（AES-256-GCM），库里没有明文，也没有链接。 */
export type SealedCodeMaterial = { v: 1; kid: string; iv: string; tag: string; data: string };

const tenant = () =>
  uuid('tenant_id')
    .notNull()
    .references(() => tenants.id);
const memberFk = (name: string, columns: [AnyPgColumn, AnyPgColumn]) =>
  foreignKey({
    name,
    columns,
    foreignColumns: [tenantMemberships.tenantId, tenantMemberships.userId],
  });

/** 扫码添加方案（A44）：只保存目标组织与白名单字段；候选人提交的值不能覆盖这里的可信默认。 */
export const onboardingAddSchemes = pgTable(
  'onboarding_add_schemes',
  {
    tenantId: tenant(),
    id: uuid('id').defaultRandom().primaryKey(),
    revision: integer('revision').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: uuid('created_by'),
    updatedBy: uuid('updated_by'),
    name: text('name').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    archived: boolean('archived').notNull().default(false),
    validityDays: integer('validity_days').notNull().default(30),
    orgId: uuid('org_id').notNull(),
  },
  (t) => [
    unique('onboarding_add_schemes_tenant_id').on(t.tenantId, t.id),
    memberFk('onboarding_add_schemes_created_by_fk', [t.tenantId, t.createdBy]),
    memberFk('onboarding_add_schemes_updated_by_fk', [t.tenantId, t.updatedBy]),
    foreignKey({
      name: 'onboarding_add_schemes_org_fk',
      columns: [t.tenantId, t.orgId],
      foreignColumns: [orgObjects.tenantId, orgObjects.id],
    }),
    uniqueIndex('onboarding_add_scheme_name')
      .on(t.tenantId, t.name)
      .where(sql`NOT ${t.archived}`),
    index('onboarding_add_scheme_org').on(t.tenantId, t.orgId, t.id),
    check('onboarding_add_scheme_revision', sql`${t.revision} > 0`),
    check('onboarding_add_scheme_validity', sql`${t.validityDays} BETWEEN 1 AND 365`),
    check('onboarding_add_scheme_archive', sql`NOT ${t.archived} OR NOT ${t.enabled}`),
  ],
);

export const onboardingAddSchemeFields = pgTable(
  'onboarding_add_scheme_fields',
  {
    tenantId: tenant(),
    schemeId: uuid('scheme_id').notNull(),
    code: text('code').notNull(),
    required: boolean('required').notNull(),
    position: integer('position').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.schemeId, t.code] }),
    foreignKey({
      name: 'onboarding_add_scheme_field_scheme_fk',
      columns: [t.tenantId, t.schemeId],
      foreignColumns: [onboardingAddSchemes.tenantId, onboardingAddSchemes.id],
    }),
    check('onboarding_add_scheme_field_position', sql`${t.position} >= 0`),
  ],
);

/**
 * 公共二维码（A27 / A29）。一行是一个已签发的码；重置 = 撤销旧行并以 version_no + 1 新增一行，
 * 旧行指向 previous_id，形成版本链。令牌只存摘要；可复制的码材料加密存放，只由受控预览读取。
 */
export const onboardingPublicCodes = pgTable(
  'onboarding_public_codes',
  {
    tenantId: tenant(),
    id: uuid('id').defaultRandom().primaryKey(),
    revision: integer('revision').notNull().default(1),
    purpose: text('purpose', { enum: onboardingCodePurposes }).notNull(),
    schemeId: uuid('scheme_id'),
    versionNo: integer('version_no').notNull().default(1),
    previousId: uuid('previous_id'),
    publicId: text('public_id').notNull(),
    secretDigest: text('secret_digest').notNull(),
    sealed: jsonb('sealed').$type<SealedCodeMaterial>().notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    issuedBy: uuid('issued_by').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: uuid('revoked_by'),
  },
  (t) => [
    unique('onboarding_public_codes_tenant_id').on(t.tenantId, t.id),
    unique('onboarding_public_code_public_id').on(t.tenantId, t.publicId),
    unique('onboarding_public_code_digest').on(t.tenantId, t.secretDigest),
    memberFk('onboarding_public_codes_issued_by_fk', [t.tenantId, t.issuedBy]),
    memberFk('onboarding_public_codes_revoked_by_fk', [t.tenantId, t.revokedBy]),
    foreignKey({
      name: 'onboarding_public_code_scheme_fk',
      columns: [t.tenantId, t.schemeId],
      foreignColumns: [onboardingAddSchemes.tenantId, onboardingAddSchemes.id],
    }),
    foreignKey({
      name: 'onboarding_public_code_previous_fk',
      columns: [t.tenantId, t.previousId],
      foreignColumns: [t.tenantId, t.id],
    }),
    // 每租户至多一个在用采集码、每方案至多一个在用添加码；过期码靠签发时顺手撤销让位。
    uniqueIndex('onboarding_public_code_collection_active')
      .on(t.tenantId)
      .where(sql`${t.purpose} = 'collection_shared' AND ${t.revokedAt} IS NULL`),
    uniqueIndex('onboarding_public_code_add_active')
      .on(t.tenantId, t.schemeId)
      .where(sql`${t.purpose} = 'add_pending' AND ${t.revokedAt} IS NULL`),
    index('onboarding_public_code_list').on(t.tenantId, t.purpose, t.issuedAt, t.id),
    check('onboarding_public_code_revision', sql`${t.revision} > 0 AND ${t.versionNo} > 0`),
    // 采集码长期有效且不绑方案；添加码必须绑方案并带有效期。
    check(
      'onboarding_public_code_purpose',
      sql`(${t.purpose} = 'collection_shared' AND ${t.schemeId} IS NULL AND ${t.expiresAt} IS NULL)
        OR (${t.purpose} = 'add_pending' AND ${t.schemeId} IS NOT NULL AND ${t.expiresAt} IS NOT NULL
          AND ${t.expiresAt} > ${t.issuedAt})`,
    ),
    check('onboarding_public_code_revoked', sql`${t.revokedBy} IS NULL OR ${t.revokedAt} IS NOT NULL`),
  ],
);
