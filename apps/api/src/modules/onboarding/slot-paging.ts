import { withTenant, type Db, type Tx } from '@italent/db';
import { rethrowTagged } from './tenant-tag.js';

/** 定时槽按阶段 id 游标翻页：忙锁跳过的作业不动状态，固定取前 N 条会让窗口外的作业一直排不上（DEC-385）。 */
export async function* slotPages<T extends { id: string }>(
  db: Db,
  tenantId: string,
  fetch: (tx: Tx, after: string | null) => PromiseLike<T[]>,
): AsyncGenerator<T> {
  for (let after: string | null = null; ;) {
    const cursor: string | null = after;
    const page: T[] = await withTenant(db, tenantId, async (tx) => fetch(tx, cursor)).catch(rethrowTagged(tenantId));
    if (!page.length) return;
    after = page.at(-1)!.id;
    yield* page;
  }
}
