/**
 * AC-TRF-71（F-036 S6′，DEC-1016 / DEC-1147）：多笔迟到的披露口径。
 * ① LATE_AFTER_TERMINATION：原因码与文案只给对该离职有权的读者，受限读者见通用结果；同一受限身份有 / 无隐藏离职，
 *    除状态外各出口逐字一致（DEC-1164：状态差异是已接受的披露例外）；
 * ②（第 1 轮的“三种视角回执逐字相同”已被 ① 取代）
 * ③ 第二次重建（同一周期的第二笔迟到）与第一次一样经 requireRebuildTarget：范围外或没有字段写权时整单拒绝、零写入。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { 乙, 丙, multiLateScene, type MultiLateScene } from './AC-TRF-70-support.js';
import { ruleFailure } from './AC-TRF-73-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();

/** 10-07 的离职先生效（可选），再让 10-05 计划的迟到调动在 10-12 批准：位置排在离职之后。 */
async function afterTermination(label: string, hidden: boolean) {
  const s = await multiLateScene(database().db, label);
  const l = await s.late('2026-10-05', 乙);
  if (hidden) {
    // 离职由调出负责人办理：受限读者（HR 身份）不是创建人，按数据范围看不到这条离职记录。
    const current = await s.w.json<{ revision: number }>(
      await s.w.request(s.head.userId, 'GET', `/api/tenant/employment/employees/${s.employee.id}`),
    );
    await s.w.json(
      await s.w.request(s.head.userId, 'POST', `/api/tenant/employment/employees/${s.employee.id}/businesses`, {
        ifMatch: current.revision,
        body: { kind: 'leave', mode: 'direct', lastWorkDate: '2026-10-07', fields: {} },
      }),
      201,
    );
  }
  // 受限读者：看不到离职所在部门，也没有工作地写权。
  s.restrict([s.to], { writePlace: false });
  const approve = await s.approveRaw(l, '2026-10-12T02:00:00Z');
  const read = async (response: { status: number; text: string | (() => Promise<string>) }) => ({
    status: response.status,
    body: JSON.parse(
      (typeof response.text === 'string' ? response.text : await response.text())
        .replaceAll(label, 'LABEL')
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'ID'),
    ) as Record<string, unknown>,
  });
  const restricted = {
    approval: await read(approve),
    detail: await read(await s.readAs(`/businesses/${l.id}`)),
    retry: await read(await s.retry(l, '2026-10-12T03:00:00Z')),
    todos: await read(await s.readAs('/activation-todos')),
  };
  s.unrestrict();
  const entitled = {
    detail: await s.readAs(`/businesses/${l.id}`),
    todos: await s.readAs('/activation-todos'),
    failures: await s.failures(l.id),
    business: await s.w.business(l.id),
  };
  return { restricted, entitled, l };
}

describe('AC-TRF-71 DEC-1016 / DEC-1147 / DEC-1164 披露：LATE_AFTER_TERMINATION', () => {
  // 同一文件里每个场景单独成 it（同一 it 内连建两个场景会让第二个场景的离职建单撞时钟），结果留在 Map 里比对。
  const results = new Map<boolean, Awaited<ReturnType<typeof afterTermination>>>();

  it.each([true, false])('受限读者，有隐藏离职 = %s：建场景并读取四个出口', async (hidden) => {
    results.set(hidden, await afterTermination(`f036-s6p-71-dis-${hidden}-${uniqueSuffix()}`, hidden));
  });

  it('内部仍失败：零任职写入，有权读者见具体原因（失败记录、详情、待办）', async () => {
    const { entitled } = results.get(true)!;
    expect(entitled.business).toMatchObject({
      status: 'approved',
      record: null,
      activation: { status: 'failed', failureReason: 'LATE_AFTER_TERMINATION' },
    });
    expect(entitled.failures.map(({ reason }) => reason)).toEqual(['LATE_AFTER_TERMINATION']);
    expect(entitled.detail.text).toContain('LATE_AFTER_TERMINATION');
    expect(entitled.todos.text).toContain('LATE_AFTER_TERMINATION');
  });

  it('受限读者在审批回执、详情、重试、待办里见不到原因码、离职引用与日期', () => {
    const { restricted, l } = results.get(true)!;
    const text = JSON.stringify(restricted);
    for (const leaked of ['LATE_AFTER_TERMINATION', 'terminationId', 'terminationDepartmentId', '离职', '2026-10-07'])
      expect(text, leaked).not.toContain(leaked);
    expect(restricted.detail.body.activation).toMatchObject({ status: 'failed', failureReason: 'RULE_REJECTED' });
    expect(l.id).toBeTruthy();
  });

  /**
   * DEC-1164：L 在有隐藏离职时停 approved、无离职时 effective，这一状态差异是已接受的披露例外（同 DEC-1157）——
   * 受限者只能推出“L 被某条自己看不到的记录挡住”。除状态外（状态码与响应原文）两组逐字一致。
   */
  it('同一受限身份有 / 无隐藏离职：除状态外，审批回执、详情、重试、待办的状态码与响应原文逐字一致', () => {
    const [withHidden, without] = [true, false].map((hidden) => results.get(hidden)!.restricted);
    // 随状态变的键：L 生效与否带出业务状态、生效结果、任职记录、生效日（生效 = 执行日）、各级版本号与待办条目。
    const STATUS_DERIVED = [
      'status',
      'activation',
      'record',
      'revision',
      'employeeRevision',
      'effectiveDate',
      'fields',
      'items',
    ];
    const strip = (body: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(body).filter(([key]) => !STATUS_DERIVED.includes(key)));
    for (const exit of ['approval', 'detail', 'retry', 'todos'] as const) {
      expect(withHidden![exit].status, `${exit} 状态码`).toBe(without![exit].status);
      expect(strip(withHidden![exit].body), `${exit} 响应原文（除状态外）`).toEqual(strip(without![exit].body));
    }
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
