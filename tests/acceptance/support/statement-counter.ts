/**
 * 语句计数器：数一个库句柄（含事务、保存点内）经 drizzle 会话发出的全部语句——execute、查询构造器、写入构造器都算。
 * 只在读取前后取差，造数不计。F-648 第 4 轮 P2-4：此前的计数只数 execute，真实授权器里大量走查询构造器，数不到。
 */
import type { Db } from '@italent/db';

type Wrapped = object;

export function countStatements(db: Db) {
  let count = 0;
  const wrapSession = (session: Wrapped): Wrapped =>
    new Proxy(session, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, target);
        if (key === 'prepareQuery' && typeof value === 'function')
          return (...args: unknown[]) => {
            count += 1;
            return value.apply(target, args);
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
  return { db: wrap(db as unknown as Wrapped) as unknown as Db, count: () => count };
}
