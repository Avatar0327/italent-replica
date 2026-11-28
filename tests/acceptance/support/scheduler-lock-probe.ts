/**
 * 共享定时器“遇忙锁不等待”的真 PG 判据（BE-16 16a-7 修补 r2）。
 *
 * 判定只由两个事实驱动，不靠墙钟：
 * - 红：另一条独立连接观察到调度器的某个会话在等持锁事务（pg_blocking_pids 含持锁 PID）；
 * - 绿：调度器一轮（stop()）在持锁事务释放之前就已经结束。
 * 外层 Vitest 超时只防挂死：超时 / 断言失败时输出诊断并释放持锁事务，让调度器收尾、测试库能删。
 */
import { createPgDb, sql, withTenant, type Db } from '@italent/db';
import { createTestDb } from '@italent/testkit';
import { onTestFailed } from 'vitest';
import { startEmploymentActivationScheduler } from '../../../apps/api/src/modules/employment/activation-scheduler.js';
import { rowsOf } from '../../../apps/api/src/modules/employment/record-store.js';

export const realPostgres = Boolean(process.env.TEST_DATABASE_URL);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface BlockedSession {
  readonly pid: number;
  readonly query: string;
}

/** 独立库：去掉同文件其他租户的调度负载，也让“库内会话”只剩本用例的调度器与观察者。 */
export async function withDedicatedDb<T>(body: (db: Db) => Promise<T>): Promise<T> {
  const handle = await createTestDb();
  try {
    return await body(handle.db);
  } finally {
    await handle.close();
  }
}

/** 持锁事务：取员工行锁（与调度同强度 FOR NO KEY UPDATE），PID 与库名在同一事务内读出。 */
async function holdEmployee(db: Db, tenantId: string, employeeId: string) {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let ready: (value: { pid: number; database: string }) => void = () => undefined;
  const started = new Promise<{ pid: number; database: string }>((resolve) => (ready = resolve));
  const done = withTenant(db, tenantId, async (tx) => {
    await tx.execute(sql`SELECT 1 FROM employment_employees
      WHERE tenant_id = ${tenantId} AND id = ${employeeId}::uuid FOR NO KEY UPDATE`);
    const [session] = rowsOf<{ pid: number; database: string }>(
      await tx.execute(sql`SELECT pg_backend_pid() AS pid, current_database() AS database`),
    );
    ready(session!);
    await gate;
  });
  // 取锁失败时 started 永远不会兑现：让失败直接冒出来，而不是卡在等 PID
  const session = await Promise.race([started, done.then(() => Promise.reject(new Error('持锁事务提前结束')))]);
  return { ...session, release, done };
}

/** 独立单连接观察者：不借主池（调度器会占满它），并在调度启动前先连通。 */
async function openObserver(database: string) {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `/${database}`;
  const handle = createPgDb(url.toString(), { max: 1, applicationName: 'be16-lock-observer' });
  await handle.db.execute(sql`SELECT 1`);
  return {
    /** 正在等 pid 所持锁的会话（wait_event_type = Lock）。 */
    async waitingOn(pid: number): Promise<BlockedSession[]> {
      return rowsOf<BlockedSession>(
        await handle.db.execute(sql`SELECT pid, left(query, 160) AS query FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND ${pid}::int = ANY(pg_blocking_pids(pid))`),
      );
    },
    async sessions() {
      return rowsOf<Record<string, unknown>>(
        await handle.db.execute(sql`SELECT pid, state, wait_event_type, wait_event, left(query, 120) AS query
          FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() ORDER BY pid`),
      );
    },
    close: () => handle.close(),
  };
}

export interface RoundVerdict {
  /** 观察到的、在等持锁事务的调度器会话；空表示没有人被拖住。 */
  readonly blocked: BlockedSession[];
  /** stop() 是否在持锁事务释放之前就完成。 */
  readonly finished: boolean;
  readonly errors: unknown[];
}

/**
 * 某员工行锁被 HR 事务持有期间，跑一轮真实调度器（startEmploymentActivationScheduler + stop）。
 * `assertWhileHeld` 在持锁事务仍未释放时执行（读状态不碰这把锁）；返回后释放持锁事务。
 * 返回释放后的收尾函数，供用例在“释放后下一轮”里继续使用同一把锁的持有者信息。
 */
export async function roundWhileEmployeeHeld(
  target: { readonly db: Db; readonly tenantId: string; readonly employeeId: string; readonly clock: () => Date },
  assertWhileHeld: (verdict: RoundVerdict) => Promise<void>,
): Promise<void> {
  const held = await holdEmployee(target.db, target.tenantId, target.employeeId);
  const observer = await openObserver(held.database);
  let stopped: Promise<void> = Promise.resolve();
  let lastBlocked: BlockedSession[] = [];
  onTestFailed(async () => {
    // 超时或断言失败：先留诊断，再放锁让调度器收尾
    console.error(
      `[scheduler-lock-probe] 持锁 pid=${held.pid} 库=${held.database} 最近一次观察到的等锁会话=${JSON.stringify(lastBlocked)}`,
    );
    console.error(`[scheduler-lock-probe] 库内会话=${JSON.stringify(await observer.sessions().catch(() => []))}`);
    held.release();
  });
  try {
    const errors: unknown[] = [];
    let finished = false;
    stopped = startEmploymentActivationScheduler(target.db, {
      clock: target.clock,
      onError: (error) => errors.push(error),
    })
      .stop()
      .then(() => {
        finished = true;
      });
    // 等锁是确定的失败（锁在 release 之前不会放）；单纯负载慢则一直看到没人等，直到 stop() 自行完成
    for (;;) {
      lastBlocked = await observer.waitingOn(held.pid);
      if (lastBlocked.length || finished) break;
      await pause(20);
    }
    await assertWhileHeld({ blocked: lastBlocked, finished, errors });
  } finally {
    held.release();
    await held.done;
    await stopped;
    await observer.close();
  }
}
