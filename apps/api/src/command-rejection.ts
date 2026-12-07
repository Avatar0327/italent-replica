import { and, commandRejectionsInFlight as inFlight, eq, sql, withTenant, type Db, type Tx } from '@italent/db';

/**
 * 同键在途（F-617c 第 14 轮，DEC-1131）：登记的拒绝从业务事务退出到失败审计提交之间，命令锁已放而新审计尚不可读，
 * 同键回查会回退到同键旧失败记录，与命令锁仍被持有的一侧不同形。标记在业务事务退出之前由另一条连接提交，
 * 与失败审计同事务清除；回查见到标记即按“在途”处理（与锁被持有时同形）。
 * 标记超过 STALE_SECONDS 视为遗留（等待期间进程退出，失败审计丢失归 F-635），不再采信。
 */
const STALE_SECONDS = 60;

interface Scope {
  tenantId: string;
  userId: string;
}

/**
 * 业务事务内：登记的拒绝已定、事务即将退出时留下标记。用另一条连接提交，业务事务随后回滚或提交都不影响它；
 * 内嵌库（PGlite）单连接，另开事务会等死当前事务，且没有跨节点读者，跳过。写不进去时不改变拒绝本身的回应
 * （存储不可写与连接池耗尽同属 DEC-1124 资源耗尽，F-635）。
 */
export async function markRejectionInFlight(db: Db, tx: Tx, scope: Scope, commandId: string, waitMs: number) {
  if (await isEmbedded(tx)) return;
  try {
    const write = withTenant(db, scope.tenantId, (own) =>
      own
        .insert(inFlight)
        .values({ tenantId: scope.tenantId, actorUserId: scope.userId, commandId })
        .onConflictDoUpdate({
          target: [inFlight.tenantId, inFlight.actorUserId, inFlight.commandId],
          set: { startedAt: sql`clock_timestamp()` },
        }),
    );
    write.catch(() => undefined);
    await Promise.race([write, new Promise((resolve) => setTimeout(resolve, Math.max(waitMs, 0)))]);
  } catch {
    // 回应不受影响
  }
}

/** 复核被取消时事务已处于中止状态、查不了版本：只有真 PG 会被取消，按真 PG 处理。 */
async function isEmbedded(tx: Tx) {
  try {
    const result: unknown = await tx.execute(sql`SELECT strpos(version(), 'PGlite') > 0 AS embedded`);
    const [row] = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as { embedded: boolean }[];
    return row!.embedded;
  } catch {
    return false;
  }
}

/** 失败审计提交的同一事务里清除标记。 */
export async function clearRejectionInFlight(tx: Tx, scope: Scope, commandId: string) {
  await tx
    .delete(inFlight)
    .where(
      and(
        eq(inFlight.tenantId, scope.tenantId),
        eq(inFlight.actorUserId, scope.userId),
        eq(inFlight.commandId, commandId),
      ),
    );
}

/** 本人同键是否有未过期的在途标记（回查出口共用）。 */
export async function rejectionInFlight(tx: Tx, scope: Scope, commandId: string) {
  const [marker] = await tx
    .select({ commandId: inFlight.commandId })
    .from(inFlight)
    .where(
      and(
        eq(inFlight.tenantId, scope.tenantId),
        eq(inFlight.actorUserId, scope.userId),
        eq(inFlight.commandId, commandId),
        sql`${inFlight.startedAt} > clock_timestamp() - make_interval(secs => ${STALE_SECONDS})`,
      ),
    );
  return marker !== undefined;
}
