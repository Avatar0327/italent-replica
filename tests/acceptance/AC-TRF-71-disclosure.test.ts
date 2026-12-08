/**
 * AC-TRF-71（F-036 S6′，DEC-1016 / DEC-1147）：多笔迟到的披露口径。
 * ① LATE_AFTER_TERMINATION 的回执和失败记录，受限与不受限的审批人看到的字节完全一致；
 * ② 失败原因码、状态不随操作人看不到的在途申请变化；
 * ③ 第二次重建（同一周期的第二笔迟到）与第一次一样经 requireRebuildTarget：范围外或没有字段写权时整单拒绝、零写入。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { 乙, 丙, multiLateScene, type MultiLateScene } from './AC-TRF-70-support.js';
import { ruleFailure } from './AC-TRF-73-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();

/** 10-07 的离职先生效，再让 10-05 计划的迟到调动在 10-12 批准：位置排在离职之后。 */
async function afterTermination(label: string, options: { restricted: boolean; inflight: boolean }) {
  const s = await multiLateScene(database().db, `f036-s6p-71-dis-${label}-${uniqueSuffix()}`);
  const l = await s.late('2026-10-05', 乙);
  // 操作人看不到的在途申请（计划日 10-06，早于离职）：不应改变这笔迟到调动的失败原因。
  if (options.inflight) await s.submit('2026-10-06', { place: 丙 });
  const current = await s.w.json<{ revision: number }>(
    await s.w.request(s.w.hr.id, 'GET', `/api/tenant/employment/employees/${s.employee.id}`),
  );
  await s.w.json(
    await s.w.request(s.w.hr.id, 'POST', `/api/tenant/employment/employees/${s.employee.id}/businesses`, {
      ifMatch: current.revision,
      body: { kind: 'leave', mode: 'direct', lastWorkDate: '2026-10-07', fields: {} },
    }),
    201,
  );
  if (options.restricted) s.restrict([s.to], { writePlace: false });
  const response = await s.approveRaw(l, '2026-10-12T02:00:00Z');
  expect(response.status, await response.clone().text()).toBe(200);
  const business = (await s.w.business(l.id)) as Awaited<ReturnType<typeof s.w.business>> & {
    activation: unknown;
  };
  const failures = await s.failures(l.id);
  const norm = (value: unknown) => JSON.stringify(value).replaceAll(l.id, 'L').replaceAll(s.employee.id, 'E');
  return { s, business, receipt: norm({ status: business.status, activation: business.activation, failures }) };
}

describe('AC-TRF-71 DEC-1016 披露：LATE_AFTER_TERMINATION', () => {
  // 同一文件里每个场景单独成 it（同一 it 内连建两个场景会让第二个场景的离职建单撞时钟），回执留在 Map 里比对。
  const receipts = new Map<string, string>();
  const cases = [
    ['不受限', { restricted: false, inflight: false }],
    ['受限（看不到离职所在部门、没有工作地写权）', { restricted: true, inflight: false }],
    ['受限且另有看不到的在途申请', { restricted: true, inflight: true }],
  ] as const;

  it.each(cases)('%s：失败原因 LATE_AFTER_TERMINATION，不写入', async (name, options) => {
    const r = await afterTermination(`${options.restricted ? 'r' : 'o'}${options.inflight ? 'i' : 'n'}`, options);
    expect(r.business).toMatchObject({
      status: 'approved',
      record: null,
      activation: { status: 'failed', failureReason: 'LATE_AFTER_TERMINATION' },
    });
    receipts.set(name, r.receipt);
  });

  it('三种操作人视角的回执与失败记录逐字节一致（含原因码、状态与 detail）', () => {
    expect(receipts.size).toBe(cases.length);
    const [open, ...others] = [...receipts.values()];
    for (const other of others) expect(other).toBe(open);
  });
});

describe('AC-TRF-71 DEC-1016 披露：第二次重建仍经 requireRebuildTarget', () => {
  /** 第一笔迟到 L1 先落地（第一次重建），组织调整 O 在其后；第二笔 L2 再落地时收窄审批人权限。 */
  async function secondRebuild(label: string, restrict: (s: MultiLateScene) => void) {
    const s = await multiLateScene(database().db, `f036-s6p-71-second-${label}-${uniqueSuffix()}`);
    const l1 = await s.late('2026-10-05', 乙);
    const l2 = await s.late('2026-10-07', 丙);
    const o = await s.rename('2026-10-13');
    expect(await s.approveAt(l1, 0)).toMatchObject({ status: 'effective' });
    const before = await s.state();
    const counts = await s.counts();
    restrict(s);
    const response = await s.approveRaw(l2, '2026-10-12T02:05:00Z');
    expect(response.status, await response.clone().text()).toBe(200);
    return { s, l2, o, before, counts };
  }

  it.each([
    ['范围外', 'LINKED_RECORD_OUT_OF_SCOPE', (s: MultiLateScene) => s.restrict([s.to])],
    [
      '无字段写权',
      'REBUILD_FIELD_WRITE_DENIED',
      (s: MultiLateScene) => s.restrict([s.from, s.to], { writePlace: false }),
    ],
  ])('候选%s：第二笔迟到整单拒绝，申请记 RULE_REJECTED，重建零写入', async (name, code, restrict) => {
    const x = await secondRebuild(name, restrict);
    expect(await x.s.w.business(x.l2.id)).toMatchObject({
      status: 'approved',
      record: null,
      activation: { status: 'failed', failureReason: 'RULE_REJECTED' },
    });
    expect(await x.s.failures(x.l2.id)).toEqual([ruleFailure(code)]);
    expect(await x.s.state()).toEqual(x.before);
    expect(await x.s.counts()).toEqual(x.counts);
    expect((await x.s.placeOf(x.o.id)).value).toBe(乙);
  });
});
