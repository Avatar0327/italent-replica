/**
 * AC-TRF-67（F-036 S5′ 第 2 轮 P2-2，设计 §6.3、§6.6）：已落地的独立业务 B 不重新折叠，只拿自己保存的快照做值匹配。
 * B 保存时工作地继承入职记录（甲）；HR 随后把入职记录的工作地改成乙（历史编辑不向后传播），B 仍是甲。
 * 迟到调动 L 把工作地乙 → 丙：B 的甲不等于变动前值乙，保持不变；字段、版本数与来源都不动。
 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { landingState } from './AC-ORG-38-support.js';
import { businessRevision, lateScene } from './AC-TRF-67-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();

it('AC-TRF-67 P2-2：已落地独立业务按自身快照匹配，前驱被历史编辑改成别的值也不被拉走', async () => {
  const s = await lateScene(database().db, `f036-s5p-67-own-snapshot-${uniqueSuffix()}`);
  // B：计划日 10-08，保存时工作地继承入职记录“原地点”（来源 copy / inherit），不显式填写。
  const b = await s.transfer('2026-10-08', {});
  expect(await s.fieldsOf(b.id)).toMatchObject({ place: '原地点' });
  // HR 把入职记录的工作地改成乙地点：历史编辑不向后传播，B 保持“原地点”。
  const edited = await s.w.request('PATCH', `/records/${s.person.recordId}`, {
    ifMatch: await businessRevision(s.w, s.person.recordId),
    body: { fields: { place: '乙地点' } },
  });
  expect(edited.status, await edited.clone().text()).toBe(200);
  expect(await s.fieldsOf(b.id)).toMatchObject({ place: '原地点' });
  // L：工作地乙 → 丙，部门销售 → 市场，计划日 10-05，10-12 才落地。
  const late = await s.lateTransfer({ departmentId: s.market.id, place: '丙地点' });
  /** B 的载荷版本与全部来源行：落地前后逐项对比。 */
  const trace = async () => {
    const state = await landingState(database().db, s.w.tenant.id, s.person.id);
    return {
      payloads: state.payloads.filter(({ id }) => id === b.id),
      origins: state.origins.filter(({ id }) => id === b.id),
    };
  };
  const before = await trace();
  expect(await s.land()).toMatchObject({ failed: [], errors: [] });

  expect(await s.fieldsOf(late.id)).toMatchObject({ place: '丙地点', departmentId: s.market.id });
  // B 的工作地仍是自己保存的“原地点”，版本与来源行一行未增。
  expect(await s.fieldsOf(b.id)).toMatchObject({ place: '原地点' });
  expect(await trace()).toEqual(before);
});

// review r3 P2-2：B 的快照已被 HR 的传播命令（甲 → 乙）改成乙；只改备注的迟到调动 L 落地不得重放这条旧命令
// （从乙起算命中不了，规划器会追加 fallback 撤掉 B 有效的 forward-update 来源）。
it('AC-TRF-67 P2-2b：已落地独立业务被旧传播命令改过，L 只改备注落地后值、版本、有效来源与来源行数都不动', async () => {
  const s = await lateScene(database().db, `f036-s5p-67-own-propagated-${uniqueSuffix()}`);
  const b = await s.transfer('2026-10-08', {}, undefined, '2026-10-02');
  s.w.setNow('2026-10-02T02:00:00Z');
  const edited = await s.w.request('PATCH', `/records/${s.person.recordId}`, {
    ifMatch: await businessRevision(s.w, s.person.recordId),
    body: { fields: { place: '乙地点' } },
  });
  expect(edited.status, await edited.clone().text()).toBe(200);
  expect(await s.fieldsOf(b.id)).toMatchObject({ place: '乙地点' });
  const late = await s.lateTransfer({ departmentId: s.sales.id, remarks: '迟到备注' });
  const trace = async () => {
    const state = await landingState(database().db, s.w.tenant.id, s.person.id);
    return {
      payloads: state.payloads.filter(({ id }) => id === b.id),
      origins: state.origins.filter(({ id }) => id === b.id),
    };
  };
  const before = await trace();
  expect(before.origins.filter(({ field }) => field === 'preset:place').at(-1)).toMatchObject({
    kind: 'forward-update',
    value: '乙地点',
  });
  expect(await s.land('2026-10-07')).toMatchObject({ failed: [], errors: [] });
  expect(await s.fieldsOf(late.id)).toMatchObject({ remarks: '迟到备注' });
  expect(await s.fieldsOf(b.id)).toMatchObject({ place: '乙地点' });
  expect(await trace()).toEqual(before);
});
