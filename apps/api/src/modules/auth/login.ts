/** B-01 正式登录（设计 §5.2、§5.4、§5.5）：T1 预留 → 事务外校验（每个受理档各一次 KDF）→ T2 落定并签发会话。 */
import { createHash, randomBytes } from 'node:crypto';
import { isLoginNameUsable, normalizeLoginName } from '@italent/domain';
import { sql, withPlatform, type Db, type Tx } from '@italent/db';
import type { ScryptParams } from '../survey360/credential-config.js';
import { hashPassword, parseDigest, verifyPassword, warmupHash } from '../survey360/credentials.js';
import { CURRENT_SCRYPT, readPeppers, type Peppers } from './login-config.js';
import { createLoginThrottle } from './login-throttle.js';

export type LoginOptions = {
  peppers?: Peppers;
  /** 受理的 scrypt 档，第一档为当前档。 */
  accepted?: readonly ScryptParams[];
  now?: () => number;
  limits?: Parameters<typeof createLoginThrottle>[1]['limits'];
  concurrency?: number;
  /** 仅供验收：停在校验之后、T2 之前，构造交错。 */
  afterVerify?: () => Promise<void>;
};
export type LoginInput = { login: string; password: string; rememberMe: boolean; ipBucket: string };
type Failure = { status: number; code: string; details?: unknown; retryAfter?: number };
export type LoginResult = { token: string; expiresAt: string; maxAge?: number } | Failure;

type Snapshot = Parameters<Parameters<ReturnType<typeof createLoginThrottle>['run']>[1]>[0]['snapshot'];
const UNAUTHENTICATED = { status: 401, code: 'UNAUTHENTICATED' } as const;
const same = (a: ScryptParams, b: ScryptParams) => a.N === b.N && a.r === b.r && a.p === b.p;
const rows = <T>(result: unknown) => (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as T[];
const call = async <T>(tx: Tx, query: ReturnType<typeof sql>) => rows<{ value: T }>(await tx.execute(query))[0]!.value;

class Rollback extends Error {
  constructor(readonly refusal: Failure) {
    super('rollback');
  }
}

export function createLogin(db: Db, options: LoginOptions = {}) {
  const peppers = options.peppers ?? readPeppers();
  const accepted = options.accepted ?? [CURRENT_SCRYPT];
  const clock = options.now ?? Date.now;
  const tiers = warmDummies(accepted); // 启动时预热一次，失败路径复用（设计 §5.2）
  tiers.catch(() => undefined);
  const throttle = createLoginThrottle(db, {
    requestTimeoutMs: 30_000,
    limits: options.limits,
    now: options.now,
    concurrency: options.concurrency,
  });

  return (input: LoginInput): Promise<LoginResult> =>
    throttle.run({ loginName: normalizeLoginName(input.login), ipBucket: input.ipBucket }, async (attempt) => {
      const { snapshot, settle } = attempt;
      const password = input.password.normalize('NFKC');
      const verified = await verifyTiers(snapshot, input.login, password, peppers, await tiers);
      await options.afterVerify?.();
      const refuse = async () => {
        const settled = await withPlatform(db, (tx) => settle(tx, 'failure'));
        return settled === true ? UNAUTHENTICATED : settled;
      };
      if (!verified) return refuse();
      const token = randomBytes(32);
      try {
        const expiresAt = await withPlatform(db, async (tx) => {
          const issued = await call<string | null>(
            tx,
            sql`SELECT auth_issue_session(${snapshot.userId}::uuid, ${normalizeLoginName(input.login)},
              ${snapshot.credentialEpoch}::bigint, decode(${createHash('sha256').update(token).digest('hex')}, 'hex'),
              ${input.rememberMe}, ${new Date(clock()).toISOString()}::timestamptz, ${input.ipBucket}) AS value`,
          );
          // T2 复验未过（代次已变、凭据撤销、账号停用）只归还预留，不计失败也不产生锁定事件（§5.5.2）
          const outcome = await settle(tx, issued ? 'success' : 'release');
          if (outcome !== true) throw new Rollback(outcome);
          return issued;
        });
        if (!expiresAt) return UNAUTHENTICATED;
        await upgradeDigest(db, snapshot, password, peppers, accepted[0]!);
        const expires = new Date(expiresAt).getTime();
        return {
          token: token.toString('base64url'),
          expiresAt: new Date(expires).toISOString(),
          ...(input.rememberMe ? { maxAge: Math.floor((expires - clock()) / 1000) } : {}),
        };
      } catch (error) {
        if (error instanceof Rollback) return error.refusal;
        throw error;
      }
    });
}

/** 设计 §5.2：按受理列表每档用随机密钥 + 随机口令做一次真 KDF 得到哑摘要，哑摘要校验用同一随机密钥。 */
export function warmDummies(accepted: readonly ScryptParams[]) {
  return Promise.all(
    accepted.map(async (params) => {
      const key = randomBytes(32);
      return { params, key, dummy: await warmupHash(key, randomBytes(16).toString('hex'), params) };
    }),
  );
}

type Held = Pick<Snapshot, 'userId' | 'credentialEpoch' | 'digest' | 'pepperVersion'>;

/** 每个受理档各做一次 KDF：参数一致的档用真摘要，其余用哑摘要，所有失败分支的工作量相同（设计 §5.2）。 */
async function verifyTiers(
  snapshot: Snapshot,
  login: string,
  password: string,
  peppers: Peppers | undefined,
  tiers: Awaited<ReturnType<typeof warmDummies>>,
): Promise<boolean> {
  const digest = snapshot.digest;
  const eligible =
    isLoginNameUsable(login) &&
    snapshot.status === 'active' &&
    !!snapshot.userId &&
    (snapshot.hasUsableTenant || snapshot.activeOperator);
  const parsed = eligible && digest ? parseDigest(digest) : undefined;
  const key = peppers?.keys.get(snapshot.pepperVersion ?? '');
  let verified = false;
  for (const { params, key: dummyKey, dummy } of tiers) {
    const real = !!parsed && !!key && same(parsed.params, params);
    const ok = real ? await verifyPassword(digest!, key!, password) : await verifyPassword(dummy, dummyKey, password);
    verified ||= real && ok;
  }
  return verified;
}

/** 摘要升级（§5.5.3）：事务外重算，短事务对旧摘要 + 旧 pepper 版本 CAS；未命中或任何异常都只放弃，不影响本次登录。 */
async function upgradeDigest(db: Db, held: Held, password: string, peppers: Peppers | undefined, tier: ScryptParams) {
  const target = peppers?.keys.get(peppers.current);
  const parsed = held.digest ? parseDigest(held.digest) : undefined;
  if (!peppers || !target || !parsed) return;
  if (same(parsed.params, tier) && held.pepperVersion === peppers.current) return;
  try {
    const next = await hashPassword(target, password, tier);
    await withPlatform(db, (tx) =>
      call<boolean>(
        tx,
        sql`SELECT auth_upgrade_digest(${held.userId}::uuid, ${held.credentialEpoch}::bigint,
          ${held.digest}, ${held.pepperVersion}, ${next}, ${peppers.current}) AS value`,
      ),
    );
  } catch {
    /* 放弃升级 */
  }
}
