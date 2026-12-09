import { sql, type Tx } from '@italent/db';

type Session = {
  prepareQuery: (...args: unknown[]) => unknown;
  transaction: (run: (inner: { session: Session }) => unknown, ...rest: unknown[]) => unknown;
};

/**
 * 语句数补齐（F-648 第 4 轮 P2-4）：把一段读取包进来，结束时若发出的语句不足 floor 条，补发 `SELECT 1` 到 floor 条。
 * 用在确认链接候选入口：“没有可用账号 / 没有查看权”（授权器在陌生账号上很快返回）与“账号有效、有查看权、范围为空”
 * （继续查范围授权与规则）在库里的语句条数相同。floor 取高于常见空范围账号的条数；超过 floor 的账号（规则很多）不补，
 * 那是真实有范围的账号，不属于“没有候选”的两类。
 * 计数挂在事务会话的 prepareQuery 上（execute 与查询构造器都经过它），含保存点；结束即还原，不改变语句本身。
 */
export async function withStatementFloor<T>(tx: Tx, floor: number, run: () => Promise<T>): Promise<T> {
  let issued = 0;
  const restore = count((tx as unknown as { session: Session }).session, () => (issued += 1));
  let result: T;
  try {
    result = await run();
  } finally {
    restore();
  }
  for (; issued < floor; issued += 1) await tx.execute(sql`SELECT 1`);
  return result;
}

/** 在会话上挂计数；保存点开出的内层会话同样挂上（只在回调期间）。返回还原函数。 */
function count(session: Session, tick: () => void): () => void {
  const { prepareQuery, transaction } = session;
  session.prepareQuery = (...args) => {
    tick();
    return prepareQuery.apply(session, args);
  };
  session.transaction = (inner, ...rest) =>
    transaction.call(
      session,
      (nested: { session: Session }) => {
        const restoreNested = count(nested.session, tick);
        try {
          return inner(nested);
        } finally {
          restoreNested();
        }
      },
      ...rest,
    );
  return () => {
    session.prepareQuery = prepareQuery;
    session.transaction = transaction;
  };
}
