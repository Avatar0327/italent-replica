/**
 * AC-TRF-68（F-640 第 3 轮 P2-1 / P2-2 / P2-3，DEC-1158 / DEC-1165 / DEC-1016 / DEC-1147）：
 * 受限操作人看不到的候选，不论排在哪里、有多少、值是否命中、处理时怎么被跳过，公开回执都与“没有这些候选”逐字一致。
 * 同一类问题在上一轮从不同出口再现：上限计数、早退分支授权、落地目标的时间轴与来源、重放缓存。
 * 本文件把这些出口各自夹在真实边界上做成对照。成对用例的受限侧都用显式断言，不只比“有 / 无”两侧相等。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { cloneDraft, cloneLanded } from './AC-TRF-68-clone-support.js';
import { publicReceipt, sansOriginTime } from './AC-TRF-68-receipt-support.js';
import { operatorScene, ruleFailure } from './AC-TRF-73-support.js';

const database = useTestDb();
const db = () => database().db;
type Scene = Awaited<ReturnType<typeof operatorScene>>;
const truncated = (trigger: 'approval' | 'retry') => ({
  trigger,
  reason: 'REBUILD_REQUIRED',
  detail: expect.objectContaining({ truncated: true }),
});

/** 受限审批人同意、受限 HR 重试：只看得到调入部门，调出部门里的目标（隐藏）不可见。 */
async function approveAndRetry(x: Scene) {
  x.restrict([x.to]);
  x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
  x.restrict([x.to]);
  // 审批同意已经让 L 生效时没有可重试的失败（409），不生效时重试才真正进入重建：两种情形都不在此断言，结果看 failures / business。
  await x.retry();
}

// P2-1：公开的“超过上限”回执只能由受限操作人自己看得到（或有权处理）的对象决定。
// 内部的扫描保护（INFLIGHT_SCAN_LIMIT=10000）可以保留，但隐藏对象不能让它变成公开回执。
describe('AC-TRF-68 第 3 轮 P2-1：隐藏候选不改变公开的超限回执', () => {
  // 已落地独立业务：窗口上限 1000。隐藏的 D 在窗口里（调出部门，值命中），其余 1000 条在调入部门（可见，不命中）。
  // 可见的 1000 条正好在上限上：未超；原始计数 1001 > 1000，当前实现却把隐藏的 D 算进去，误记 REBUILD_REQUIRED。
  it('已落地窗口：1000 条可见 + 1 条隐藏命中 D：未超上限，L 照常生效，D 零写入', async () => {
    const x = await operatorScene(db(), 'f640-r3-1-landed-1000', true, false, 'none', true);
    await cloneLanded(db(), x.w.tenant.id, x.landedId!, 1000, { departmentId: x.to });
    const before = await x.state();
    await approveAndRetry(x);
    expect(await x.failures()).toEqual([]);
    expect(await x.business()).toMatchObject({ status: 'effective', activation: null });
    expect((await x.w.business(x.landedId!)).fields).toMatchObject({ departmentId: x.from });
    const after = await x.state();
    expect(after.origins.filter(({ id }) => id === x.landedId)).toEqual(
      before.origins.filter(({ id }) => id === x.landedId),
    );
  }, 900_000);

  it('已落地窗口：1001 条可见：真的超上限，记 REBUILD_REQUIRED（truncated），零写入', async () => {
    const x = await operatorScene(db(), 'f640-r3-1-landed-1001', true, false, 'none', true);
    await cloneLanded(db(), x.w.tenant.id, x.landedId!, 1001, { departmentId: x.to });
    const before = await x.state();
    await approveAndRetry(x);
    expect(await x.failures()).toEqual([truncated('approval'), truncated('retry')]);
    expect(await x.state()).toEqual(before);
  }, 900_000);

  // 在途候选：内部扫描保护 10000。10000 条可见（调入部门，不命中）+ 1 条隐藏命中草稿：原始计数 10001 越过保护，
  // 却没有任何受限操作人看得到的对象超限，公开回执必须是正常生效。
  it('在途扫描保护：10000 条可见 + 1 条隐藏命中草稿：L 照常生效，草稿零写入', async () => {
    const x = await operatorScene(db(), 'f640-r3-1-inflight-10000', true, false, true);
    await cloneDraft(db(), x.w.tenant.id, x.inflight.id!, 10_000, { departmentId: x.to });
    const before = await x.state();
    await approveAndRetry(x);
    expect(await x.failures()).toEqual([]);
    expect(await x.business()).toMatchObject({ status: 'effective', activation: null });
    expect((await x.w.business(x.inflight.id!)).fields).toMatchObject({ departmentId: x.from });
    expect((await x.state()).origins.filter(({ id }) => id === x.inflight.id)).toEqual(
      before.origins.filter(({ id }) => id === x.inflight.id),
    );
  }, 900_000);
});

// P2-2：超限早退分支不能用“写后部门 = 写前部门”“L 的覆盖字段”做近似授权。窗口里有 1001 条可见、不命中的已落地业务
// （原始计数超限），而 HR 对组织调整链上的部门有写权、对工作地字段无写权：正常规划给出 REBUILD_FIELD_WRITE_DENIED，
// 早退分支也必须是同一结果，不能是 REBUILD_REQUIRED。
describe('AC-TRF-68 第 3 轮 P2-2：超限分支与正常规划同一授权结果', () => {
  const deny = { writePlace: false } as const;
  // chain 场景：组织调整 Q / O / O2 的“工作地”要被重算（写后字段含工作地），HR 对 L 自己写的字段有权、对工作地无写权。
  // 窗口候选合计 1000（3 条组织调整 + 1 条已落地 + 996 条副本）与 1001：回执必须都是同一个权限失败，
  // 不能因为超限变成 REBUILD_REQUIRED（原先的早退分支用“L 的覆盖字段”近似写入字段，漏掉了重算的工作地）。
  it.each([
    ['1000', 996],
    ['1001', 997],
  ])(
    '窗口候选合计 %s：缺工作地写权：同一权限失败，目标零写入',
    async (_side, clones) => {
      const x = await operatorScene(db(), `f640-r3-2-${clones}`, true, true, false, true);
      await cloneLanded(db(), x.w.tenant.id, x.landedId!, clones, { departmentId: x.to });
      const before = await x.state();
      x.restrict([x.from, x.to], deny);
      x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
      x.restrict([x.from, x.to], deny);
      await x.retry();
      expect(await x.failures()).toEqual([
        ruleFailure('REBUILD_FIELD_WRITE_DENIED'),
        ruleFailure('REBUILD_FIELD_WRITE_DENIED', 'retry'),
      ]);
      expect(await x.state()).toEqual(before);
    },
    900_000,
  );
});

// P2-3：落地目标（已生效的独立业务）不能改变 L 的公开来源 / 失败状态。D 不可见时，受限读者看到的一切
// （审批、重试、详情、待办、字段来源）都与没有 D 的世界逐字一致。两个出口各一对：
// ① D 显式写了工作地（与 L 的原前驱同值）、日期夹在 L 的计划日与执行日之间：D 不能改写 L 的字段来源与公开回执。
//    D 写了不同的值时，L 落地继承的是真实时间轴前驱的值，两个世界本来就不同，见设计 §11.12 残留 ④，不在此对拍；
// ② （D 的日期上替换引用已停用：规划只产出 step.skipped、没有迟到来源行，授权不能整单拒绝——夹具不可达：
//    停用调入部门在 L 建出之前被 EMPLOYMENT_DEPARTMENT_DISABLED 拒绝，之后被 ORG_SUBTREE_NOT_EMPTY 拒绝。
//    范围外的 D 现在根本不进规划，这个出口对它结构性消除，没有可单独触发的夹具）；
// ③ 审批人缺字段写权，审批先失败，由 HR 重试真正进入重建。
describe('AC-TRF-68 第 3 轮 P2-3：隐藏的已落地目标不改变 L 的公开结果', () => {
  const bareOf = (label: string, approver?: Parameters<Scene['restrict']>[1]) => async () => {
    const x = await operatorScene(db(), `${label}-bare`, true, false, 'none', false);
    return { x, receipt: await publicReceipt(x, `${label}-bare`, { approver }) };
  };

  it('D 显式写了工作地（同值）：L 的字段来源与公开回执与没有 D 时逐字一致', async () => {
    const { receipt: bare, x: bareScene } = await bareOf('f640-r3-3a')();
    const x = await operatorScene(db(), 'f640-r3-3a-d', true, false, 'none', { place: '原地点' });
    const withD = await publicReceipt(x, 'f640-r3-3a-d');
    expect(sansOriginTime(withD)).toEqual(sansOriginTime(bare));
    expect(await x.failures()).toEqual([]);
    expect(await bareScene.failures()).toEqual([]);
    expect((await x.business()).record?.fields).toMatchObject({ departmentId: x.to, place: '原地点' });
    expect((await x.w.business(x.landedId!)).fields).toMatchObject({ departmentId: x.from, place: '原地点' });
  }, 240_000);

  it('审批人缺工作地写权：公开回执与没有 D 时逐字一致（本夹具里审批直接生效，重试 409）', async () => {
    const approver = { writePlace: false } as const;
    const { receipt: bare } = await bareOf('f640-r3-3c', approver)();
    const x = await operatorScene(db(), 'f640-r3-3c-d', true, false, 'none', { place: '原地点' });
    const withD = await publicReceipt(x, 'f640-r3-3c-d', { approver });
    expect(sansOriginTime(withD)).toEqual(sansOriginTime(bare));
    expect(await x.business()).toMatchObject({ status: 'effective' });
  }, 240_000);
});
