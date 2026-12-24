import { describe, expect, it } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { cloneLanded } from './AC-TRF-68-clone-support.js';
import { useFuseDb } from './AC-TRF-68-r4-fuse-support.js';
import { operatorScene } from './AC-TRF-73-support.js';

const db = useFuseDb();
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
});
