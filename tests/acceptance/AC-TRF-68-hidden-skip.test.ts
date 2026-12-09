/**
 * AC-TRF-68（F-640 第 2 轮 P2-4，DEC-1158 / DEC-1165，设计 §6.6）：受限操作人（审批人 / 重试 HR）对迟到调动 L
 * 命中的“范围外目标”按“没有这个目标”处理——不再整单 RULE_REJECTED：L 照常生效，目标一字不动，公开回执与没有该目标逐字一致；
 * 只有对目标有范围权限的读者看得到一条“需补处理”提醒（受限操作人在任何出口都看不到）。
 * 目标有两类：在途草稿（DEC-1158）与已落地的独立业务（DEC-1165）。已落地的组织调整记录不在此列。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { publicReceipt, sansOriginTime, traceOf } from './AC-TRF-68-receipt-support.js';
import { operatorScene } from './AC-TRF-73-support.js';

const database = useTestDb();
const HINT = '该申请不在迟到调动操作人的数据范围内，未随迟到调动同步，请由有权限的 HR 人工补处理';
const SKIP_TYPE = 'employment-late-skip';

type Scene = Awaited<ReturnType<typeof operatorScene>>;
interface Variant {
  readonly name: string;
  /** 没有该目标的一侧：迟到，但区间内既没有已落地目标也没有草稿。 */
  readonly without: (label: string) => Promise<Scene>;
  /** 有一个范围外且值命中的目标的一侧。 */
  readonly withTarget: (label: string) => Promise<Scene>;
  /** 目标的业务 ID。 */
  readonly targetOf: (x: Scene) => string;
}
const db = () => database().db;
const VARIANTS: readonly Variant[] = [
  {
    name: '在途草稿',
    without: (label) => operatorScene(db(), label, true, false, 'none'),
    withTarget: (label) => operatorScene(db(), label, true, false, true),
    targetOf: (x) => x.inflight.id!,
  },
  {
    name: '已落地目标',
    without: (label) => operatorScene(db(), label, true, false, 'none'),
    withTarget: (label) => operatorScene(db(), label, true, false, 'none', true),
    targetOf: (x) => x.landedId!,
  },
];

describe.each(VARIANTS)('AC-TRF-68 范围外命中目标按“没有目标”处理（$name）', (variant) => {
  it('受限审批人与受限重试 HR：L 照常生效，审批 / 重试 / 详情 / 待办回执与没有该目标逐字一致，目标零写入', async () => {
    const bare = await variant.without(`f640-r3-bare-${variant.name}`);
    const bareReceipt = await publicReceipt(bare, `f640-r3-bare-${variant.name}`);
    const x = await variant.withTarget(`f640-r3-pair-${variant.name}`);
    const id = variant.targetOf(x);
    const before = await traceOf(db(), x, id);
    const receipt = await publicReceipt(x, `f640-r3-pair-${variant.name}`);
    expect(await x.business()).toMatchObject({ status: 'effective', record: { fields: { departmentId: x.to } } });
    expect(await x.failures()).toEqual([]);
    expect(sansOriginTime(receipt)).toEqual(sansOriginTime(bareReceipt));
    expect((await x.w.business(id)).fields).toMatchObject({ departmentId: x.from });
    expect(await traceOf(db(), x, id)).toEqual(before);
  });

  it('提醒：对目标有范围权限的 HR 看到“需补处理”；受限审批人 / HR 的列表与详情都没有', async () => {
    const x = await variant.withTarget(`f640-r3-remind-${variant.name}`);
    x.restrict([x.to]);
    x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
    const reminders = async (scope: readonly string[], currentEmployment: boolean) => {
      x.restrict(scope, { currentEmployment, entry: true });
      const response = await x.auditRead();
      expect(response.status, await response.clone().text()).toBe(200);
      const page = (await response.json()) as { items: { id: string; objectType: string; content: string }[] };
      return page.items.filter(({ objectType }) => objectType === SKIP_TYPE);
    };
    // 只有目标所在部门（调出部门）的范围、不含员工当前部门：看得到目标的人。
    const owner = await reminders([x.from], false);
    expect(owner).toHaveLength(1);
    expect(owner[0]!.content).toContain(`需补处理:从【】修改为【${HINT}】`);
    // 受限审批人 / 重试 HR：范围是调入部门（含员工当前任职）。
    expect(await reminders([x.to], true)).toEqual([]);
    expect(await reminders([x.to], false)).toEqual([]);
    x.restrict([x.to], { entry: true });
    const detail = await x.auditRead(`/data-changes/${owner[0]!.id}`);
    expect(detail.status).toBe(404);
  });
});

describe('AC-TRF-68 有权操作人不变', () => {
  it.each(VARIANTS)('范围完整的 HR：$name 照常随迟到调动传播，没有“需补处理”提醒', async (variant) => {
    const x = await variant.withTarget(`f640-r3-authorized-${variant.name}`);
    x.restrict([x.from, x.to]);
    x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
    expect(await x.business()).toMatchObject({ status: 'effective' });
    expect((await x.w.business(variant.targetOf(x))).fields).toMatchObject({ departmentId: x.to });
    x.restrict([x.from, x.to], { entry: true });
    const response = await x.auditRead();
    const page = (await response.json()) as { items: { objectType: string }[] };
    expect(page.items.filter(({ objectType }) => objectType === SKIP_TYPE)).toEqual([]);
  });
});
