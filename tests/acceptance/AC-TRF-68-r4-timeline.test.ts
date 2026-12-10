/**
 * AC-TRF-68（F-640 第 4 轮 P2-2）：参与重建的目标集（按范围裁剪）与计算真实前驱的只读时间轴（完整）分开。
 * 链 H(备注“甲”) → D(备注改“乙”，别人创建，审批人看不到) → O1 / O2（组织更名，复制“乙”）→ L（迟到调动，计划日在 D 之前）：
 * 审批人看得到 O1 / O2、看不到 D。受限世界里 O1 / O2 的快照与来源必须和审批人什么都看得到的世界一致，
 * 不能因为 D 不在规划时间轴上，被回写成 H 的“甲”、来源改成 H（设计 §11.13）。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { operatorScene } from './AC-TRF-73-support.js';

const database = useTestDb();
const db = () => database().db;
type Scene = Awaited<ReturnType<typeof operatorScene>>;

/** D 之后的两条组织调整（按时间轴顺序）的终态：字段、来源（来源记录用其在时间轴上的位置表示，不同世界的编号不同）。 */
async function afterOf(x: Scene) {
  const state = await x.state();
  const position = (id: string | null) => (id ? state.timeline.findIndex((row) => row.id === id) : null);
  const [, , ...orgs] = state.timeline.filter(({ id }) => id !== x.application.id);
  const views = [];
  for (const { id } of orgs) {
    const { fields } = await x.w.business(id);
    views.push({
      position: position(id),
      remarks: fields.remarks,
      place: fields.place,
      origins: state.origins
        // 部门不比：D 看不到所以不被迟到前移改写，O1 的部门随 D 保持原值（设计 §11.13），与全可见世界按设计不同。
        .filter((origin) => origin.id === id && origin.field !== 'preset:departmentId')
        .map(({ field, kind, value, source }) => ({ field, kind, value, source: position(source) })),
    });
  }
  // 两个世界的编号、工号不同：按形状归一，其余逐字比较。
  return JSON.parse(
    JSON.stringify(views)
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
      .replace(/APV_[0-9a-f]{32}/g, '<jobNumber>'),
  ) as typeof views;
}

async function land(label: string, restricted: boolean) {
  const x = await operatorScene(db(), label, true, false, false, { remarks: '乙', date: '2026-10-06' });
  if (restricted) x.restrict([x.to], { creator: x.w.hr.id });
  x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
  if (restricted) x.restrict([x.to], { creator: x.w.hr.id });
  await x.retry();
  expect(await x.failures()).toEqual([]);
  expect(await x.business()).toMatchObject({ status: 'effective' });
  return x;
}

describe('AC-TRF-68 第 4 轮 P2-2：隐藏的 D 留在只读时间轴上，可见的组织调整不被改坏', () => {
  it('H → D(乙，不可见) → O1 / O2 → L：O1 / O2 的快照与来源与全可见世界一致', async () => {
    const open = await afterOf(await land('f640-r4-2-open', false));
    const hidden = await afterOf(await land('f640-r4-2-hidden', true));
    expect(open.map(({ remarks }) => remarks)).toEqual(['乙', '乙']);
    expect(hidden).toEqual(open);
  }, 480_000);
});
