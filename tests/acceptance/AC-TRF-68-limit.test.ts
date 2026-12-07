/**
 * AC-TRF-68（F-036 S5′ 第 2 轮 P2-4，设计 §6.6、§6.9）：向后更新目标的上限按“已落地的独立业务 + 在途候选”合计。
 * 超限与区间内记录超限同一口径：记 REBUILD_REQUIRED（truncated: true），审批照常完成，零写入——不是裸的 PAYLOAD_TOO_LARGE
 * 让审批整体失败。上限用夹具调小到 2 以便用真实入口触发（生产值 1000）。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { operatorScene } from './AC-TRF-73-support.js';

vi.mock('../../apps/api/src/modules/employment/forward-update.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  TARGET_LIMIT: 2,
}));

const database = useTestDb();

describe('AC-TRF-68 候选合计上限（P2-4）', () => {
  it('已落地 1 + 在途 2 超过上限 2：审批完成，记 REBUILD_REQUIRED（truncated），零写入', async () => {
    const x = await operatorScene(database().db, 'f036-s5p-68-limit-over', true, false, true, true);
    const second = await x.w.application(
      x.employee.id,
      { departmentId: x.from, place: '候选二' },
      { effectiveDate: '2026-10-09' },
    );
    const before = await x.state();
    x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
    expect(await x.business()).toMatchObject({
      status: 'approved',
      record: null,
      activation: { status: 'failed', failureCount: 1, failureReason: 'REBUILD_REQUIRED' },
    });
    expect(await x.failures()).toEqual([
      { trigger: 'approval', reason: 'REBUILD_REQUIRED', detail: expect.objectContaining({ truncated: true }) },
    ]);
    expect(await x.state()).toEqual(before);
    for (const id of [x.inflight.id!, second.id])
      expect((await x.w.business(id)).fields).toMatchObject({ departmentId: x.from });
    expect(await x.audits()).toEqual([]);
  });

  it('对照：已落地 1 + 在途 1 恰好等于上限，照常落地并替换候选', async () => {
    const x = await operatorScene(database().db, 'f036-s5p-68-limit-edge', true, false, true, true);
    x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
    expect(await x.business()).toMatchObject({ status: 'effective' });
    expect((await x.w.business(x.inflight.id!)).fields).toMatchObject({ departmentId: x.to });
  });
});
