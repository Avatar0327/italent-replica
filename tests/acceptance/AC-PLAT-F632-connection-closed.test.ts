/**
 * F-632：postgres@3.4.9 在事务内连接被服务端终止后，事务封装不得让池里的连接永久挂起。
 * 只有真 PG 能复现：PGlite 是进程内单连接，没有可被 pg_terminate_backend 终止的服务端会话，
 * 也没有可冻结的网络连接，所以本文件在 PGlite 模式下整体跳过。
 */
import { createPgDb, sql, type DbHandle } from '@italent/db';
import { testDbMode } from '@italent/testkit';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL ?? '';
const settle = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([
    promise.then(
      (value) => ({ state: 'ok' as const, value }),
      (error: unknown) => ({ state: 'error' as const, error }),
    ),
    new Promise<{ state: 'hang' }>((resolve) => setTimeout(() => resolve({ state: 'hang' }), ms)),
  ]);
const codeOf = (error: unknown): string | undefined => {
  for (let e = error as { code?: string; cause?: unknown } | undefined; e; e = e.cause as typeof e)
    if (typeof e.code === 'string' && e.code.startsWith('CONNECTION_')) return e.code;
  return undefined;
};

describe.skipIf(testDbMode() !== 'pg')('AC-PLAT-F632 事务内连接被服务端终止（真 PG）', () => {
  const handles: DbHandle[] = [];
  afterEach(async () => {
    await Promise.all(handles.splice(0).map((handle) => settle(handle.close(), 2_000)));
  });
  const open = (max: number) => {
    const handle = createPgDb(url, { max });
    handles.push(handle);
    return handle;
  };
  const backendPid = async (db: DbHandle['db']) =>
    ((await db.execute(sql`select pg_backend_pid() as pid`)) as unknown as { pid: number }[])[0]!.pid;
  // drizzle 的 execute 是惰性的，必须 await 才会真正发出；管理连接独立于被测连接池
  const terminate = async (pid: number) => {
    await open(1).db.execute(sql`select pg_terminate_backend(${pid})`);
  };

  it.each([1, 3])(
    '事务进行中连接被终止：请求限时以连接错误返回，随后连接池（max=%i）的查询与事务正常',
    async (max) => {
      const { db } = open(max);
      const outcome = await settle(
        db.transaction(async (tx) => {
          const pid = await backendPid(tx);
          setTimeout(() => void terminate(pid), 200);
          await tx.execute(sql`select pg_sleep(30)`);
        }),
        5_000,
      );
      expect(outcome.state).toBe('error');
      expect(codeOf((outcome as { error: unknown }).error)).toMatch(/^CONNECTION_/);

      const next = await settle(db.execute(sql`select 1 as x`), 3_000);
      expect(next).toEqual({ state: 'ok', value: [{ x: 1 }] });
      const nextTx = await settle(
        db.transaction((tx) => tx.execute(sql`select 2 as x`)),
        3_000,
      );
      expect(nextTx).toEqual({ state: 'ok', value: [{ x: 2 }] });
    },
    30_000,
  );

  it('保存点内连接被终止：同样限时返回，连接池可继续使用', async () => {
    const { db } = open(1);
    const outcome = await settle(
      db.transaction(async (tx) => {
        const pid = await backendPid(tx);
        setTimeout(() => void terminate(pid), 200);
        await tx.transaction((inner) => inner.execute(sql`select pg_sleep(30)`));
      }),
      5_000,
    );
    expect(outcome.state).toBe('error');
    expect(codeOf((outcome as { error: unknown }).error)).toMatch(/^CONNECTION_/);
    expect(await settle(db.execute(sql`select 1 as x`), 3_000)).toEqual({ state: 'ok', value: [{ x: 1 }] });
  }, 30_000);

  it('连接已被终止、请求已返回之后业务回调才抛错：迟到的 rollback 不得毒化连接', async () => {
    const { db } = open(1);
    let lateThrow!: () => void;
    const outcome = await settle(
      db.transaction(async (tx) => {
        const pid = await backendPid(tx);
        await terminate(pid);
        await new Promise<void>((resolve) => (lateThrow = resolve));
        throw new Error('late business error');
      }),
      5_000,
    );
    expect(outcome.state).toBe('error');
    lateThrow();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await settle(db.execute(sql`select 1 as x`), 3_000)).toEqual({ state: 'ok', value: [{ x: 1 }] });
  }, 30_000);

  it('连接正常时业务错误照常回滚并原样抛出，不受限时兜底影响', async () => {
    const { db } = open(1);
    const business = new Error('business failure');
    const started = Date.now();
    const outcome = await settle(
      db.transaction(async (tx) => {
        await tx.execute(sql`select 1`);
        throw business;
      }),
      3_000,
    );
    expect(outcome).toEqual({ state: 'error', error: business });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await settle(db.execute(sql`select 1 as x`), 3_000)).toEqual({ state: 'ok', value: [{ x: 1 }] });
  });

  it.each(['顶层', '保存点'])(
    '连接正常时%s抛 ECONNRESET：原样返回、实际回滚且连接池可复用',
    async (scope) => {
      const { db } = open(1);
      const observer = open(1).db;
      const business = Object.assign(new Error('external service failure'), { code: 'ECONNRESET' });
      let pid: number | undefined;
      const fail = async (tx: DbHandle['db']) => {
        await tx.execute(sql`select pg_advisory_xact_lock(pg_backend_pid(), 632)`);
        throw business;
      };

      try {
        const outcome = await settle(
          db.transaction(async (tx) => {
            pid = await backendPid(tx);
            return scope === '顶层' ? fail(tx) : tx.transaction(fail);
          }),
          3_000,
        );
        expect.soft(outcome.state).toBe('error');
        if (outcome.state === 'error') expect.soft(outcome.error).toBe(business);
        const activity = await observer.execute(sql`
        select state, exists (
          select 1 from pg_locks where pid = ${pid} and locktype = 'advisory' and granted
        ) as locked
        from pg_stat_activity where pid = ${pid}
      `);
        expect.soft([...activity]).toEqual([{ state: 'idle', locked: false }]);
        expect(await settle(backendPid(db), 3_000)).toEqual({ state: 'ok', value: pid });
      } finally {
        if (pid !== undefined) await observer.execute(sql`select pg_terminate_backend(${pid})`);
      }
    },
    15_000,
  );

  it('外层捕获保存点的 ECONNRESET 后能继续查询并提交', async () => {
    const { db } = open(1);
    const business = Object.assign(new Error('external service failure'), { code: 'ECONNRESET' });
    let pid: number | undefined;

    try {
      const outcome = await settle(
        db.transaction(async (tx) => {
          pid = await backendPid(tx);
          await expect(
            tx.transaction(async (inner) => {
              await inner.execute(sql`select pg_advisory_xact_lock(pg_backend_pid(), 632)`);
              throw business;
            }),
          ).rejects.toBe(business);
          const locks = await tx.execute(sql`
            select exists (
              select 1 from pg_locks where pid = pg_backend_pid() and locktype = 'advisory' and granted
            ) as locked
          `);
          expect([...locks]).toEqual([{ locked: false }]);
          return '已提交';
        }),
        7_000,
      );
      expect(outcome).toEqual({ state: 'ok', value: '已提交' });
      expect(await settle(backendPid(db), 3_000)).toEqual({ state: 'ok', value: pid });
    } finally {
      if (pid !== undefined) await terminate(pid);
    }
  }, 15_000);

  it('rollback 发出后服务端不再应答（网络冻结）：请求在限定时间内以回调的原始错误返回', async () => {
    const target = new URL(url);
    const sockets: Socket[] = [];
    let frozen = false;
    const proxy: Server = createServer((client) => {
      const upstream = connect(Number(target.port || 5432), target.hostname);
      sockets.push(client, upstream);
      const pipe = (from: Socket, to: Socket) =>
        from.on('data', (chunk) => !frozen && to.write(chunk)).on('error', () => to.destroy());
      pipe(client, upstream);
      pipe(upstream, client);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    try {
      const viaProxy = new URL(url);
      viaProxy.hostname = '127.0.0.1';
      viaProxy.port = String((proxy.address() as { port: number }).port);
      const handle = createPgDb(viaProxy.toString(), { max: 1 });
      handles.push(handle);
      const business = new Error('business failure');
      const outcome = await settle(
        handle.db.transaction(async (tx) => {
          await tx.execute(sql`select 1`);
          frozen = true; // 回调失败后 postgres.js 发出的 rollback 永远等不到回应
          throw business;
        }),
        15_000,
      );
      expect(outcome).toEqual({ state: 'error', error: business });
    } finally {
      sockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => proxy.close(resolve));
    }
  }, 30_000);
});
