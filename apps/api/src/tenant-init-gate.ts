import { sql, type Tx } from '@italent/db';
import { asUuid, lockKey } from './advisory-lock.js';

/** F-645 §8.2a：普通创建与一键首块共用规范化的 64 位键。 */
export const tenantInitGateKey = (tenantId: string) => lockKey(asUuid(tenantId), ':tenant_init_gate');

/** withTenant 回调首句，早于命令台账、执行权和业务锁。 */
export async function lockTenantInitGateShared(tx: Tx, tenantId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${tenantInitGateKey(tenantId)})`);
}

/** 内层只检查当前连接已获授的单 bigint 键（objsubid=1），不补锁、不升级。 */
export async function assertTenantInitGate(tx: Tx, tenantId: string): Promise<void> {
  const key = tenantInitGateKey(tenantId);
  const result = await tx.execute(sql`
    SELECT 1 FROM pg_locks
    WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND granted
      AND mode IN ('ShareLock', 'ExclusiveLock') AND objsubid = 1
      AND classid::bigint = ((${key} >> 32) & 4294967295)
      AND objid::bigint = (${key} & 4294967295)
  `);
  const rows = Array.isArray(result) ? result : (result as { rows: unknown[] }).rows;
  if (!rows.length) throw new Error('建根或建人员前外层事务未持有 tenant_init_gate');
}
