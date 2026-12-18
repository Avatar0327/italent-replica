/** BE-11e-2 第 4 轮 P2-1：审批编辑与外部职位版本更新在两个 PG 事务内交错。 */
import { randomUUID } from 'node:crypto';
import { commandLedger, eq, orgAdjustmentPositionItems, type Db, type Tx, type sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { estWorld } from './AC-OA-11e-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { BASE, expectError, only } from './AC-OA-head-support.js';

const testDb = useTestDb();

function afterParentRead(db: Db, parentId: () => string, barrier: () => Promise<void>) {
  let hits = 0;
  const wrapped = new Proxy(db, {
    get(target, key, receiver) {
      if (key !== 'transaction') return Reflect.get(target, key, receiver);
      return (work: (tx: Tx) => Promise<unknown>) =>
        target.transaction((tx) =>
          work(
            new Proxy(tx, {
              get(inner, member, innerReceiver) {
                if (member !== 'execute') return Reflect.get(inner, member, innerReceiver);
                return async (query: ReturnType<typeof sql>) => {
                  const result = await inner.execute(query);
                  const chunks = query.queryChunks;
                  const text = (chunks[0] as { value?: string[] } | undefined)?.value?.join('') ?? '';
                  if (
                    text.includes('SELECT v.id, v.org_id, v.direct, v.dotted') &&
                    chunks.includes(`{${parentId()}}`)
                  ) {
                    hits += 1;
                    await barrier();
                  }
                  return result;
                };
              },
            }) as Tx,
          ),
        );
    },
  });
  return { db: wrapped, hits: () => hits };
}

it.skipIf(!process.env.TEST_DATABASE_URL).each([
  ['edit', 'separate'],
  ['approve', 'with_approve'],
] as const)(
  '%s 审批批量改名：上级职位首判 A、第二事务改到 B，台账保存 A；保留 A 可重放，撤 A 后原键 403',
  async (action, editMode) => {
    const { db } = testDb();
    let parentId = '';
    let move: (() => Promise<unknown>) | undefined;
    const traced = afterParentRead(
      db,
      () => parentId,
      async () => {
        const commit = move;
        move = undefined;
        await commit?.();
      },
    );
    const nodes = oaNodes([{ editMode, editableFields: ['positionItems.name'] }]);
    const w = await estWorld(traced.db, `r4-position-anchor-${action}`, {}, { nodes });
    const target = await w.orgOn('目标组织', w.a, '2020-01-01');
    const parent = await w.position(w.a, '合成上级职位');
    const made = await w.call('POST', `${BASE}/${w.view.id}/position-items`, {
      ifMatch: (await w.stored(w.view.id))!.revision,
      body: { adjustType: 1, name: '调整中职位', postId: w.post.id, orgId: target, parentPositionId: parent.id },
    });
    expect(made.status, await made.clone().text()).toBe(201);
    const itemId = ((await made.json()) as { items: { id: string }[] }).items[0]!.id;
    await w.submitted(w.view.id);
    const view = await w.instance(w.view.id);
    const task = view.tasks.find((row) => row.assigneeUserId === w.hrbp.userId && row.status === 'pending')!;
    const idempotencyKey = randomUUID();
    const name = '审批后名称';
    const fields = { 'positionItems.name': [{ itemId, value: name }] };
    const body = action === 'approve' ? { comment: '合成意见', fields } : { fields };
    const send = () =>
      w.call(
        'POST',
        `/api/tenant/approval/tasks/${task.id}/${action}`,
        { ifMatch: view.revision, idempotencyKey, body },
        w.hrbp.userId,
      );

    w.access.position = only(target, w.a);
    parentId = parent.id;
    move = async () => {
      const moved = await w.editPosition(parent.id, { orgId: w.b });
      expect(moved.orgId).toBe(w.b);
    };
    const first = await send();
    expect(first.status, await first.clone().text()).toBe(200);
    expect(traced.hits()).toBeGreaterThan(0);
    expect(move).toBeUndefined();

    const [receipt, stored] = await w.inTenant(async (tx) => {
      const [receipt] = await tx.select().from(commandLedger).where(eq(commandLedger.commandId, idempotencyKey));
      const [stored] = await tx
        .select()
        .from(orgAdjustmentPositionItems)
        .where(eq(orgAdjustmentPositionItems.id, itemId));
      return [receipt!, stored!] as const;
    });
    expect(stored.name).toBe(name);
    expect(receipt.responseBody).toMatchObject({
      editRecords: [{ section: 'position', basis: { anchors: [target, w.a] } }],
    });

    const kept = await send();
    expect(kept.status, await kept.clone().text()).toBe(200);
    expect(await kept.json()).toEqual(await first.json());
    w.access.position = only(target, w.b);
    await expectError(await send(), 403, 'FORBIDDEN');
  },
);
