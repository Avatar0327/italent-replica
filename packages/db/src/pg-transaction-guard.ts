/**
 * F-632：postgres@3.4.9（及 3.4.10 / 3.4.11，上游未修）在事务内连接被服务端终止后的两个缺陷：
 * 1. 事务回调随后抛错（或在保存点内抛错）时，驱动对已关闭的连接发 `rollback`，该查询永远不返回，
 *    还会把连接置成“有未完成查询”，之后分到这个连接的请求全部挂起，连接池永久少一个连接；
 * 2. 回调失败后 rollback 本身没有超时，网络冻结时请求一直挂到上层超时。
 * 这里只包装驱动的 `begin` / `savepoint`，不改上游代码：连接已失效就不再让驱动补发 rollback / commit
 * （请求由驱动自己的连接关闭信号以 CONNECTION_CLOSED 返回）；rollback 超过期限以回调的原始错误返回。
 */

/**
 * 回调失败后等 rollback 的期限。正常 rollback 是毫秒级；5 秒覆盖网络抖动，又远短于常见的反向代理 / 客户端 30 秒超时。
 * 不做成配置项（DEC-402）。
 */
export const ROLLBACK_SETTLE_TIMEOUT_MS = 5_000;

type ScopeFn = (sql: unknown) => unknown;
type Runner = (fn: ScopeFn) => Promise<unknown>;
type PgClient = {
  begin: (...args: never[]) => unknown;
  unsafe: (query: string) => { execute: () => Promise<unknown> };
  options: { max: number };
};
type TxSql = { savepoint?: (...args: unknown[]) => Promise<unknown> };
/** 一个顶层事务共享一份：驱动已确认连接失效后置位。 */
type TxState = { lost: boolean };

const LOST_CODES = new Set(['ECONNRESET', 'EPIPE', '57P01', '57P02', '57P03', '08003', '08006']);

/** 沿 cause 链判断是否连接失效（drizzle 会把驱动错误包进 DrizzleQueryError）。 */
export function isConnectionLost(error: unknown): boolean {
  for (let e = error as { code?: unknown; cause?: unknown } | undefined, depth = 0; e && depth < 5; depth++) {
    const code = typeof e.code === 'string' ? e.code : '';
    if (code.startsWith('CONNECTION_') || LOST_CODES.has(code)) return true;
    e = e.cause as typeof e;
  }
  return false;
}

const never = () => new Promise<never>(() => undefined);

/** 执行 run（驱动的 begin / savepoint），回调包一层：失效时不让驱动补发 rollback，失败后的 rollback 限时。 */
function guarded(run: Runner, fn: ScopeFn, state: TxState): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armDeadline = (error: unknown) => {
      timer ??= setTimeout(() => reject(error), ROLLBACK_SETTLE_TIMEOUT_MS);
    };
    const wrapped: ScopeFn = async (sql) => {
      patchSavepoint(sql as TxSql, state);
      try {
        const result = await fn(sql);
        // 已失效：驱动会对死连接发 commit，永远不返回；请求早已由连接关闭信号返回
        return state.lost ? never() : result;
      } catch (error) {
        if (state.lost || isConnectionLost(error)) state.lost = true;
        // 失效或 rollback 将要发出：限时，到点以原始错误返回
        armDeadline(error);
        return state.lost ? never() : Promise.reject(error);
      }
    };
    run(wrapped)
      .then(resolve, (error: unknown) => {
        if (isConnectionLost(error)) state.lost = true;
        reject(error);
      })
      .finally(() => clearTimeout(timer));
  });
}

/** 保存点：驱动把 savepoint 挂在事务 sql 上，drizzle 的嵌套事务走它。 */
function patchSavepoint(sql: TxSql, state: TxState) {
  const original = sql.savepoint;
  if (typeof original !== 'function') return;
  sql.savepoint = (...args) => {
    const fn = args.at(-1);
    if (typeof fn !== 'function') return original.apply(sql, args);
    return guarded((wrapped) => original.apply(sql, [...args.slice(0, -1), wrapped]), fn as ScopeFn, state);
  };
}

/**
 * 驱动缺陷 3：连接在查询进行中被服务端终止时，致命错误（57P01）残留在连接对象上，重连后第一条查询
 * 会被这条陈旧错误拒绝（该查询并未发出）。池里每个连接各发一条探针，让已关闭的连接把它消耗掉，
 * 避免它落到下一个真实请求头上；探针失败一律忽略。
 */
function flushClosedConnections(client: PgClient) {
  for (let i = 0; i < client.options.max; i++)
    client
      .unsafe('select 1')
      .execute()
      .catch(() => undefined);
}

/** 包装 postgres.js 客户端的 `begin`（就地替换，drizzle 每次调用时再取）。 */
export function guardTransactions<T extends PgClient>(client: T): T {
  const original = client.begin as unknown as (...args: unknown[]) => Promise<unknown>;
  (client as { begin: unknown }).begin = (...args: unknown[]) => {
    const fn = args.at(-1);
    if (typeof fn !== 'function') return original.apply(client, args);
    const state: TxState = { lost: false };
    return guarded((wrapped) => original.apply(client, [...args.slice(0, -1), wrapped]), fn as ScopeFn, state).catch(
      (error: unknown) => {
        // 此刻驱动已确认连接关闭，该连接在 closed 队列里
        if (isConnectionLost(error)) flushClosedConnections(client);
        throw error;
      },
    );
  };
  return client;
}
