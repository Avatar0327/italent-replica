/**
 * BE-11e-2 第 2 轮 P2-3（DEC-1152 / DEC-1016）：审批人编辑职位明细批，范围外真实行与陌生 ID 的响应原文、状态码与查询条数都相同：
 * ① 同一行既给 orgId 又给 itemRef（互斥引用）：纯载荷校验先于查行，真实行与陌生 ID 同一错误；
 * ② 合法载荷：真实行带职位基线时的范围查询与陌生 ID 走同一条整批查询序列，不因“缺行短路”少发语句。
 */
import { randomUUID } from 'node:crypto';
import type { Tx } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { oaNodes } from './AC-OA-approval-support.js';
import { estWorld } from './AC-OA-11e-support.js';
import { BASE, only } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';

const testDb = useTestDb();
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const STARTERS = new Set(['execute', 'select', 'selectDistinct', 'insert', 'update', 'delete']);

/** 数事务里发起的语句条数（execute 与查询构造器各算一条）；夹具搭建也经过它，每次请求前先 reset。 */
function counted(db: ReturnType<typeof testDb>['db']) {
  let count = 0;
  const wrap = (tx: Tx): Tx =>
    new Proxy(tx, {
      get: (target, key, receiver) => {
        const value = Reflect.get(target, key, receiver) as unknown;
        if (typeof key !== 'string' || !STARTERS.has(key) || typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          count += 1;
          return (value as (...rest: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  const proxy = new Proxy(db, {
    get: (target, key, receiver) => {
      const value = Reflect.get(target, key, receiver) as unknown;
      if (key !== 'transaction') return value;
      return (run: (tx: Tx) => Promise<unknown>, ...rest: unknown[]) =>
        (value as (...args: unknown[]) => unknown).call(target, (tx: Tx) => run(wrap(tx)), ...rest);
    },
  });
  return { db: proxy, reset: () => (count = 0), count: () => count };
}

async function scene(label: string, hiddenKind: 'new' | 'baseline') {
  const meter = counted(testDb().db);
  const nodes = oaNodes([{ editableFields: ['positionItems.name', 'positionItems.orgId'] }]);
  const w = await estWorld(meter.db, label, {}, { nodes });
  const add = async (body: object) => {
    const res = await w.call('POST', `${BASE}/${w.view.id}/position-items`, {
      ifMatch: (await w.stored(w.view.id))!.revision,
      body,
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { items: { id: string }[] }).items[0]!.id;
  };
  const hiddenOrg = (await w.item(w.view.id, newOrg(w.b, { code: `POS-${randomUUID()}` }))).items[0]!.id;
  const hidden =
    hiddenKind === 'new'
      ? await add({ adjustType: 1, name: '合成职位', postId: w.post.id, orgItemId: hiddenOrg })
      : await add({ adjustType: 2, targetPositionId: (await w.position(w.b, '范围外职位')).id });
  await w.submitted(w.view.id);
  w.access.position = only(w.a, w.view.approvalSubjectOrgId);
  const edit = async (fields: Record<string, unknown>) => {
    meter.reset();
    const res = await w.act(w.view.id, w.hrbp, 'edit', { fields });
    return { status: res.status, text: (await res.text()).replace(UUID, '<id>'), queries: meter.count() };
  };
  return { hidden, hiddenOrg, edit };
}

it('P2-3 互斥组织引用：范围外真实行与陌生 ID 同一响应、同一查询条数', async () => {
  const run = async (label: string, real: boolean) => {
    const { hidden, hiddenOrg, edit } = await scene(label, 'new');
    const itemId = real ? hidden : randomUUID();
    return edit({
      'positionItems.orgId': [
        { itemId, value: randomUUID() },
        { itemId, value: { itemRef: hiddenOrg } },
      ],
    });
  };
  const [real, stranger] = [await run('e2r2-excl-real', true), await run('e2r2-excl-stranger', false)];
  expect(real.status, real.text).toBe(400);
  expect(stranger).toEqual(real);
});

it('P2-3 合法载荷：带职位基线的范围外真实行与陌生 ID 同一响应、同一查询条数', async () => {
  const run = async (label: string, real: boolean) => {
    const { hidden, edit } = await scene(label, 'baseline');
    return edit({ 'positionItems.name': [{ itemId: real ? hidden : randomUUID(), value: 'E2R2-改名' }] });
  };
  const [real, stranger] = [await run('e2r2-uniform-real', true), await run('e2r2-uniform-stranger', false)];
  expect(real.status, real.text).toBe(400);
  expect(stranger).toEqual(real);
});
