/**
 * AC-TRF-70（F-036 S6′ DEC-1183，设计 §6.8）：审批中的在途申请被后落地的迟到按值替换之后仍可批准。
 * T（10-09，工作地不填、继承 甲）已提交审批；L1（10-05 乙）经真实审批迟到落地，把 T 的 甲 按值替换成 乙。
 * 替换写了新的载荷版本，必须在同一事务里让 T 的在途实例记下新业务版本（refreshBusinessVersion），
 * 否则审批人再批 T 会报 APPROVAL_BUSINESS_CHANGED。
 * DEC-1147：同一受限身份下，在途申请有 / 无，L1 的审批回执与详情逐字一致（刷新只动 T 自己的实例）。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { 乙, 甲, multiLateScene } from './AC-TRF-70-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();

const normalize = (text: string, label: string) =>
  JSON.parse(
    text
      .replaceAll(label, 'LABEL')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'ID')
      .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, 'TIME')
      // 工号随机；员工 revision 含 T 自己建单、提交推进的次数（与本修复无关），屏蔽后比对其余字段。
      .replace(/APV_[0-9a-f]{32}/g, 'JOB')
      .replace(/"employeeRevision":\d+/g, '"employeeRevision":0'),
  ) as unknown;

describe('AC-TRF-70 DEC-1183：审批中的在途申请被迟到替换后再批', () => {
  it('T 在审，L1 落地把 T 的 甲 替换为 乙；刷新后的实例上批准 T 成功，乙 正确落地', async () => {
    const s = await multiLateScene(database().db, `f036-s6p-70r-${uniqueSuffix()}`);
    const l1 = await s.late('2026-10-05', 乙);
    const t = await s.submit('2026-10-09', {});
    expect(await s.placeOf(t.id)).toMatchObject({ value: 甲 });
    expect(await s.approveAt(l1, 0)).toMatchObject({ status: 'effective' });
    // 值匹配替换：T 的工作地来源是 L1 的向后更新。
    expect(await s.placeOf(t.id)).toEqual({
      value: 乙,
      writer: { kind: 'forward-update', source: l1.id, value: 乙 },
    });
    // 审批人刷新后重读实例（替换推进了 revision），在新版本上批准。
    const view = await s.w.instanceOf(t.id);
    const [task] = s.w.pending(view);
    const response = await s.approveRaw({ id: t.id, view, taskId: task!.id }, '2026-10-12T02:05:00Z');
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await s.w.business(t.id)).toMatchObject({ status: 'effective' });
    expect(await s.placeOf(t.id)).toMatchObject({ value: 乙 });
  });

  it('替换前的旧页面（旧 revision）批准 T 返回 409，刷新后再批才成功（审批人不会盲批旧内容）', async () => {
    const s = await multiLateScene(database().db, `f036-s6p-70r2-${uniqueSuffix()}`);
    const l1 = await s.late('2026-10-05', 乙);
    const t = await s.submit('2026-10-09', {});
    expect(await s.approveAt(l1, 0)).toMatchObject({ status: 'effective' });
    const stale = await s.approveRaw(t, '2026-10-12T02:05:00Z');
    expect(stale.status).toBe(409);
    expect(await s.w.business(t.id)).not.toMatchObject({ status: 'effective' });
  });
});

describe('AC-TRF-70 DEC-1183：定时任务落地的迟到同样刷新在审单的业务版本', () => {
  it('L1 在计划日前批准、由定时任务落地替换 T；T 随后在刷新后的实例上批准成功', async () => {
    const s = await multiLateScene(database().db, `f036-s6p-70r3-${uniqueSuffix()}`);
    const l1 = await s.late('2026-10-05', 乙);
    const t = await s.submit('2026-10-09', {});
    expect((await s.approveRaw(l1, '2026-10-01T02:00:00Z')).status).toBe(200);
    expect(await s.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ activated: [l1.id], failed: [], errors: [] });
    expect(await s.placeOf(t.id)).toMatchObject({ value: 乙 });
    const view = await s.w.instanceOf(t.id);
    const [task] = s.w.pending(view);
    const response = await s.approveRaw({ id: t.id, view, taskId: task!.id }, '2026-10-12T02:05:00Z');
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await s.placeOf(t.id)).toMatchObject({ value: 乙 });
  });
});

describe('AC-TRF-70 DEC-1147：受限操作人批准 L1，有 / 无审批中的在途申请回执逐字一致', () => {
  const results = new Map<boolean, { approval: unknown; detail: unknown }>();

  it.each([true, false])('在途申请存在 = %s：受限身份批准 L1，读取回执与详情', async (withT) => {
    const label = `f036-s6p-70rr-${withT}-${uniqueSuffix()}`;
    const s = await multiLateScene(database().db, label);
    const l1 = await s.late('2026-10-05', 乙);
    if (withT) await s.submit('2026-10-09', {});
    // 受限身份：只看得到调出部门，有工作地写权；T 在范围内，被按值替换。
    s.restrict([s.from]);
    const approval = await s.approveRaw(l1, '2026-10-12T02:00:00Z');
    expect(approval.status).toBe(200);
    const detail = await s.readAs(`/businesses/${l1.id}`);
    results.set(withT, {
      approval: normalize(await approval.text(), label),
      detail: normalize(detail.text, label),
    });
  });

  it('审批回执与申请详情逐字一致（刷新只动 T 自己的实例，不进 L1 的出口）', () => {
    const [a, b] = [results.get(true)!, results.get(false)!];
    expect(a.approval).toEqual(b.approval);
    expect(a.detail).toEqual(b.detail);
  });
});
