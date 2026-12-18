import { randomBytes, randomInt } from 'node:crypto';
import {
  and,
  eq,
  getTenant,
  isUuid,
  onboardingAddChallenges as challenges,
  onboardingAddSessions as sessions,
  withTenant,
  type Db,
  type Tx,
} from '@italent/db';
import {
  boundedExpiry,
  CHALLENGE_MS,
  locked,
  normalizeContact,
  rateLimited,
  rejected,
  SESSION_MS,
  unavailable,
  type Contact,
} from './add-auth-policy.js';
import {
  challengeKey,
  clearAttempts,
  contactAttempts,
  currentAddCode,
  currentSource,
  pruneExpired,
  rateUntil,
  recordWrongCode,
  releaseElapsedLock,
  securityEvent,
  type Binding,
} from './add-auth-store.js';
import { lockCodes, MAX_TOKEN } from './codes.js';
import { addAuthDigest, digestMatches, digestOf, parseToken } from './codes-token.js';

type Consent = { accepted: boolean; policyVersion: string };
type ChallengeInput = { codeToken: string; consent?: Consent; contact: Contact };
type ExchangeInput = Binding & { challenge: string; code: string };
type SessionInput = Binding & { session: string; contact: Contact };
type DeliveryStatus = 'sent' | 'failed' | 'unknown';

export interface AddAuthDelivery {
  readonly policyVersion: string;
  readonly send: (message: Contact & { tenantId: string; code: string }) => Promise<DeliveryStatus>;
}
type AuthDeps = AddAuthDelivery & { db: Db; clock: () => Date };

const opaque = () => randomBytes(32).toString('base64url');
const isOpaque = (value: string) => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const scope = ({ tenantId, schemeId }: Binding) => [tenantId, schemeId];
const fingerprintOf = (binding: Binding, contact: Contact) =>
  addAuthDigest(['contact', ...scope(binding), contact.channel, contact.address]);
const proofOf = (binding: Binding, digest: string, code: string) =>
  addAuthDigest(['proof', ...scope(binding), digest, code]);

async function inActiveTenant<Result>(
  { db, clock }: AuthDeps,
  tenantId: string,
  work: (tx: Tx, now: Date) => Promise<Result>,
): Promise<Result | typeof rejected> {
  if ((await getTenant(db, tenantId))?.status !== 'active') return rejected;
  return withTenant(db, tenantId, async (tx) => {
    await lockCodes(tx, tenantId);
    return work(tx, clock());
  });
}

async function challenge(deps: AuthDeps, input: ChallengeInput) {
  const { policyVersion, send, db } = deps;
  if (!policyVersion || input.consent?.accepted !== true || input.consent.policyVersion !== policyVersion) {
    return rejected;
  }
  const { codeToken } = input;
  const parsed = typeof codeToken === 'string' && codeToken.length <= MAX_TOKEN ? parseToken(codeToken) : null;
  const contact = normalizeContact(input.contact);
  if (!parsed || !contact) return rejected;
  const challengeToken = opaque();
  const digest = digestOf(challengeToken);
  const code = randomInt(1_000_000).toString().padStart(6, '0');
  const reserved = await inActiveTenant(deps, parsed.tenantId, async (tx, now) => {
    const source = await currentAddCode(tx, parsed.tenantId, now, parsed);
    if (!source || !digestMatches(source.secretDigest, parsed.secretDigest)) return rejected;
    const binding = { ...source, fingerprint: fingerprintOf(source, contact) };
    const state = await contactAttempts(tx, binding);
    if (state?.lockedUntil && state.lockedUntil > now) return locked(state.lockedUntil, now);
    const until = await rateUntil(tx, binding, now);
    if (until > now.getTime()) return rateLimited(until, now);
    await releaseElapsedLock(tx, binding, state, now);
    await pruneExpired(tx, parsed.tenantId, now);
    const expiresAt = boundedExpiry(now, CHALLENGE_MS, source.expiresAt);
    await tx.insert(challenges).values({
      tenantId: binding.tenantId,
      schemeId: binding.schemeId,
      codeId: binding.codeId,
      generation: binding.generation,
      fingerprint: binding.fingerprint,
      policyVersion,
      digest,
      proofDigest: proofOf(binding, digest, code),
      issuedAt: now,
      expiresAt,
      delivery: 'unknown',
    });
    return { binding, expiresAt };
  });
  if (!('binding' in reserved)) return reserved;

  let delivery: DeliveryStatus;
  try {
    delivery = await send({ ...contact, tenantId: parsed.tenantId, code });
  } catch {
    return unavailable;
  }
  if (delivery !== 'sent' && delivery !== 'failed') return unavailable;
  const settled = await withTenant(db, parsed.tenantId, async (tx) => {
    const [row] = await tx
      .update(challenges)
      .set({ delivery })
      .where(challengeKey(parsed.tenantId, digest))
      .returning({ issuedAt: challenges.issuedAt });
    if (row && delivery === 'sent') await securityEvent(tx, reserved.binding, row.issuedAt, 'issued');
    return Boolean(row);
  });
  if (!settled || delivery !== 'sent') return unavailable;
  return { status: 202 as const, challenge: challengeToken, expiresAt: reserved.expiresAt.toISOString() };
}

async function exchange(deps: AuthDeps, input: ExchangeInput) {
  const { policyVersion } = deps;
  if (!isUuid(input.tenantId) || !isUuid(input.schemeId) || !isOpaque(input.challenge)) return rejected;
  const tenantId = input.tenantId.toLowerCase();
  return inActiveTenant(deps, tenantId, async (tx, now) => {
    const digest = digestOf(input.challenge);
    const key = challengeKey(tenantId, digest);
    const [row] = await tx.select().from(challenges).where(key);
    if (
      !row ||
      row.schemeId !== input.schemeId.toLowerCase() ||
      row.policyVersion !== policyVersion ||
      row.consumedAt ||
      row.expiresAt <= now ||
      row.delivery !== 'sent'
    ) {
      return rejected;
    }
    const source = await currentSource(tx, row, now);
    if (!source) return rejected;
    const state = await contactAttempts(tx, row);
    if (state?.lockedUntil && state.lockedUntil > now) return locked(state.lockedUntil, now);
    await releaseElapsedLock(tx, row, state, now);
    if (!/^\d{6}$/.test(input.code) || !digestMatches(row.proofDigest, proofOf(row, digest, input.code))) {
      return (await recordWrongCode(tx, row, now, state?.failures)) ?? rejected;
    }
    const session = opaque();
    const expiresAt = boundedExpiry(now, SESSION_MS, source.expiresAt);
    await tx.update(challenges).set({ consumedAt: now }).where(key);
    await clearAttempts(tx, row);
    await tx.insert(sessions).values({
      tenantId,
      schemeId: row.schemeId,
      codeId: row.codeId,
      generation: row.generation,
      fingerprint: row.fingerprint,
      policyVersion,
      digest: digestOf(session),
      expiresAt,
    });
    await securityEvent(tx, row, now, 'verified');
    return { status: 200 as const, session, expiresAt: expiresAt.toISOString() };
  });
}

async function readSession(deps: AuthDeps, input: SessionInput) {
  if (!isUuid(input.tenantId) || !isUuid(input.schemeId) || !isOpaque(input.session)) return rejected;
  const contact = normalizeContact(input.contact);
  if (!contact) return rejected;
  const tenantId = input.tenantId.toLowerCase();
  return inActiveTenant(deps, tenantId, async (tx, now) => {
    const [row] = await tx
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.tenantId, tenantId),
          eq(sessions.schemeId, input.schemeId.toLowerCase()),
          eq(sessions.digest, digestOf(input.session)),
        ),
      );
    if (
      !row ||
      row.policyVersion !== deps.policyVersion ||
      row.expiresAt <= now ||
      !digestMatches(row.fingerprint, fingerprintOf(row, contact)) ||
      !(await currentSource(tx, row, now))
    ) {
      return rejected;
    }
    return {
      status: 200 as const,
      tenantId,
      schemeId: row.schemeId,
      codeId: row.codeId,
      generation: row.generation,
      channel: contact.channel,
      fingerprint: row.fingerprint,
      expiresAt: row.expiresAt.toISOString(),
    };
  });
}

export function createAddAuth(db: Db, clock: () => Date, delivery: AddAuthDelivery) {
  const deps = { ...delivery, db, clock };
  return {
    challenge: (input: ChallengeInput) => challenge(deps, input),
    exchange: (input: ExchangeInput) => exchange(deps, input),
    readSession: (input: SessionInput) => readSession(deps, input),
  };
}

export type AddAuthPorts = ReturnType<typeof createAddAuth>;
