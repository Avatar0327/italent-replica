/**
 * AC-TRF-71（F-036 S6′，设计 §6.9）：多笔迟到放开后仍交 HR 的残余情形。
 * ① 同一周期第二笔迟到遇到超过 1000 条候选：仍 REBUILD_REQUIRED（truncated: true），零写入（保护性）；
 * ② 最终排在已生效离职之后的迟到调动：不写入、记新原因码 LATE_AFTER_TERMINATION，离职不变（DEC-252①）；
 * ③ 已顺延未落地的申请同日再执行，仍按原计划日复核（F-007 §2.3）：区间里的组织调整按如期视图被重建。
 */
import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { 乙, 丙, multiLateScene } from './AC-TRF-70-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();

/** 复制真实草稿的最新载荷版本与最新状态事件 `count` 份（独立业务 ID，其余列原样保留）。 */
async function cloneDraft(tenantId: string, draftId: string, count: number) {
  const copies = JSON.stringify(
    Array.from({ length: count }, (_, n) => ({ b: randomUUID(), p: randomUUID(), e: randomUUID(), n })),
  );
  const rows = sql`jsonb_to_recordset(${copies}::jsonb) AS c(b uuid, p uuid, e uuid, n int)`;
  await withTenant(database().db, tenantId, async (tx) => {
    const insert = (table: string, source: ReturnType<typeof sql>, replacements: ReturnType<typeof sql>) =>
      tx.execute(sql`INSERT INTO ${sql.identifier(table)}
        SELECT (jsonb_populate_record(NULL::${sql.identifier(table)}, to_jsonb(s) || ${replacements})).*
        FROM (${source}) s CROSS JOIN ${rows}`);
    await insert(
      'employment_business_objects',
      sql`SELECT * FROM employment_business_objects WHERE tenant_id=${tenantId} AND id=${draftId}::uuid`,
      sql`jsonb_build_object('id', c.b)`,
    );
    await insert(
      'employment_payload_versions',
      sql`SELECT * FROM employment_payload_versions WHERE tenant_id=${tenantId} AND business_id=${draftId}::uuid
        ORDER BY version_no DESC LIMIT 1`,
      sql`jsonb_build_object('id', c.p, 'business_id', c.b, 'previous_version_id', NULL)`,
    );
    await insert(
      'employment_state_events',
      sql`SELECT * FROM employment_state_events WHERE tenant_id=${tenantId} AND business_id=${draftId}::uuid
        ORDER BY event_no DESC LIMIT 1`,
      sql`jsonb_build_object('id', c.e, 'business_id', c.b, 'payload_version_id', c.p,
        'event_seq', 1000000 + c.n)`,
    );
  });
}

// 1000 行的场景在负载高的机器上会接近默认 30 秒；这几例的耗时来自造数据，不是被测代码，放宽超时只为稳定。
const HEAVY_SCENE_MS = 180_000;

describe('AC-TRF-71 超过 1000 条仍 REBUILD_REQUIRED（DEC-943 U3）', () => {
  /** L1 经审批落地（成为 L2 的已落地候选，1 条）；在途草稿 `clones + 1` 条。合计 clones + 2。 */
  async function approvalScene(clones: number) {
    const s = await multiLateScene(database().db, `f036-s6p-71-limit-${clones}-${uniqueSuffix()}`);
    const l1 = await s.late('2026-10-05', 乙);
    const l2 = await s.late('2026-10-07', 丙);
    const draft = await s.draft('2026-10-09');
    expect(await s.approveAt(l1, 0)).toMatchObject({ status: 'effective' });
    await cloneDraft(s.w.tenant.id, draft.id, clones);
    return { s, l2, before: await s.counts() };
  }

  it(
    '恰好 1000 条（已落地 L1 + 999 条在途）：第二笔迟到正常落地（> 1000 的通过对照）',
    async () => {
      const { s, l2 } = await approvalScene(998);
      expect(await s.approveAt(l2, 1)).toMatchObject({ status: 'effective' });
      expect(await s.failures(l2.id)).toEqual([]);
    },
    HEAVY_SCENE_MS,
  );

  it(
    '1001 条（已落地 L1 + 1000 条在途）：第二笔迟到记 REBUILD_REQUIRED（truncated），零写入',
    async () => {
      const { s, l2, before } = await approvalScene(999);
      expect(await s.approveAt(l2, 1)).toMatchObject({
        status: 'approved',
        activation: { status: 'failed', failureCount: 1, failureReason: 'REBUILD_REQUIRED' },
      });
      expect(await s.failures(l2.id)).toEqual([
        { trigger: 'approval', reason: 'REBUILD_REQUIRED', detail: expect.objectContaining({ truncated: true }) },
      ]);
      expect(await s.counts()).toEqual(before);
    },
    HEAVY_SCENE_MS,
  );
});

describe('AC-TRF-71 1000 条上限的边界对照：经定时任务入口（设计 §7.1、§10.2）', () => {
  /**
   * 一笔迟到 L（计划 10-05，10-01 批准，10-10 由定时任务落地）与 `clones + 1` 条在途草稿（计划日排在 L 之后）。
   * 区间里没有已落地候选，合计在途数恰好 1000（clones = 999）通过，1001（clones = 1000）才记需重建。
   */
  async function scheduled(clones: number) {
    const s = await multiLateScene(database().db, `f036-s6p-71-sched-${clones}-${uniqueSuffix()}`);
    const l = await s.late('2026-10-05', 乙);
    const draft = await s.draft('2026-10-09');
    expect((await s.approveRaw(l, '2026-10-01T02:00:00Z')).status).toBe(200);
    await cloneDraft(s.w.tenant.id, draft.id, clones);
    return { s, l, before: await s.counts() };
  }

  it(
    '恰好 1000 条在途草稿：经定时任务正常落地',
    async () => {
      const { s, l } = await scheduled(999);
      expect(await s.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ activated: [l.id], failed: [], errors: [] });
      expect(await s.w.business(l.id)).toMatchObject({ status: 'effective' });
      expect(await s.failures(l.id)).toEqual([]);
    },
    HEAVY_SCENE_MS,
  );

  it(
    '1001 条在途草稿：经定时任务记 REBUILD_REQUIRED（truncated），零写入',
    async () => {
      const { s, l, before } = await scheduled(1000);
      expect(await s.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ failed: [l.id], errors: [] });
      expect(await s.w.business(l.id)).toMatchObject({
        status: 'approved',
        activation: { status: 'failed', failureReason: 'REBUILD_REQUIRED' },
      });
      expect(await s.failures(l.id)).toEqual([
        { trigger: 'scheduler', reason: 'REBUILD_REQUIRED', detail: expect.objectContaining({ truncated: true }) },
      ]);
      expect(await s.counts()).toEqual(before);
    },
    HEAVY_SCENE_MS,
  );
});

describe('AC-TRF-71 最终排在已生效离职之后的迟到调动（DEC-252①）', () => {
  /** 区间 [10-05, 10-10) 内有离职（最后工作日 10-07，生效日 10-08）；L 计划 10-05，之后才执行，最终位置在离职之后。 */
  async function afterTermination(entry: 'scheduler' | 'approval') {
    const s = await multiLateScene(database().db, `f036-s6p-71-term-${entry}-${uniqueSuffix()}`);
    const l = await s.late('2026-10-05', 乙);
    const current = await s.w.json<{ revision: number }>(
      await s.w.request(s.w.hr.id, 'GET', `/api/tenant/employment/employees/${s.employee.id}`),
    );
    const exit = await s.w.json<{ id: string }>(
      await s.w.request(s.w.hr.id, 'POST', `/api/tenant/employment/employees/${s.employee.id}/businesses`, {
        ifMatch: current.revision,
        body: { kind: 'leave', mode: 'direct', lastWorkDate: '2026-10-07', fields: {} },
      }),
      201,
    );
    // scheduler 入口：10-01 批准（未到计划日，只是等待生效），10-10 由定时任务落地；approval 入口：10-12 才批准。
    if (entry === 'scheduler') expect((await s.approveRaw(l, '2026-10-01T02:00:00Z')).status).toBe(200);
    return { s, l, exit };
  }
  const snapshot = async (s: Awaited<ReturnType<typeof afterTermination>>['s'], exitId: string) => ({
    counts: await s.counts(),
    state: await s.state(),
    exit: await s.w.business(exitId),
    employee: await s.w.json(await s.w.request(s.w.hr.id, 'GET', `/api/tenant/employment/employees/${s.employee.id}`)),
  });

  it.each(['scheduler', 'approval'] as const)(
    '%s 入口：不写入，记 LATE_AFTER_TERMINATION（不是 REBUILD_REQUIRED），离职记录与人员状态不变',
    async (entry) => {
      const { s, l, exit } = await afterTermination(entry);
      const before = await snapshot(s, exit.id);
      if (entry === 'scheduler')
        expect(await s.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ failed: [l.id], errors: [] });
      else expect((await s.approveRaw(l, '2026-10-12T02:00:00Z')).status).toBe(200);
      expect(await s.w.business(l.id)).toMatchObject({
        status: 'approved',
        record: null,
        activation: { status: 'failed', failureReason: 'LATE_AFTER_TERMINATION' },
      });
      expect((await s.todos()).find((item) => item.id === l.id)?.activation.failureReason).toBe(
        'LATE_AFTER_TERMINATION',
      );
      expect((await s.failures(l.id)).map(({ reason }) => reason)).toEqual(['LATE_AFTER_TERMINATION']);
      // 申请本身的修订号随批准而变，其余（载荷、时间轴、来源行、命令台账、离职、人员状态）逐项不变。
      const after = await snapshot(s, exit.id);
      expect(after.counts).toEqual(before.counts);
      expect(after.state.timeline).toEqual(before.state.timeline);
      expect(after.state.origins).toEqual(before.state.origins);
      expect(after.state.commands).toEqual(before.state.commands);
      expect(after.state.payloads.filter(({ id }) => id !== l.id)).toEqual(
        before.state.payloads.filter(({ id }) => id !== l.id),
      );
      // 离职记录本身不变；员工修订号随批准 L 递增、isCurrent 随业务日期前进（10-12 才批准），不属于离职记录的写入。
      type ExitView = { employeeRevision?: number; record: { isCurrent?: boolean } | null };
      const stable = (view: ExitView) => ({
        ...view,
        employeeRevision: undefined,
        record: view.record && { ...view.record, isCurrent: undefined },
      });
      expect(stable(after.exit as ExitView)).toEqual(stable(before.exit as ExitView));
      // 人员状态由离职生效日与业务日期推出，不是 L 写的：调度入口时钟不动、状态与前一致；批准入口时钟走到 10-12，离职（10-08）已生效。
      const status = (view: unknown) => (view as { status: string }).status;
      expect(status(after.employee)).toBe(entry === 'scheduler' ? status(before.employee) : 'left');
    },
  );
});

describe('AC-TRF-71 已顺延未落地的申请同日再执行仍按原计划日复核（F-007 §2.3）', () => {
  it('T2 计划 10-07、10-10 批准被顺延；同日调度：T1、T2 都落地，两笔都按原计划日判为迟到、各登记一条迟到执行命令', async () => {
    const s = await multiLateScene(database().db, `f036-s6p-71-planned-${uniqueSuffix()}`);
    const t1 = await s.submit('2026-10-05', { place: 'T1' });
    expect((await s.approveRaw(t1, '2026-10-01T02:00:00Z')).status).toBe(200);
    const t2 = await s.submit('2026-10-07', { departmentId: s.to, place: 'T2' });
    expect((await s.approveRaw(t2, '2026-10-10T01:00:00Z')).status).toBe(200);
    expect(await s.w.business(t2.id)).toMatchObject({ status: 'approved', effectiveDate: '2026-10-10' });
    const adjustment = await s.rename('2026-10-09');
    expect(await s.runScheduler('2026-10-10T02:00:00Z')).toMatchObject({
      activated: expect.arrayContaining([t1.id, t2.id]),
      failed: [],
      errors: [],
    });
    expect((await s.placeOf(t1.id)).value).toBe('T1');
    expect((await s.placeOf(t2.id)).value).toBe('T2');
    // 迟到落地的调动排在实际执行日 10-10，10-09 的组织调整在它们之前，重建后复制入职记录的“原地点”。
    expect((await s.placeOf(adjustment.id)).value).toBe('原地点');
    // 若 T2 按顺延后的 10-10 复核（计划日 = 执行日），它不算迟到、不登记迟到执行命令：这里 T1、T2 各登记一条。
    expect((await s.counts()).late).toBe(2);
    const lates = (await s.state()).commands.filter(({ trigger }) => trigger === 'late-execution');
    expect(lates.map(({ source }) => source).sort()).toEqual([t1.id, t2.id].sort());
  });
});
