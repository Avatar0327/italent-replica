import {
  and,
  asc,
  eq,
  insertAuditEvent,
  lte,
  onboardingAddAuthAttempts as attempts,
  onboardingAddChallenges as challenges,
  onboardingAddSchemes as schemes,
  onboardingAddSessions as sessions,
  onboardingPublicCodes as codes,
  type Tx,
} from '@italent/db';
import { gt } from 'drizzle-orm';
import { CONTACT_WINDOW, LOCK_MS, MAX_FAILURES, TENANT_WINDOW, locked } from './add-auth-policy.js';

export type Binding = { tenantId: string; schemeId: string };
export type ContactBinding = Binding & { fingerprint: string };
export type Generation = Binding & { codeId: string; generation: number };

export async function currentAddCode(tx: Tx, tenantId: string, now: Date, find: { id: string } | { publicId: string }) {
  const [row] = await tx
    .select({
      tenantId: codes.tenantId,
      schemeId: schemes.id,
      codeId: codes.id,
      generation: codes.versionNo,
      expiresAt: codes.expiresAt,
      secretDigest: codes.secretDigest,
      revokedAt: codes.revokedAt,
    })
    .from(codes)
    .innerJoin(schemes, and(eq(schemes.tenantId, codes.tenantId), eq(schemes.id, codes.schemeId)))
    .where(
      and(
        eq(codes.tenantId, tenantId),
        'id' in find ? eq(codes.id, find.id) : eq(codes.publicId, find.publicId),
        eq(codes.purpose, 'add_pending'),
        eq(schemes.enabled, true),
        eq(schemes.archived, false),
      ),
    );
  if (!row?.expiresAt || row.revokedAt || row.expiresAt <= now) return;
  return { ...row, expiresAt: row.expiresAt };
}

export async function currentSource(tx: Tx, binding: Generation, now: Date) {
  const source = await currentAddCode(tx, binding.tenantId, now, { id: binding.codeId });
  if (source?.generation === binding.generation && source.schemeId === binding.schemeId) return source;
  return undefined;
}

export const challengeKey = (tenantId: string, digest: string) =>
  and(eq(challenges.tenantId, tenantId), eq(challenges.digest, digest));

const attemptKey = ({ tenantId, schemeId, fingerprint }: ContactBinding) =>
  and(eq(attempts.tenantId, tenantId), eq(attempts.schemeId, schemeId), eq(attempts.fingerprint, fingerprint));

export async function contactAttempts(tx: Tx, binding: ContactBinding) {
  const [row] = await tx.select().from(attempts).where(attemptKey(binding));
  return row;
}

export async function rateUntil(tx: Tx, binding: ContactBinding, now: Date) {
  const tenantKey = eq(challenges.tenantId, binding.tenantId);
  const inWindow = (ms: number) => gt(challenges.issuedAt, new Date(now.getTime() - ms));
  const contact = await tx
    .select({ issuedAt: challenges.issuedAt })
    .from(challenges)
    .where(
      and(
        tenantKey,
        eq(challenges.schemeId, binding.schemeId),
        eq(challenges.fingerprint, binding.fingerprint),
        inWindow(CONTACT_WINDOW.ms),
      ),
    )
    .orderBy(asc(challenges.issuedAt))
    .limit(CONTACT_WINDOW.limit);
  const tenant = await tx
    .select({ issuedAt: challenges.issuedAt })
    .from(challenges)
    .where(and(tenantKey, inWindow(TENANT_WINDOW.ms)))
    .orderBy(asc(challenges.issuedAt))
    .limit(TENANT_WINDOW.limit);
  return Math.max(
    contact.length === CONTACT_WINDOW.limit ? contact[0]!.issuedAt.getTime() + CONTACT_WINDOW.ms : 0,
    tenant.length === TENANT_WINDOW.limit ? tenant[0]!.issuedAt.getTime() + TENANT_WINDOW.ms : 0,
  );
}

export async function pruneExpired(tx: Tx, tenantId: string, now: Date) {
  await tx
    .delete(challenges)
    .where(
      and(eq(challenges.tenantId, tenantId), lte(challenges.issuedAt, new Date(now.getTime() - TENANT_WINDOW.ms))),
    );
  await tx.delete(sessions).where(and(eq(sessions.tenantId, tenantId), lte(sessions.expiresAt, now)));
}

export function securityEvent(
  tx: Tx,
  binding: Generation,
  now: Date,
  event: 'issued' | 'locked' | 'unlocked' | 'verified',
) {
  return insertAuditEvent(tx, {
    tenantId: binding.tenantId,
    actorUserId: null,
    action: `onboarding.add-auth.${event}`,
    objectType: 'onboarding-add-auth',
    objectId: binding.codeId,
    before: null,
    after: null,
    occurredAt: now,
  });
}

export async function recordWrongCode(tx: Tx, binding: Generation & ContactBinding, now: Date, previous = 0) {
  const failures = Math.min(MAX_FAILURES, previous + 1);
  const lockedUntil = failures === MAX_FAILURES ? new Date(now.getTime() + LOCK_MS) : null;
  const state = { failures, lockedUntil };
  await tx
    .insert(attempts)
    .values({ tenantId: binding.tenantId, schemeId: binding.schemeId, fingerprint: binding.fingerprint, ...state })
    .onConflictDoUpdate({ target: [attempts.tenantId, attempts.schemeId, attempts.fingerprint], set: state });
  if (lockedUntil) {
    await securityEvent(tx, binding, now, 'locked');
    return locked(lockedUntil, now);
  }
  return undefined;
}

export async function releaseElapsedLock(
  tx: Tx,
  binding: Generation & ContactBinding,
  state: { lockedUntil: Date | null } | undefined,
  now: Date,
) {
  if (state?.lockedUntil && state.lockedUntil <= now) {
    await tx.update(attempts).set({ lockedUntil: null }).where(attemptKey(binding));
    await securityEvent(tx, binding, now, 'unlocked');
  }
}

export async function clearAttempts(tx: Tx, binding: ContactBinding) {
  await tx.delete(attempts).where(attemptKey(binding));
}
