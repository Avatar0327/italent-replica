/**
 * F-361① S2 AC-EMP-F361-10（DEC-939 U7-A）：员工时间轴上的唯一一条任职记录不能经档案删除（409 EMPLOYMENT_SOLE_RECORD）。
 * (a) 丢回执：删完最后一条调动后时间轴只剩入职，同键重放必须仍返回原成功回执——唯一记录判定只在首次执行体内，
 *     不进命令前守卫（守卫在查台账之前跑，放进去重放会被误拒）；
 * (b) 并发：判定在员工锁与业务头锁之后，并发的两次删除不会把时间轴删空。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { recordWorld, uniqueKey } from './AC-EMP-F361-support.js';

// 夹具建库在满载机器上较慢：与同类验收一样放宽单例超时
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const database = useTestDb();

describe('AC-EMP-F361-10 唯一记录', () => {
  it('(a) 唯一一条入职记录：409 EMPLOYMENT_SOLE_RECORD，时间轴、墓碑、审计不变', async () => {
    const w = await recordWorld(database().db, 'f361-10-sole');
    expect((await w.removeRecord(w.toB.id)).status).toBe(200);
    const before = await w.effects();
    const refused = await w.removeRecord(w.subject.hire.id);
    expect(refused.status, await refused.clone().text()).toBe(409);
    expect(await refused.json()).toMatchObject({
      error: { code: 'CONFLICT', details: { reason: 'EMPLOYMENT_SOLE_RECORD' } },
    });
    expect(await w.effects()).toEqual(before);
    expect(await w.timeline()).toEqual([{ id: w.subject.hire.id, stopDate: '9999-12-31' }]);
  });

  it('(a) 丢回执：删完后时间轴只剩一条，同键同内容重放仍返回原成功回执，不被唯一记录判定误拒', async () => {
    const w = await recordWorld(database().db, 'f361-10-lost-receipt');
    const key = uniqueKey('lost');
    const revision = (await w.business(w.toB.id)).revision;
    const first = await w.removeRecord(w.toB.id, { key, revision });
    expect(first.status, await first.clone().text()).toBe(200);
    const receipt = await first.json();
    expect(await w.timeline()).toHaveLength(1);

    const before = await w.effects();
    const replay = await w.removeRecord(w.toB.id, { key, revision });
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual(receipt);
    expect(await w.effects()).toEqual(before);
  });

  it('(b) 并发冒烟（可控交错见 10b）：同一员工同时删调动与入职，时间轴永远至少剩入职一条；入职那次被拒，调动那次成功', async () => {
    const w = await recordWorld(database().db, 'f361-10-concurrent');
    const hireRevision = (await w.business(w.subject.hire.id)).revision;
    const toBRevision = (await w.business(w.toB.id)).revision;
    const [hire, toB] = await Promise.all([
      w.removeRecord(w.subject.hire.id, { revision: hireRevision }),
      w.removeRecord(w.toB.id, { revision: toBRevision }),
    ]);
    expect(toB.status, await toB.clone().text()).toBe(200);
    expect(hire.status, await hire.clone().text()).toBe(409);
    const reason = ((await hire.json()) as { error: { code: string; details?: { reason?: string } } }).error;
    expect([reason.code, reason.details?.reason]).toContainEqual(
      expect.stringMatching(/EMPLOYMENT_SOLE_RECORD|EMPLOYMENT_FUTURE_VERSION_EXISTS|REVISION_CONFLICT/),
    );
    expect(await w.timeline()).toEqual([{ id: w.subject.hire.id, stopDate: '9999-12-31' }]);
  });
});
