import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { onboardingAddSchemes, onboardingPublicCodes } from './onboarding-codes.js';

const contactBinding = () => ({
  tenantId: uuid('tenant_id').notNull(),
  schemeId: uuid('scheme_id').notNull(),
  fingerprint: text('fingerprint').notNull(),
});
const credential = () => ({
  ...contactBinding(),
  codeId: uuid('code_id').notNull(),
  generation: integer('generation').notNull(),
  digest: text('digest').notNull(),
  policyVersion: text('policy_version').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const onboardingAddChallenges = pgTable(
  'onboarding_add_challenges',
  {
    ...credential(),
    proofDigest: text('proof_digest').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    delivery: text('delivery', { enum: ['unknown', 'sent', 'failed'] }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.digest] }),
    foreignKey({
      name: 'onboarding_add_challenge_code_fk',
      columns: [table.tenantId, table.codeId],
      foreignColumns: [onboardingPublicCodes.tenantId, onboardingPublicCodes.id],
    }),
    foreignKey({
      name: 'onboarding_add_challenge_scheme_fk',
      columns: [table.tenantId, table.schemeId],
      foreignColumns: [onboardingAddSchemes.tenantId, onboardingAddSchemes.id],
    }),
    check('onboarding_add_challenge_delivery', sql`${table.delivery} IN ('unknown','sent','failed')`),
    index('onboarding_add_challenge_tenant_window').on(table.tenantId, table.issuedAt),
    index('onboarding_add_challenge_channel_window').on(
      table.tenantId,
      table.schemeId,
      table.fingerprint,
      table.issuedAt,
    ),
  ],
);

export const onboardingAddAuthAttempts = pgTable(
  'onboarding_add_auth_attempts',
  {
    ...contactBinding(),
    failures: integer('failures').notNull(),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.schemeId, table.fingerprint] }),
    foreignKey({
      name: 'onboarding_add_auth_attempt_scheme_fk',
      columns: [table.tenantId, table.schemeId],
      foreignColumns: [onboardingAddSchemes.tenantId, onboardingAddSchemes.id],
    }),
    check('onboarding_add_auth_attempt_failures', sql`${table.failures} > 0`),
  ],
);

export const onboardingAddSessions = pgTable('onboarding_add_sessions', credential(), (table) => [
  primaryKey({ columns: [table.tenantId, table.digest] }),
  foreignKey({
    name: 'onboarding_add_session_code_fk',
    columns: [table.tenantId, table.codeId],
    foreignColumns: [onboardingPublicCodes.tenantId, onboardingPublicCodes.id],
  }),
  foreignKey({
    name: 'onboarding_add_session_scheme_fk',
    columns: [table.tenantId, table.schemeId],
    foreignColumns: [onboardingAddSchemes.tenantId, onboardingAddSchemes.id],
  }),
  index('onboarding_add_session_expiry').on(table.tenantId, table.expiresAt),
]);
