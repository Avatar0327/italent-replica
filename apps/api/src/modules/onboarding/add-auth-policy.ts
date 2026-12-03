import { z } from 'zod';

const MINUTE = 60_000;
export const CONTACT_WINDOW = { limit: 3, ms: 10 * MINUTE };
export const TENANT_WINDOW = { limit: 200, ms: 60 * MINUTE };
export const CHALLENGE_MS = 5 * MINUTE;
export const SESSION_MS = 15 * MINUTE;
export const LOCK_MS = 15 * MINUTE;
export const MAX_FAILURES = 5;

export type Contact = { channel: 'email' | 'sms'; address: string };
const email = z.email();
export function normalizeContact(contact: Contact): Contact | undefined {
  if (typeof contact?.address !== 'string' || contact.address.length > 254) return;
  const address = contact.address.trim();
  if (contact.channel === 'email' && email.safeParse(address).success) {
    return { channel: 'email', address: address.toLowerCase() };
  }
  if (contact.channel === 'sms') {
    const digits = address.replace(/[ ()-]/g, '');
    if (/^\+[1-9]\d{7,14}$/.test(digits)) return { channel: 'sms', address: digits };
  }
  return undefined;
}

export const rejected = { status: 401, code: 'UNAUTHENTICATED' } as const;
export const unavailable = { status: 503, code: 'SERVICE_UNAVAILABLE' } as const;
const retryHeaders = (until: number, now: number) => ({ 'Retry-After': String(Math.ceil((until - now) / 1000)) });
export const rateLimited = (until: number, now: Date) =>
  ({ status: 429, code: 'REQUEST_RATE_LIMITED', headers: retryHeaders(until, now.getTime()) }) as const;
export const locked = (until: Date, now: Date) =>
  ({
    status: 429,
    code: 'AUTH_LOCKED',
    headers: retryHeaders(until.getTime(), now.getTime()),
    unlockAt: until.toISOString(),
  }) as const;

export const boundedExpiry = (now: Date, lifespan: number, sourceExpires: Date) =>
  new Date(Math.min(now.getTime() + lifespan, sourceExpires.getTime()));
