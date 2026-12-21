/**
 * 甲-5c（DEC-1259）：数据库指标只读端点 GET /ops/metrics/db。
 * 只认运维令牌（Authorization: Bearer），与租户身份、平台运营身份互不相通；令牌未配置或过短一律 401（fail-closed）。
 * 只返回计数类数值，不含 SQL、用户名、连接串、路径、租户数据。c1 连接池（本进程 pool 与同库聚合 database 两个口径分开）；
 * c2 在同一响应上追加锁等待 locks 与磁盘 disk（当前库大小 + 可选的 API 挂载卷；远端 PG 主机磁盘不采，F-755）。
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { statfs } from 'node:fs/promises';
import type { Db } from '@italent/db';
import { sql } from 'drizzle-orm';
import type { Context } from 'hono';
import { AppError } from '../errors.js';

export interface OpsMetricsConfig {
  /** 运维令牌（OPS_METRICS_TOKEN）；不足 MIN_TOKEN_LENGTH 位视为未配置。 */
  readonly token?: string;
  /** 本进程连接池上限（createPgDb 的 max）；PGlite 等无连接池的句柄不传。 */
  readonly poolMax?: number;
  /** 本进程连接池的 application_name（DbHandle.applicationName，带进程后缀）；缺省则不报本进程占用。 */
  readonly poolApplicationName?: string;
  /** API 挂载数据卷上的路径（OPS_METRICS_DISK_PATH，非机密）；未配置则不报卷子项，配了但读不到按 503。 */
  readonly diskPath?: string;
}

/** 太短的令牌可被暴力枚举，当作没配置。 */
export const MIN_TOKEN_LENGTH = 32;

const digest = (value: string) => createHash('sha256').update(value).digest();

/** 定长摘要上做常量时间比较，不因长度或前缀泄露令牌；未配置时仍走一遍比较再拒绝。 */
export function opsTokenMatches(authorization: string | undefined, token: string | undefined): boolean {
  const presented = /^Bearer (.+)$/.exec(authorization ?? '')?.[1] ?? '';
  const configured = token !== undefined && token.length >= MIN_TOKEN_LENGTH;
  const equal = timingSafeEqual(digest(presented), digest(configured ? token : ''));
  return configured && presented !== '' && equal;
}

interface PoolRow extends Record<string, unknown> {
  sessions: number;
  active: number;
  idle: number;
  idle_in_transaction: number;
  local_sessions: number;
  local_active: number;
  local_idle: number;
  local_idle_in_transaction: number;
  server_max_connections: number;
  lock_waiting: number;
  lock_max_wait_seconds: number;
  database_size_bytes: number;
}

/**
 * 一次扫描 pg_stat_activity 取连接与锁等待（同一快照）。两个连接口径分开报：`pool` 是本进程连接池（max 与占用都只数本进程 application_name 的会话，可直接对比）；
 * `database` 是同库同角色的全部会话（含其他实例），用来判断服务器连接余量。
 */
async function activityMetrics(db: Db, config: OpsMetricsConfig) {
  const name = config.poolApplicationName ?? null;
  const result = await db.execute<PoolRow>(sql`
    SELECT count(*)::int AS sessions,
           (count(*) FILTER (WHERE state = 'active'))::int AS active,
           (count(*) FILTER (WHERE state = 'idle'))::int AS idle,
           (count(*) FILTER (WHERE state LIKE 'idle in transaction%'))::int AS idle_in_transaction,
           (count(*) FILTER (WHERE application_name = ${name}))::int AS local_sessions,
           (count(*) FILTER (WHERE application_name = ${name} AND state = 'active'))::int AS local_active,
           (count(*) FILTER (WHERE application_name = ${name} AND state = 'idle'))::int AS local_idle,
           (count(*) FILTER (WHERE application_name = ${name} AND state LIKE 'idle in transaction%'))::int
             AS local_idle_in_transaction,
           current_setting('max_connections')::int AS server_max_connections,
           (count(*) FILTER (WHERE wait_event_type = 'Lock'))::int AS lock_waiting,
           -- 等待起点（w.since）在 LATERAL 里先读，之后才取时钟；起点仍可能晚于时钟（时钟偏差），差值取零下限
           coalesce(max(greatest(0, extract(epoch FROM clock_timestamp() - coalesce(w.since, a.query_start))))
             FILTER (WHERE wait_event_type = 'Lock'), 0)::float8 AS lock_max_wait_seconds,
           pg_database_size(current_database())::float8 AS database_size_bytes
      FROM pg_stat_activity a
      -- 起点取 pg_locks.waitstart，只查等锁会话；刚开始等的瞬间它可能还是空，退回语句开始时间
      LEFT JOIN LATERAL (SELECT min(l.waitstart) AS since FROM pg_locks l
                          WHERE a.wait_event_type = 'Lock' AND l.pid = a.pid AND NOT l.granted) w ON true
     WHERE datname = current_database() AND usename = current_user`);
  // postgres.js 返回数组，PGlite 返回 { rows }
  const row = (Array.isArray(result) ? result : (result as { rows: PoolRow[] }).rows)[0];
  if (!row) throw new AppError('SERVICE_UNAVAILABLE', '指标不可用');
  return {
    pool: {
      ...(config.poolMax === undefined ? {} : { max: config.poolMax }),
      ...(name === null
        ? {}
        : {
            sessions: row.local_sessions,
            active: row.local_active,
            idle: row.local_idle,
            idleInTransaction: row.local_idle_in_transaction,
          }),
    },
    database: {
      sessions: row.sessions,
      active: row.active,
      idle: row.idle,
      idleInTransaction: row.idle_in_transaction,
      serverMaxConnections: row.server_max_connections,
    },
    locks: { waitingSessions: row.lock_waiting, maxWaitSeconds: row.lock_max_wait_seconds },
    disk: { database: { sizeBytes: row.database_size_bytes }, ...(await volumeMetrics(config.diskPath)) },
  };
}

/** 卷的总量 / 可用字节（非特权用户可用的口径）；不回显路径。 */
async function volumeMetrics(path: string | undefined) {
  if (!path) return {};
  const fs = await statfs(path);
  return { volume: { totalBytes: fs.blocks * fs.bsize, availableBytes: fs.bavail * fs.bsize } };
}

export function opsDbMetricsHandler(db: Db | undefined, config: OpsMetricsConfig = {}) {
  return async (c: Context) => {
    if (!opsTokenMatches(c.req.header('authorization'), config.token)) {
      throw new AppError('UNAUTHENTICATED', '需要运维令牌');
    }
    if (!db) throw new AppError('SERVICE_UNAVAILABLE', '数据库不可用');
    const metrics = await activityMetrics(db, config).catch((error: unknown) => {
      throw error instanceof AppError ? error : new AppError('SERVICE_UNAVAILABLE', '指标不可用');
    });
    c.header('Cache-Control', 'no-store');
    return c.json(metrics);
  };
}
