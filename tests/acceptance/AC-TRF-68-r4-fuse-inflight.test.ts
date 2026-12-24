import { describe, expect, it } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { cloneDraft } from './AC-TRF-68-clone-support.js';
import { useFuseDb } from './AC-TRF-68-r4-fuse-support.js';
import { operatorScene } from './AC-TRF-73-support.js';

const db = useFuseDb();
/** 原物理熔断线是 100,000；`F640_RAW_FUSE` 只用于反向自证时配合临时降低的熔断线。 */
const RAW_FUSE = Number(process.env.F640_RAW_FUSE ?? 100_001);

describe('AC-TRF-68 第 4 轮 P2-1：隐藏候选跨过物理熔断线不改变公开结果', () => {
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
