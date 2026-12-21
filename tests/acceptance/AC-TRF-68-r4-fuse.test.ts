/**
 * AC-TRF-68（F-640 第 4 轮 P2-1）：隐藏候选的数量跨过内部物理熔断线（原始扫描 100,000 条）时，受限操作人的公开结果
 * 与“没有这些候选”逐字一致：不能是 REBUILD_REQUIRED / PAYLOAD_TOO_LARGE。候选集只有一个出口（按范围分页的
 * readScopedWindow），匹配、规划、计数共用它（设计 §11.13）。有权者路径不变：可见候选真的超限仍报 truncated，
 * 见 AC-TRF-68-r3-boundary 的“1001 条可见”。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { cloneDraft, cloneLanded } from './AC-TRF-68-clone-support.js';
import { operatorScene } from './AC-TRF-73-support.js';

const database = useTestDb();
const db = () => database().db;
/** 原物理熔断线是 100,000；`F640_RAW_FUSE` 只用于反向自证时配合临时降低的熔断线。 */
const RAW_FUSE = Number(process.env.F640_RAW_FUSE ?? 100_001);
/** 已落地副本：跨过多个分页（每页 2,000）即可；十万级的已落地副本受“时间轴完整”触发器所限，见 clone-support。 */
const LANDED_PAGES = 5_000;

describe('AC-TRF-68 第 4 轮 P2-1：隐藏候选跨过物理熔断线不改变公开结果', () => {
  // 受限审批人 / HR 只看得到调入部门；隐藏的已落地候选全部在调出部门。
  it('隐藏的已落地候选跨多个分页（5,000 条）：L 照常生效，隐藏目标零写入', async () => {
    const x = await operatorScene(db(), 'f640-r4-1-landed', true, false, 'none', { elsewhere: true });
    await cloneLanded(db(), x.w.tenant.id, x.landedId!, LANDED_PAGES, {
      departmentId: x.elsewhere,
      origins: false,
    });
    const before = await x.state();
    x.restrict([x.to]);
    x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
    x.restrict([x.to]);
    await x.retry();
    expect(await x.failures()).toEqual([]);
    expect(await x.business()).toMatchObject({ status: 'effective', activation: null });
    const after = await x.state();
    expect(after.origins.filter(({ id }) => id === x.landedId)).toEqual(
      before.origins.filter(({ id }) => id === x.landedId),
    );
  }, 1_800_000);

  it('隐藏的在途草稿超过原物理熔断线：L 照常生效，隐藏草稿零写入', async () => {
    const x = await operatorScene(db(), 'f640-r4-1-inflight', true, false, true, { elsewhere: true });
    await cloneDraft(db(), x.w.tenant.id, x.inflight.id!, RAW_FUSE, { departmentId: x.elsewhere });
    const before = await x.state();
    x.restrict([x.to]);
    x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
    x.restrict([x.to]);
    await x.retry();
    expect(await x.failures()).toEqual([]);
    expect(await x.business()).toMatchObject({ status: 'effective', activation: null });
    expect((await x.w.business(x.inflight.id!)).fields).toMatchObject({ departmentId: x.from });
    expect((await x.state()).origins.filter(({ id }) => id === x.inflight.id)).toEqual(
      before.origins.filter(({ id }) => id === x.inflight.id),
    );
  }, 1_800_000);
});
