import { createHmac, randomBytes } from 'node:crypto';
import { sql, withPlatform, type Db, type Tx } from '@italent/db';

const LIMITS = { ip_request: 3000, ip_failure: 100, account: 20, account_ip: 5 };
const BUSY = { status: 503, code: 'SERVICE_UNAVAILABLE', details: { reason: 'LOGIN_BUSY' }, retryAfter: 1 } as const;
const fallbackKey = randomBytes(32);
let active = 0;

type Input = { loginName: string; ipBucket: string };
type Options = {
  requestTimeoutMs: number;
  limits?: Partial<typeof LIMITS>;
  key?: Buffer;
  now?: () => number;
  /** 仅供验收放宽并发闸；生产不传，固定 4（设计 §5.2）。 */
  concurrency?: number;
};
type Outcome = 'success' | 'failure' | 'release';
type Snapshot = {
  userId: string | null;
  status: string | null;
  credentialEpoch: string | null;
  digest: string | null;
  pepperVersion: string | null;
  hasUsableTenant: boolean;
  activeOperator: boolean;
};
type Attempt = { snapshot: Snapshot; settle: (tx: Tx, outcome: Outcome) => Promise<true | typeof BUSY> };
type Lease = { id: string; window: string; expires: string; snapshot: Snapshot };
type Refusal =
  { kind: 'busy' } | { kind: 'rate'; retryAfter: number } | { kind: 'locked'; retryAfter: number; until: string };

class Denied extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.kind);
  }
}

function response(refusal: Refusal) {
  if (refusal.kind === 'busy') return BUSY;
  if (refusal.kind === 'rate')
    return { status: 429, code: 'REQUEST_RATE_LIMITED', retryAfter: refusal.retryAfter } as const;
  return {
    status: 429,
    code: 'AUTH_LOCKED',
    retryAfter: refusal.retryAfter,
    details: { unlockAt: new Date(refusal.until).toISOString() },
  } as const;
}

async function read<T>(tx: Tx, query: ReturnType<typeof sql>): Promise<T> {
  const result = await tx.execute<{ value: T }>(query);
  const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as { value: T }[];
  return rows[0]!.value;
}

/** B-01 §5.2：启动检查与登录使用同一规范 base64 解析；生产缺失或无效在建库前拒启。 */
export function readThrottleKey(env: NodeJS.ProcessEnv = process.env): Buffer | undefined {
  const encoded = env['AUTH_THROTTLE_KEY']?.trim();
  if (!encoded) return undefined;
  const key = Buffer.from(encoded, 'base64');
  return key.length >= 32 && key.toString('base64') === encoded ? key : undefined;
}

export function createLoginThrottle(db: Db, options: Options) {
  const key = options.key ?? readThrottleKey() ?? fallbackKey;
  const clock = options.now ?? Date.now;
  const fixedTime = () => (options.now ? new Date(clock()).toISOString() : null);
  const limits = { ...LIMITS, ...options.limits };
  const thresholds = [limits.ip_request, limits.ip_failure, limits.account, limits.account_ip];
  const bucket = (scope: keyof typeof LIMITS, ...parts: string[]) =>
    createHmac('sha256', key)
      .update(JSON.stringify([scope, ...parts]))
      .digest('hex');

  return {
    async run<T>(input: Input, work: (attempt: Attempt) => Promise<T>) {
      if (active >= (options.concurrency ?? 4)) return BUSY;
      active += 1;
      let leaseId: string | undefined;
      try {
        const deadline = new Date(clock() + options.requestTimeoutMs).toISOString();
        const login = input.loginName.trim().toLowerCase();
        const ip = input.ipBucket;
        const lease = await withPlatform(db, async (tx) => {
          const result = await read<Lease | Refusal>(
            tx,
            sql`SELECT auth_reserve_login(${login}, ARRAY[
            decode(${bucket('ip_request', ip)}, 'hex'), decode(${bucket('ip_failure', ip)}, 'hex'),
            decode(${bucket('account', login)}, 'hex'), decode(${bucket('account_ip', login, ip)}, 'hex')
          ], ARRAY[${sql.join(
            thresholds.map((limit) => sql`${limit}::int`),
            sql`, `,
          )}],
            ${deadline}::timestamptz, ${fixedTime()}::timestamptz) AS value`,
          );
          if ('kind' in result) throw new Denied(result);
          return result;
        });
        leaseId = lease.id;
        if (clock() >= Date.parse(lease.expires)) return BUSY;
        return await work({
          snapshot: lease.snapshot,
          settle: async (tx, outcome) => {
            const applied = await read<boolean>(
              tx,
              sql`SELECT auth_settle_login(${lease.id}::uuid,
              ${lease.window}::timestamptz, ${lease.expires}::timestamptz, ${outcome}, ${limits.ip_failure}::int,
              ${limits.account}::int, ${limits.account_ip}::int, ${fixedTime()}::timestamptz) AS value`,
            );
            return applied ? true : BUSY;
          },
        });
      } catch (error) {
        if (error instanceof Denied) return response(error.refusal);
        throw error;
      } finally {
        if (leaseId) {
          await withPlatform(db, (tx) => tx.execute(sql`SELECT auth_release_login(${leaseId}::uuid)`)).catch(
            () => undefined,
          );
        }
        active -= 1;
      }
    },
    reclaim(limit: number) {
      return withPlatform(db, (tx) =>
        tx.execute(sql`SELECT auth_reclaim_login(${limit}::int, ${fixedTime()}::timestamptz)`),
      );
    },
  };
}
