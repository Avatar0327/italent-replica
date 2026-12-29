/** DEC-1534② 整单刷新只能写正式事务判过范围的职位版本。 */
import { randomUUID } from 'node:crypto';
import { sql, type Tx } from '@italent/db';
import { addDays } from '@italent/domain';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { updateJobObject } from '../../apps/api/src/modules/job/write-service.js';
import { deactivationWorld } from './AC-OA-33-support.js';
import { ALL, BASE, bodyOf, expectError, only } from './AC-OA-head-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { withHeldLock } from './support/pg-interleave.js';

const testDb = useTestDb();

async function fixture() {
  const w = await deactivationWorld(testDb().db, 'oa26-position');
  const { id, effectiveDate } = w.view;
  const path = `${BASE}/${id}`;
  const add = async (body: object) => {
    const res = await w.call('POST', path + '/position-items', { body, ifMatch: await w.revisionOf(id) });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { items: { id: string }[] }).items[0]!.id;
  };
  const change = (targetPositionId: string) => add({ adjustType: 2, targetPositionId, name: '合成调整' });
  const key = randomUUID();
  const rebase = (ifMatch: number) => w.call('POST', path + '/rebase', { ifMatch, body: {}, idempotencyKey: key });
  const state = () =>
    w.inTenant(async (tx) => {
      const rows = resultRows<{ id: string; base: string | null }>(
        await tx.execute(sql`SELECT id,base_version_id AS base FROM org_adjustment_position_items
          WHERE adjustment_id=${id} ORDER BY seq`),
      );
      const audits = resultRows<{ action: string; object_id: string }>(
        await tx.execute(sql`SELECT action,object_id FROM audit_events WHERE command_id=${key} ORDER BY id`),
      );
      const [ledger] = resultRows<{ body: unknown }>(
        await tx.execute(sql`SELECT response_body AS body FROM command_ledger WHERE command_id=${key}`),
      );
      return { rows, audits, ledger };
    });
  return { ...w, id, effectiveDate, add, change, rebase, state, key };
}

it.skipIf(testDbMode() !== 'pg')('AC-OA-26 快照读甲、正式判乙、写前换部门至丙，只写乙且提交报该行冲突', async () => {
  const w = await fixture();
  const first = await w.change((await w.position(w.a, '合成占位')).id);
  const job = await w.position(w.a, '合成来源');
  const itemId = await w.change(job.id);
  const revision = await w.revisionOf(w.id);
  w.access.position = only(w.a);
  const advance = (tx: Tx, expectedRevision: number, orgId: string) =>
    updateJobObject(tx, { ...w.jobContext(), expectedRevision }, 'positions', job.id, {
      effectiveDate: addDays(w.effectiveDate, expectedRevision - 3),
      orgId,
      name: '合成换版' + expectedRevision,
    });
  let judged = '';
  let moved = '';
  let headPid: number;
  let rowPid: number;
  let requestPid: number | undefined;
  // 两次都跟踪同一个请求会话，避免把尚未退出的单头等待误认成明细等待。
  const blockedBy = async (request: Promise<Response>, holder: number) => {
    let settled = false;
    void request.then(
      () => (settled = true),
      () => (settled = true),
    );
    const deadline = Date.now() + 10_000;
    while (!settled && Date.now() < deadline) {
      const [waiter] = resultRows<{ pid: number }>(
        await w.db.execute(sql`SELECT pid FROM pg_stat_activity
          WHERE datname=current_database() AND usename=current_user AND wait_event_type='Lock'
            AND ${holder}::int = ANY(pg_blocking_pids(pid))`),
      );
      if (waiter && (requestPid === undefined || waiter.pid === requestPid)) {
        requestPid = waiter.pid;
        return 'blocked';
      }
    }
    if (settled) return 'settled';
    throw new Error(`等待请求被会话 ${holder} 阻塞超时`);
  };
  // 单头锁阻塞正式事务，第一行的更新锁再阻塞整单落笔。第二行是被测行，两个外部提交均早于它的写入。
  const res = await withHeldLock(
    {
      run: w.inTenant,
      take: async (tx) => {
        const locked = await tx.execute(sql`SELECT pg_backend_pid() AS pid
          FROM org_adjustment_position_items WHERE id=${first} FOR UPDATE`);
        rowPid = resultRows<{ pid: number }>(locked)[0]!.pid;
      },
      afterRelease: async (tx) => {
        moved = (await advance(tx, 2, w.b)).versionId;
      },
    },
    async (rows) => {
      let request!: Promise<Response>;
      await withHeldLock(
        {
          run: w.inTenant,
          take: async (tx) => {
            const locked = await tx.execute(sql`SELECT pg_backend_pid() AS pid FROM org_adjustments
              WHERE id=${w.id} FOR UPDATE`);
            headPid = resultRows<{ pid: number }>(locked)[0]!.pid;
          },
          afterRelease: async (tx) => {
            judged = (await advance(tx, 1, w.a)).versionId;
          },
        },
        async () => {
          request = rows.track(w.rebase(revision));
          expect(await blockedBy(request, headPid)).toBe('blocked');
        },
      );
      expect(await blockedBy(request, rowPid)).toBe('blocked');
      await rows.release();
      return request;
    },
  );
  expect(res.status, await res.clone().text()).toBe(200);
  expect(new Set([job.versionId, judged, moved]).size).toBe(3);
  const { rows } = await w.state();
  expect(rows[1]).toEqual({ id: itemId, base: judged });
  // 让提交人可见乙、丙两侧，以便看见具体的基线冲突。
  w.access.position = ALL;
  const submit = await w.submit(w.id);
  await expectError(submit, 409, 'CONFLICT', 'ORG_ADJUSTMENT_BASELINE_CHANGED');
  expect((await bodyOf(submit)).error?.details?.items).toContainEqual({
    section: 'position',
    itemId,
    reason: 'ORG_ADJUSTMENT_BASELINE_CHANGED',
    message: '职位基线已变化',
  });
});

it('AC-OA-26 刷新修改、停用、复制，跳过新增与到期，重放不重复写入，回查不外传判权版本', async () => {
  const w = await fixture();
  const modify = await w.position(w.a, '合成修改');
  const stop = await w.position(w.a, '合成停用');
  const copy = await w.position(w.a, '合成复制');
  const expired = await w.position(w.a, '合成到期');
  const changed = await w.change(modify.id);
  const stopped = await w.add({ adjustType: 3, targetPositionId: stop.id });
  const copied = await w.add({ adjustType: 4, sourcePositionId: copy.id, orgId: w.b });
  const fresh = await w.add({ adjustType: 1, orgId: w.a, name: '合成新建', postId: w.post.id });
  const skipped = await w.change(expired.id);
  const day = addDays(w.effectiveDate, -1);
  const advance = (id: string, name: string) => w.editPosition(id, { effectiveDate: day, name });
  const versions = [
    (await advance(modify.id, '甲')).versionId,
    (await advance(stop.id, '乙')).versionId,
    (await advance(copy.id, '丙')).versionId,
  ];
  await w.editPosition(expired.id, { effectiveDate: day, stopDate: day });
  const revision = await w.revisionOf(w.id);
  const first = await w.rebase(revision);
  expect(first.status, await first.clone().text()).toBe(200);
  const reply = await first.text();
  expect(JSON.parse(reply)).toEqual({ adjustmentId: w.id, revision: revision + 1, items: [] });
  const saved = await w.state();
  expect(saved.rows).toEqual([
    { id: changed, base: versions[0] },
    { id: stopped, base: versions[1] },
    { id: copied, base: versions[2] },
    { id: fresh, base: null },
    { id: skipped, base: expired.versionId },
  ]);
  expect(saved.audits).toHaveLength(4);
  expect(saved.audits).toEqual(
    expect.arrayContaining([
      ...[changed, stopped, copied].map((object_id) => ({ object_id, action: 'org-adjustment.item.update' })),
      { object_id: w.id, action: 'org-adjustment.rebase' },
    ]),
  );
  const replay = await w.rebase(revision);
  expect([replay.status, await replay.text()]).toEqual([200, reply]);
  expect(await w.state()).toEqual(saved);
  expect(await w.revisionOf(w.id)).toBe(revision + 1);
  const result = await w.call('GET', `/api/tenant/commands/${w.key}/result`);
  expect(result.status).toBe(200);
  const output = [reply, await result.text(), JSON.stringify(saved.ledger)].join('');
  for (const version of versions) expect(output).not.toContain(version);
});
