/**
 * 凭据维护任务 survey360-credential-maintenance（F-076 设计 §2.5；DEC-052、DEC-379① 异步发放）。
 * 1. 认领（短事务）：pending 且未被认领（或认领已超 5 分钟）的链接行，每批 ≤ 100，FOR UPDATE SKIP LOCKED；
 * 2. 生成与 KDF（事务外）：并发 ≤ 2，命令事务里永远没有 KDF；
 * 3. 写回（每行一个短事务）：先取密钥版本协调锁（共享）并复核本条凭据的版本不低于全局已登记最高版本（设计 §2.4，
 *    credential-key-registry.ts；低于即整笔回滚并中止本轮），再按认领时间 CAS 写摘要并改 issued，
 *    同事务把序列号与密码加进邀请 outbox 的 sealed（换新 IV）、
 *    邀请转 pending、写 credential_issued；CAS 失败（期间被重发作废或被别的进程重领）丢弃本次明文；
 *    序列号唯一冲突 → attempts + 1，释放认领，下一轮换新值；连续 5 次写运行日志，不自动放弃；
 * 4. 同一任务还清理过期会话与空闲限频行，并把到期未清的锁定记为 unlock 事件。
 * 进程在第 2、3 步之间崩溃：明文只在内存里，库里仍是 pending，认领过期后下一轮重领生成新值，不会出现两组凭据。
 * outbox 的 sealed 清理不在这里，归 F-077。
 */
import { createJobFailureMonitor } from '../../job-failure-alert.js';
import { tagTenant, type JobMonitor } from '../employment/slot-monitor.js';
import { monitoredSweep, type SweepMonitor } from '../employment/sweep-monitor.js';
import { logErrorCode } from '../../errors.js';
import { type Db, pgErrorCode, sql, survey360Links, survey360Outbox, type Tx, withTenant } from '@italent/db';
import { and, eq } from '@italent/db';
import { credentialConfig, type CredentialConfig } from './credential-config.js';
import { assertIssuableVersion, assertNoKeyRollback, KeyRollbackError } from './credential-key-registry.js';
import { tenantIds } from './credential-tenants.js';
import { makeCredential } from './credentials.js';
import { openSealed, sealJson, type Sealed } from './secret-box.js';
import { recordSecurityEvent } from './security-events.js';

const BATCH_SIZE = 100;
const MAX_BATCHES = 1000;
const KDF_CONCURRENCY = 2;
const CLAIM_TTL_MS = 5 * 60_000;
const STALE_PENDING_MS = 60 * 60_000;
const FAILING_ATTEMPTS = 5;
const SESSION_REVOKED_KEEP_MS = 24 * 3_600_000;
const THROTTLE_IDLE_MS = 24 * 3_600_000;
const CLEANUP_LIMIT = 5000;

export interface MaintenanceHooks {
  /** 生成并做完 KDF、写回之前（测试用来模拟崩溃）。 */
  readonly beforeWriteBack?: (linkId: string) => void | Promise<void>;
  /** 写回事务内、已通过密钥版本复核（持有协调锁）之后（测试用来制造与轮换登记的交错）。 */
  readonly duringWriteBack?: (linkId: string) => void | Promise<void>;
  /** 清理事务内、已锁住到期的锁定行之后（测试用来制造与登录的锁序交错，F-076 PR-2a 第 1 轮 P2-3）。 */
  readonly duringCleanup?: () => void | Promise<void>;
  /** 结构化运行日志（缺省 console.warn 一行 JSON）；数据里只放计数与 ID，不放明文。 */
  readonly warn?: (message: string, data: Record<string, unknown>) => void;
}

export interface MaintenanceOptions {
  readonly sweep?: SweepMonitor;
  readonly clock?: () => Date;
  /** 只处理一个租户。 */
  readonly tenantId?: string;
  readonly batchSize?: number;
  readonly kdfConcurrency?: number;
  /** 序列号 / 密码的随机源（测试注入以构造冲突）；缺省 crypto.randomInt。 */
  readonly random?: (maxExclusive: number) => number;
  readonly config?: CredentialConfig;
  /** 清理类 DELETE 每轮每类最多删多少行（缺省 5000）；没删完留给下一轮。 */
  readonly cleanupLimit?: number;
  readonly hooks?: MaintenanceHooks;
}

export interface MaintenanceReport {
  issued: number;
  conflicts: number;
  /** 写回时认领已失效（被重发作废或被别的进程重领）而丢弃的行数。 */
  lost: number;
  batches: number[];
  sessionsDeleted: number;
  throttleDeleted: number;
  unlocked: number;
}

interface Claimed {
  readonly id: string;
  readonly activityId: string;
  readonly claimedAt: Date;
}

const rowsOf = <T>(result: unknown) => (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];

/** 受影响行数：postgres-js 是 count，PGlite 是 affectedRows。 */
const affected = (result: unknown): number => {
  const r = result as { count?: number; rowCount?: number; affectedRows?: number };
  return r.count ?? r.rowCount ?? r.affectedRows ?? 0;
};

const defaultWarn = (message: string, data: Record<string, unknown>) => {
  // F-704：发放失败可能发生在 outbox 写回阶段，链接标识只交给受控的维护钩子。
  const fields = message === 'survey360.credential.pending_stale' ? { count: data['count'] } : { code: data['code'] };
  console.warn(JSON.stringify({ level: 'warn', message, ...fields }));
};

async function claim(
  tenantId: string,
  db: Db,
  now: Date,
  limit: number,
  skip: ReadonlySet<string>,
): Promise<Claimed[]> {
  const stale = new Date(now.getTime() - CLAIM_TTL_MS);
  return withTenant(db, tenantId, async (tx) => {
    const picked = rowsOf<{ id: string; activity_id: string }>(
      await tx.execute(sql`SELECT id, activity_id FROM survey360_links
        WHERE credential_state = 'pending' AND NOT revoked
          AND (credential_claimed_at IS NULL OR credential_claimed_at < ${stale.toISOString()}::timestamptz)
          AND NOT (id = ANY(${`{${[...skip].join(',')}}`}::uuid[]))
        ORDER BY created_at, id LIMIT ${limit} FOR UPDATE SKIP LOCKED`),
    );
    if (!picked.length) return [];
    await tx.execute(sql`UPDATE survey360_links SET credential_claimed_at = ${now.toISOString()}::timestamptz
      WHERE id = ANY(${`{${picked.map((p) => p.id).join(',')}}`}::uuid[])`);
    return picked.map((p) => ({ id: p.id, activityId: p.activity_id, claimedAt: now }));
  });
}

type WriteBack = 'issued' | 'lost';

/** 写回一行：CAS 更新链接 → 解封并重新封装邀请 → 邀请转 pending → credential_issued；同一事务。 */
async function writeBack(
  tx: Tx,
  tenantId: string,
  row: Claimed,
  credential: Awaited<ReturnType<typeof makeCredential>>,
  config: CredentialConfig,
  now: Date,
  hooks: MaintenanceHooks,
): Promise<WriteBack> {
  // 协调边界：与轮换登记互斥（共享 / 排他），登记提交后旧版本凭据在这里回滚，一条也提交不了
  await assertIssuableVersion(tx, credential.version);
  await hooks.duringWriteBack?.(row.id);
  const [updated] = await tx
    .update(survey360Links)
    .set({
      serialLookup: credential.serialLookup,
      passwordHash: credential.passwordHash,
      credentialState: 'issued',
      credentialKeyVersion: credential.version,
      credentialKeyVersions: [credential.version],
      credentialError: null,
    })
    .where(
      and(
        eq(survey360Links.id, row.id),
        eq(survey360Links.credentialState, 'pending'),
        eq(survey360Links.revoked, false),
        eq(survey360Links.credentialClaimedAt, row.claimedAt),
      ),
    )
    .returning({ id: survey360Links.id });
  if (!updated) return 'lost';

  const [mail] = rowsOf<{ id: string; event_type: string; payload: Record<string, unknown> }>(
    await tx.execute(sql`SELECT id, event_type, payload FROM survey360_outbox
      WHERE event_type = 'survey360.answer_invitation' AND payload->>'linkId' = ${row.id}
        AND state = 'awaiting_credential' FOR UPDATE`),
  );
  if (!mail) throw new Error('凭据发放：链接没有等待中的邀请');
  const where = { tenantId, outboxId: mail.id, eventType: mail.event_type };
  const opened = openSealed(config, mail.payload['sealed'] as Sealed, where);
  const sealed = sealJson(config, { ...opened, serial: credential.serial, password: credential.password }, where);
  await tx
    .update(survey360Outbox)
    .set({ payload: { ...mail.payload, sealed }, state: 'pending' })
    .where(eq(survey360Outbox.id, mail.id));
  await recordSecurityEvent(tx, {
    tenantId,
    kind: 'credential_issued',
    occurredAt: now,
    linkId: row.id,
    activityId: row.activityId,
    credentialKeyVersion: credential.version,
  });
  return 'issued';
}

/** 失败记录：attempts + 1、只存错误码、释放认领（认领时间对得上才改，避免覆盖别的进程的认领）。返回新的失败次数。 */
async function recordFailure(db: Db, tenantId: string, row: Claimed, code: string): Promise<number | undefined> {
  return withTenant(db, tenantId, async (tx) => {
    const [updated] = rowsOf<{ attempts: number }>(
      await tx.execute(sql`UPDATE survey360_links SET credential_attempts = credential_attempts + 1,
          credential_error = ${code}, credential_claimed_at = NULL
        WHERE id = ${row.id}::uuid AND credential_state = 'pending'
          AND credential_claimed_at = ${row.claimedAt.toISOString()}::timestamptz
        RETURNING credential_attempts AS attempts`),
    );
    return updated?.attempts;
  });
}

/** 有界并发；任一项抛错后其余 worker 不再领新项（回退时不再继续生成、写回），错误原样抛出。 */
async function pool<T>(items: readonly T[], concurrency: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      try {
        await run(items[next++]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  // 等所有 worker 收尾再抛：不让失败后仍在进行的写回在函数返回之后才结束
  const results = await Promise.allSettled(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  const rejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (rejected) throw rejected.reason;
}

/** 启动时调用（server.ts）：只读全局登记，不遍历租户，也不跳过恢复中的租户。 */
export { assertNoKeyRollback };

/** 回退时放回认领、不记失败次数（不是这一行的错；配置纠正后下一轮正常重领）。 */
async function releaseClaim(db: Db, tenantId: string, row: Claimed): Promise<void> {
  await withTenant(db, tenantId, (tx) =>
    tx.execute(sql`UPDATE survey360_links SET credential_claimed_at = NULL
      WHERE id = ${row.id}::uuid AND credential_state = 'pending'
        AND credential_claimed_at = ${row.claimedAt.toISOString()}::timestamptz`),
  );
}

async function warnStale(db: Db, tenantId: string, now: Date, warn: NonNullable<MaintenanceHooks['warn']>) {
  const cutoff = new Date(now.getTime() - STALE_PENDING_MS);
  const [row] = await withTenant(db, tenantId, async (tx) =>
    rowsOf<{ count: number }>(
      await tx.execute(sql`SELECT count(*)::int AS count FROM survey360_links
        WHERE credential_state = 'pending' AND NOT revoked AND created_at < ${cutoff.toISOString()}::timestamptz`),
    ),
  );
  if (row && row.count > 0) warn('survey360.credential.pending_stale', { tenantId, count: row.count });
}

interface IssueContext {
  readonly options: MaintenanceOptions;
  readonly config: CredentialConfig;
  readonly now: Date;
  readonly hooks: MaintenanceHooks;
  readonly warn: NonNullable<MaintenanceHooks['warn']>;
  /** 本轮失败的行（冲突 / 写回出错）已释放认领，但留到下一轮再试，否则同一轮会反复重领。 */
  readonly failed: Set<string>;
  readonly report: MaintenanceReport;
}

async function issueTenant(db: Db, tenantId: string, options: MaintenanceOptions, report: MaintenanceReport) {
  const config = options.config ?? credentialConfig();
  const now = (options.clock ?? (() => new Date()))();
  const hooks = options.hooks ?? {};
  const warn = hooks.warn ?? defaultWarn;
  await warnStale(db, tenantId, now, warn);
  const lostBefore = report.lost;
  const context: IssueContext = { options, config, now, hooks, warn, failed: new Set<string>(), report };
  for (let round = 0; round < MAX_BATCHES; round += 1) {
    const claimed = await claim(tenantId, db, now, options.batchSize ?? BATCH_SIZE, context.failed);
    // 本轮有失败的行不参与剩余量判断。丢失认领时即使行已被其他实例处理，也不能复位。
    if (!claimed.length) return context.failed.size === 0 && report.lost === lostBefore;
    report.batches.push(claimed.length);
    try {
      await pool(claimed, options.kdfConcurrency ?? KDF_CONCURRENCY, (row) => issueRow(db, tenantId, row, context));
    } catch (error) {
      // 回退：本批认领一律放回（已写回的行不再是 pending，CAS 不会动它们），配置纠正后下一轮立即可领，不必等认领过期
      if (error instanceof KeyRollbackError) for (const row of claimed) await releaseClaim(db, tenantId, row);
      throw error;
    }
  }
  return false;
}

/** 一行：事务外生成与 KDF → 写回事务。写回失败记 attempts；回退除外，原样抛出，由上层放回认领并中止本轮。 */
async function issueRow(db: Db, tenantId: string, row: Claimed, context: IssueContext): Promise<void> {
  const { config, now, hooks, warn, failed, report } = context;
  const credential = await makeCredential(config, context.options.random);
  await hooks.beforeWriteBack?.(row.id);
  try {
    const outcome = await withTenant(db, tenantId, (tx) =>
      writeBack(tx, tenantId, row, credential, config, now, hooks),
    );
    if (outcome === 'issued') report.issued += 1;
    else report.lost += 1;
  } catch (error) {
    if (error instanceof KeyRollbackError) throw error;
    const code = pgErrorCode(error) === '23505' ? 'SERIAL_CONFLICT' : 'WRITE_FAILED';
    failed.add(row.id);
    context.options.sweep?.fail(error, tenantId);
    const attempts = await recordFailure(db, tenantId, row, code);
    if (attempts === undefined) logErrorCode(error);
    report.conflicts += 1;
    if (attempts !== undefined && attempts >= FAILING_ATTEMPTS) {
      warn('survey360.credential.issue_failing', { tenantId, linkId: row.id, attempts, code });
    }
  }
}

/** 清理：到期未清的锁定记 unlock、删空闲限频行、删过期 / 作废超过 24 小时的会话（设计 §3.2、§4.1、§5.4）。 */
async function cleanupTenant(
  db: Db,
  tenantId: string,
  now: Date,
  report: MaintenanceReport,
  limit: number,
  hooks: MaintenanceHooks,
) {
  const at = now.toISOString();
  // 三个独立的短事务，且都 SKIP LOCKED：登录按“IP 行 → 序列号 × IP 行 → 链接行”取锁，清理若在一个事务里先锁
  // 序列号 × IP 行、再去删被登录持有的 IP 行，就与登录形成等待环（第 1 轮审查 P2-3）。拆开后每个事务只持有
  // 自己这一类行，跳过正被登录占用的行（留给下一轮），不会反向等待登录。
  await withTenant(db, tenantId, async (tx) => {
    const expired = rowsOf<{ scope: string; key_hash: string; locked_until: Date | string }>(
      await tx.execute(sql`SELECT scope, key_hash, locked_until FROM survey360_login_throttle
        WHERE locked_until IS NOT NULL AND locked_until <= ${at}::timestamptz
        ORDER BY locked_until LIMIT ${limit} FOR UPDATE SKIP LOCKED`),
    );
    for (const lock of expired) {
      await recordSecurityEvent(tx, {
        tenantId,
        kind: 'unlock',
        occurredAt: now,
        scope: lock.scope,
        keyPrefix: lock.key_hash.slice(0, 8),
        detail: { unlockedAt: new Date(lock.locked_until).toISOString() },
      });
      await tx.execute(sql`UPDATE survey360_login_throttle SET locked_until = NULL, updated_at = ${at}::timestamptz
        WHERE scope = ${lock.scope} AND key_hash = ${lock.key_hash}`);
    }
    report.unlocked += expired.length;
    await hooks.duringCleanup?.();
  });
  // DELETE 带批量上限（ctid 子查询）：一轮删不完的留给下一轮，单个事务不会无限长
  const idle = new Date(now.getTime() - THROTTLE_IDLE_MS).toISOString();
  const throttle = await withTenant(db, tenantId, (tx) =>
    tx.execute(sql`DELETE FROM survey360_login_throttle WHERE ctid IN (
      SELECT ctid FROM survey360_login_throttle WHERE locked_until IS NULL AND updated_at < ${idle}::timestamptz
      LIMIT ${limit} FOR UPDATE SKIP LOCKED)`),
  );
  report.throttleDeleted += affected(throttle);
  const kept = new Date(now.getTime() - SESSION_REVOKED_KEEP_MS).toISOString();
  const sessions = await withTenant(db, tenantId, (tx) =>
    tx.execute(sql`DELETE FROM survey360_answer_sessions WHERE id IN (
      SELECT id FROM survey360_answer_sessions
      WHERE expires_at < ${at}::timestamptz OR (revoked_at IS NOT NULL AND revoked_at < ${kept}::timestamptz)
      LIMIT ${limit} FOR UPDATE SKIP LOCKED)`),
  );
  report.sessionsDeleted += affected(sessions);
  return { at, idle, kept };
}

// 复用清理时的三个截止点。普通快照读可见 SKIP LOCKED 跳过的行，未作废的 pending 也包括正被认领的行。
async function hasRemainingWork(db: Db, tenantId: string, cutoffs: Awaited<ReturnType<typeof cleanupTenant>>) {
  const { at, idle, kept } = cutoffs;
  try {
    const [row] = await withTenant(db, tenantId, async (tx) =>
      rowsOf<{ remaining: boolean }>(
        await tx.execute(sql`SELECT (
          EXISTS (SELECT 1 FROM survey360_links WHERE credential_state = 'pending' AND NOT revoked)
          OR EXISTS (SELECT 1 FROM survey360_login_throttle
            WHERE locked_until IS NOT NULL AND locked_until <= ${at}::timestamptz)
          OR EXISTS (SELECT 1 FROM survey360_login_throttle
            WHERE locked_until IS NULL AND updated_at < ${idle}::timestamptz)
          OR EXISTS (SELECT 1 FROM survey360_answer_sessions
            WHERE expires_at < ${at}::timestamptz OR (revoked_at IS NOT NULL AND revoked_at < ${kept}::timestamptz))
        ) AS remaining`),
      ),
    );
    return row?.remaining !== false;
  } catch {
    // 监控复核不可用时保留原计数，不改变业务结果。
    return true;
  }
}

/** 跑一轮（所有启用 / 停用租户，或 options.tenantId）。可重复执行；多实例靠 SKIP LOCKED 与认领 CAS 去重。 */
export async function runCredentialMaintenance(db: Db, options: MaintenanceOptions = {}): Promise<MaintenanceReport> {
  const report: MaintenanceReport = {
    issued: 0,
    conflicts: 0,
    lost: 0,
    batches: [],
    sessionsDeleted: 0,
    throttleDeleted: 0,
    unlocked: 0,
  };
  const now = (options.clock ?? (() => new Date()))();
  // 尽早失败：CURRENT 低于全局已登记最高版本就不认领、不做 KDF；协调边界仍是每次写回里的复核
  await assertNoKeyRollback(db, options.config ?? credentialConfig());
  for await (const tenantId of tenantIds(db, options.tenantId)) {
    try {
      const issuedAll = await issueTenant(db, tenantId, options, report);
      const limit = options.cleanupLimit ?? CLEANUP_LIMIT;
      const cutoffs = await cleanupTenant(db, tenantId, now, report, limit, options.hooks ?? {});
      if (options.sweep) {
        if (!issuedAll || (await hasRemainingWork(db, tenantId, cutoffs))) options.sweep.incomplete(tenantId);
        else options.sweep.complete(tenantId);
      }
    } catch (error) {
      throw tagTenant(error, tenantId);
    }
  }
  return report;
}

export interface CredentialMaintenanceScheduler {
  stop(): Promise<void>;
}

/** 进程内调度：每个间隔跑一轮；上一轮未结束时不叠加。出错只上报，下一轮重试（DEC-052）。 */
export function startCredentialMaintenanceScheduler(
  db: Db,
  options: {
    readonly intervalMs?: number;
    readonly clock?: () => Date;
    readonly monitor?: JobMonitor;
    readonly onError?: (error: unknown) => void;
  } = {},
): CredentialMaintenanceScheduler {
  const intervalMs = options.intervalMs ?? 60_000;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000)
    throw new RangeError('凭据维护间隔须为不小于 1000 的毫秒数');
  const monitor = options.monitor ?? createJobFailureMonitor(db);
  const onError = options.onError ?? logErrorCode;
  let running: Promise<void> | null = null;
  const tick = () => {
    if (running) return;
    running = monitoredSweep(db, monitor, 'survey360.credential-maintenance', (sweep) =>
      runCredentialMaintenance(db, { sweep, ...(options.clock ? { clock: options.clock } : {}) }),
    )
      .catch(onError)
      .finally(() => {
        running = null;
      });
  };
  const timer = setInterval(tick, intervalMs);
  tick();
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
