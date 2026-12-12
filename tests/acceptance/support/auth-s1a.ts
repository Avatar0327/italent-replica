/** B-01 S1a 夹具：造租户 / 账号 / 成员关系，并按“源表定义”重算资格（对拍用，设计 §5.5.2）。 */
import { randomBytes, randomUUID } from 'node:crypto';
import {
  type Db,
  createTenant,
  createUser,
  grantMembership,
  grantPlatformOperator,
  revokeMembership,
  sql,
  withPlatform,
  withTenant,
} from '@italent/db';
import { cmd } from './tenant-api.js';
import { uniqueSuffix } from './unique.js';

export const rowsOf = <T>(v: unknown): T[] => (Array.isArray(v) ? v : (v as { rows: T[] }).rows) as T[];

export async function newTenant(db: Db) {
  return createTenant(db, { code: `s1a-${uniqueSuffix()}`, name: '认证资格租户' }, cmd());
}

export async function newUser(db: Db) {
  return createUser(db, { email: `s1a-${uniqueSuffix()}@example.com`, displayName: '认证资格账号' }, cmd());
}

/** 授予成员关系（revision 0 新建）；重新激活时传当前 revision。 */
export async function member(db: Db, tenantId: string, userId: string, expectedRevision = 0) {
  return grantMembership(db, { tenantId, userId, expectedRevision }, cmd());
}

export async function unmember(db: Db, tenantId: string, userId: string, expectedRevision: number) {
  return revokeMembership(db, { tenantId, userId, expectedRevision }, cmd());
}

export async function makeOperator(db: Db, userId: string) {
  return grantPlatformOperator(db, { userId, expectedRevision: 0 }, cmd());
}

/** 按定义从源表重算：active 成员关系 ∩ active 租户的个数；运营标记来自 active 运营关系。 */
export async function truth(db: Db, userId: string) {
  const tenants = rowsOf<{ id: string; status: string }>(await db.execute(sql`SELECT id, status FROM tenants`));
  let usable = 0;
  for (const t of tenants) {
    if (t.status !== 'active') continue;
    const [n] = await withTenant(db, t.id, async (tx) =>
      rowsOf<{ n: number }>(
        await tx.execute(sql`SELECT count(*)::int AS n FROM tenant_memberships
          WHERE tenant_id = ${t.id}::uuid AND user_id = ${userId}::uuid AND status = 'active'`),
      ),
    );
    usable += n?.n ?? 0;
  }
  const [op] = rowsOf<{ active: boolean }>(
    await db.execute(sql`SELECT EXISTS (SELECT 1 FROM platform_operators
      WHERE user_id = ${userId}::uuid AND status = 'active') AS active`),
  );
  return { usable, operator: op?.active ?? false };
}

/** 受限函数是否已存在（红提交阶段缺失时，用例按断言失败，而不是以“函数不存在”异常中断）。 */
const exists = async (tx: Parameters<Parameters<typeof withPlatform>[1]>[0], signature: string) =>
  rowsOf<{ ok: boolean }>(await tx.execute(sql`SELECT to_regprocedure(${signature}) IS NOT NULL AS ok`))[0]?.ok ===
  true;

/** 探针实际返回（app_platform 路径）。 */
export async function probe(db: Db, userId: string | null) {
  return withPlatform(db, async (tx) =>
    (await exists(tx, 'auth_login_eligibility(uuid)'))
      ? rowsOf<{ has_usable_tenant: boolean; active_operator: boolean }>(
          await tx.execute(sql`SELECT * FROM auth_login_eligibility(${userId}::uuid)`),
        )
      : [{ missing: 'auth_login_eligibility' }],
  );
}

/** 本人上下文清单（app_platform 路径）。 */
export async function contextsOf(db: Db, userId: string) {
  return withPlatform(db, async (tx) =>
    (await exists(tx, 'auth_user_contexts(uuid)'))
      ? rowsOf<{ kind: string; tenant_id: string | null }>(
          await tx.execute(sql`SELECT * FROM auth_user_contexts(${userId}::uuid)`),
        ).map((r) => [r.kind, r.tenant_id])
      : [['missing', null]],
  );
}

export async function stateOf(db: Db, userId: string) {
  const [row] = rowsOf<{ epoch: string; usable: number; operator: boolean }>(
    await db.execute(sql`SELECT credential_epoch::text AS epoch, usable_tenant_count AS usable,
      active_operator AS operator FROM auth_account_state WHERE user_id = ${userId}::uuid`),
  );
  return row;
}

/** 状态行、探针与源表重算三者一致。 */
export async function expectConsistent(db: Db, userId: string, assert: (actual: unknown, expected: unknown) => void) {
  const want = await truth(db, userId);
  const state = await stateOf(db, userId);
  assert({ usable: state?.usable, operator: state?.operator }, want);
  const probed = await probe(db, userId);
  assert(probed, [{ has_usable_tenant: want.usable > 0, active_operator: want.operator }]);
}

/** 直接插一条会话行（S1a 不含签发逻辑，夹具绕过）。 */
export async function insertSession(
  db: Db,
  userId: string,
  over: Partial<{
    epoch: number;
    createdAt: Date;
    lastSeenAt: Date;
    expiresAt: Date;
    revokedAt: Date | null;
    reason: string | null;
  }> = {},
): Promise<string> {
  const id = randomUUID();
  const now = Date.now();
  await db.execute(sql`INSERT INTO auth_sessions (id, token_hash, user_id, credential_epoch, remember_me,
      created_at, last_seen_at, absolute_expires_at, revoked_at, revoke_reason)
    VALUES (${id}::uuid, decode(${randomBytes(32).toString('hex')}, 'hex'), ${userId}::uuid, ${over.epoch ?? 0}, false,
      ${(over.createdAt ?? new Date(now)).toISOString()}::timestamptz,
      ${(over.lastSeenAt ?? new Date(now)).toISOString()}::timestamptz,
      ${(over.expiresAt ?? new Date(now + 12 * 3_600_000)).toISOString()}::timestamptz,
      ${over.revokedAt ? over.revokedAt.toISOString() : null}::timestamptz, ${over.reason ?? null})`);
  return id;
}
