/**
 * 语句计数器：数一个库句柄（含事务、保存点内）经 drizzle 会话发出的全部语句——execute、查询构造器、写入构造器都算。
 * 只在读取前后取差，造数不计。F-648 第 4 轮 P2-4：此前的计数只数 execute，真实授权器里大量走查询构造器，数不到。
 * 第 6 轮 P2-4：同时记下每条语句的文本，用来比对两条路径“读了哪些表”（tablesOf），不比耗时。
 * 第 7 轮 P2-4：再记下每条语句的参数（calls），用来把真实路径发出的语句原样用 EXPLAIN (ANALYZE) 重跑，比对读取行数。
 */
import type { Db } from '@italent/db';

type Wrapped = object;
type SqlCall = { sql: string; params: unknown[] };
type Observer = {
  matches: (call: SqlCall) => boolean;
  plan?: (raw: unknown) => void;
  result?: (call: SqlCall, raw: unknown) => void;
};

export function countStatements(db: Db, observe?: Observer) {
  let count = 0;
  const texts: string[] = [];
  const calls: SqlCall[] = [];
  const observed = Symbol();
  const wrapSession = (session: Wrapped): Wrapped =>
    new Proxy(session, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, target);
        if (key === 'prepareQuery' && typeof value === 'function')
          return (...args: unknown[]) => {
            count += 1;
            const query = args[0] as { sql?: string; params?: unknown[] } | undefined;
            texts.push(query?.sql ?? '');
            const call = { sql: query?.sql ?? '', params: query?.params ?? [] };
            calls.push(call);
            const prepared = value.apply(target, args);
            if (!observe?.matches(call) || Reflect.get(prepared, observed)) return prepared;
            return new Proxy(prepared, {
              get(statement, name) {
                if (name === observed) return true;
                const member = Reflect.get(statement, name, statement);
                if (name !== 'execute' || typeof member !== 'function') return member;
                return async (...parameters: unknown[]) => {
                  if (observe.plan) {
                    const explain = value.call(
                      target,
                      {
                        ...call,
                        sql: `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${call.sql}`,
                      },
                      undefined,
                      undefined,
                      false,
                    );
                    observe.plan(await explain.execute(...parameters));
                  }
                  const result = await member.apply(statement, parameters);
                  observe.result?.(call, result);
                  return result;
                };
              },
            });
          };
        if (key === 'transaction' && typeof value === 'function')
          return (run: (inner: Wrapped) => unknown, ...rest: unknown[]) =>
            value.call(receiver, (inner: Wrapped) => run(wrap(inner)), ...rest);
        return typeof value === 'function' ? value.bind(receiver) : value;
      },
    });
  const wrap = <T extends Wrapped>(target: T): T =>
    new Proxy(target, {
      get(obj, key, receiver) {
        const value = Reflect.get(obj, key, obj);
        if (key === 'session') return wrapSession(value as Wrapped);
        if (key === 'transaction' && typeof value === 'function')
          return (run: (inner: Wrapped) => unknown, ...rest: unknown[]) =>
            value.call(receiver, (inner: Wrapped) => run(wrap(inner)), ...rest);
        return typeof value === 'function' ? value.bind(receiver) : value;
      },
    });
  return {
    db: wrap(db as unknown as Wrapped) as unknown as Db,
    count: () => count,
    statements: () => [...texts],
    calls: () => [...calls],
  };
}

/** 一组语句读到（FROM / JOIN）的表名，去重排序。只认带标识符的 FROM / JOIN，子查询、函数与 JOIN LATERAL 不算。 */
export function tablesOf(statements: readonly string[]): string[] {
  const names = new Set<string>();
  for (const text of statements)
    for (const m of text.matchAll(/\b(?:from|join)\s+(?!lateral\b)"?([a-z_][a-z0-9_]*)"?/gi))
      names.add(m[1]!.toLowerCase());
  return [...names].sort();
}
