/**
 * AC-ORG-39（F-640 ③，DEC-1125 / DEC-943 U2，设计 §6.5.2、§6.6）：旧传播命令只会重放到组织调整记录上，独立业务不重放旧命令
 * （只接收本次迟到的值匹配替换）。入口 fail-closed 的 A 类判定（命令发令前的有效来源是另一条向后传播）因此只能看
 * “真正会重放它的目标”：目标是独立业务时，不能因为整个周期里有一条无法还原的命令就在改期之前抛 REBUILD_REQUIRED。
 *
 * 同一组历史（H 入职；I 是 10-07 的组织调整；HR 在 10-02 改 H 的工作地并向后传播；L 计划日 10-05；HR 再在 10-08 改 I，
 * 命令来源 I 在重建集合里，且 I 的工作地发令前来自传播），只换 I 之后的那条记录：
 *  - 独立业务 B（10-11 的 HR 直接调动）：不重放旧命令，L 照常落地，B 的工作地保持落地前的值；
 *  - 组织调整 O（10-11 的组织改名联动）：真要重放，仍然 REBUILD_REQUIRED，零写入（AC-ORG-39 A 类原判定不变）。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { edit, landingState, rename } from './AC-ORG-38-support.js';
import { activationWorld } from './AC-TRF-activation-support.js';

const database = useTestDb();

async function scene(label: string, later: 'independent' | 'org-adjustment') {
  const w = await activationWorld(database().db, label);
  const { employee, hire } = await w.hired();
  const org = await rename(w, w.from, '2026-10-07');
  let laterId: string;
  if (later === 'org-adjustment') {
    await rename(w, org, '2026-10-11');
    const records = (await w.session.records(employee.id, '2026-10-11')).filter(
      ({ kind }) => kind === 'org_adjustment',
    );
    laterId = records[1]!.id;
  } else {
    w.session.setNow('2026-10-11T01:00:00Z');
    const current = await w.session.request('GET', `/employees/${employee.id}`);
    expect(current.status, await current.clone().text()).toBe(200);
    const created = await w.session.business(
      employee.id,
      { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-11', fields: {} },
      ((await current.json()) as { revision: number }).revision,
    );
    laterId = created.id;
  }
  const inside = (await w.session.records(employee.id, '2026-10-11')).find(({ kind }) => kind === 'org_adjustment')!;
  w.session.setNow('2026-10-02T01:00:00Z');
  await edit(w, hire.id, { place: '乙地点' });
  const late = await w.approve(await w.apply(employee.id, '2026-10-05', { place: '原地点' }), '2026-10-03T02:00:00Z');
  w.session.setNow('2026-10-08T01:00:00Z');
  await edit(w, inside.id, { place: '丙地点' });
  return { w, employee, late, laterId };
}

describe('AC-ORG-39 A 类判定只看会重放命令的目标（F-640 ③）', () => {
  it('后续记录是独立业务：不重放旧命令，不因 A 类阻塞提前拒绝，L 落地，B 保持已写成的值', async () => {
    const s = await scene('f640-3-independent', 'independent');
    const placeBefore = (await s.w.session.record(s.laterId)).fields.place;
    expect(await s.w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({
      activated: [s.late.id],
      failed: [],
      errors: [],
    });
    expect((await s.w.business(s.late.id)).activation).toMatchObject({ status: 'effective', failureReason: null });
    expect((await s.w.session.record(s.laterId)).fields.place, 'B 不重放旧命令，工作地保持落地前的值').toBe(
      placeBefore,
    );
  });

  it('后续记录是组织调整：真要重放旧命令，仍 REBUILD_REQUIRED，零写入（DEC-1125 不变）', async () => {
    const s = await scene('f640-3-org-adjustment', 'org-adjustment');
    const before = await landingState(s.w.db, s.w.session.tenant.id, s.employee.id);
    expect(await s.w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({
      activated: [],
      failed: [s.late.id],
      errors: [],
    });
    expect((await s.w.business(s.late.id)).activation).toMatchObject({
      status: 'failed',
      failureReason: 'REBUILD_REQUIRED',
    });
    expect(await landingState(s.w.db, s.w.session.tenant.id, s.employee.id)).toEqual(before);
  });
});
