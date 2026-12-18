/**
 * AC-TRF-67（F-036 S5′，DEC-269 / DEC-943 U1 / DEC-1128）：迟到调动落地后，区间内的独立业务按值匹配向后更新。
 * 例① L 的生效日是实际执行日；例③ 区间内等于旧值的部门、经理被换成 L 的值；例④ 已是别的值的不动；
 * “是否部门负责人”不更新；职位与部门同时变化按规则② 整条跳过；有意设回旧值的字段被替换，审计列入 overrodeManualIntent。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { lateScene, MULTI_FORM } from './AC-TRF-67-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const label = (name: string) => `f036-s5p-67-${name}-${uniqueSuffix()}`;

describe('AC-TRF-67 DEC-269 四个例子', () => {
  it('例①③④：L 取实际执行日；等于旧值的部门、经理被替换；已是别的值的不动；是否部门负责人不更新', async () => {
    const s = await lateScene(database().db, label('examples'));
    const late = await s.lateTransfer({ departmentId: s.market.id, isDepartmentHead: true });
    // 区间内的独立业务都在 L 之后建立，部门由 HR 显式填写：B1 填回销售部（= L 的变动前值），B2 填研发部。
    const b1 = await s.transfer('2026-10-08', { departmentId: s.sales.id, place: 'B1 地点' }, MULTI_FORM);
    const b2 = await s.transfer('2026-10-09', { departmentId: s.rd.id }, MULTI_FORM);
    expect(await s.fieldsOf(b2.id)).toMatchObject({ departmentId: s.rd.id, directManagerId: s.zhao.id });
    // 落地前区间内的 B1 还是销售部、老王，没有因为 L 排在前面而提前继承。
    expect(await s.fieldsOf(b1.id)).toMatchObject({ departmentId: s.sales.id, directManagerId: s.wang.id });
    expect(await s.land()).toMatchObject({ failed: [], errors: [] });

    expect(await s.w.record(late.id, '2026-10-15')).toMatchObject({
      effectiveDate: '2026-10-12',
      fields: { departmentId: s.market.id, directManagerId: s.li.id },
    });
    // 例③：B1 的部门、经理都等于 L 的变动前值（销售部、老王），被换成 L 的值；其他字段保留。
    expect(await s.fieldsOf(b1.id)).toMatchObject({
      departmentId: s.market.id,
      directManagerId: s.li.id,
      place: 'B1 地点',
    });
    // 例④：B2 已是别的值（研发部、老赵），不命中、不动。
    expect(await s.fieldsOf(b2.id)).toMatchObject({ departmentId: s.rd.id, directManagerId: s.zhao.id });
    // “是否部门负责人”不参加值匹配：L 填了，B1 不跟着变。
    expect((await s.fieldsOf(late.id)).isDepartmentHead).toBe(true);
    expect((await s.fieldsOf(b1.id)).isDepartmentHead ?? false).toBe(false);

    const audits = await s.events('employment.forward-update');
    expect(audits.map(({ objectId }) => objectId)).toEqual([b1.id]);
    expect(audits[0]!.payload.meta).toMatchObject({
      trigger: 'late-execution',
      sourceBusinessId: late.id,
      plannedEffectiveDate: '2026-10-05',
      actualEffectiveDate: '2026-10-12',
      // B1 的部门是 HR 显式填的，被 L 的值替换，审计里列出（经理是按部门带出的，不算人工意图）。
      overrodeManualIntent: ['departmentId'],
    });
  });

  it('规则②：L 同时改部门和职位，职位对不上变动前值的记录整条跳过，其余命中的记录审计里列出被跳过的那条', async () => {
    const s = await lateScene(database().db, label('whole-record'));
    const post = await s.w.job('posts', '职务');
    const positionOf = (orgId: string) => s.w.job('positions', `职位-${uniqueSuffix()}`, { orgId, postId: post.id });
    const [inSales, inMarket] = [await positionOf(s.sales.id), await positionOf(s.market.id)];
    const late = await s.lateTransfer({ departmentId: s.market.id, positionId: inMarket.id });
    const matching = await s.transfer('2026-10-06', { departmentId: s.sales.id, positionId: null, place: '命中地点' });
    const mismatched = await s.transfer('2026-10-08', { departmentId: s.sales.id, positionId: inSales.id });
    expect(await s.land()).toMatchObject({ failed: [], errors: [] });

    expect(await s.fieldsOf(matching.id)).toMatchObject({
      departmentId: s.market.id,
      positionId: inMarket.id,
      place: '命中地点',
    });
    // 部门是变动前值、职位不是：整条不动，部门不会被单独换掉。
    expect(await s.fieldsOf(mismatched.id)).toMatchObject({ departmentId: s.sales.id, positionId: inSales.id });
    const audits = await s.events('employment.forward-update');
    expect(audits.map(({ objectId }) => objectId)).toEqual([matching.id]);
    expect(audits[0]!.payload.meta).toMatchObject({
      sourceBusinessId: late.id,
      wholeRecordSkips: [expect.objectContaining({ businessId: mismatched.id, effectiveDate: '2026-10-08' })],
    });
  });

  it('有意设回旧值：同值显式确认部门的记录仍被替换，审计的 overrodeManualIntent 列出该字段', async () => {
    const s = await lateScene(database().db, label('manual'));
    const late = await s.lateTransfer();
    const manual = await s.transfer('2026-10-08', { departmentId: s.sales.id, place: '确认地点' });
    expect(await s.land()).toMatchObject({ failed: [], errors: [] });

    expect(await s.fieldsOf(manual.id)).toMatchObject({ departmentId: s.market.id, place: '确认地点' });
    const audits = await s.events('employment.forward-update');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ objectId: manual.id });
    expect(audits[0]!.payload.meta).toMatchObject({ sourceBusinessId: late.id });
    expect(audits[0]!.payload.meta!.overrodeManualIntent).toEqual(['departmentId']);
  });
});
