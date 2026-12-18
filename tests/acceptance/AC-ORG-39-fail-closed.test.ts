/**
 * AC-ORG-39（F-036 S4′ 第 5 轮，DEC-1125 缩范围）：来源在重建集合里的命令，有两类情形无法由自动重建还原，
 * 在入口 fail-closed（REBUILD_REQUIRED，零写入）；自动重建另登记为 F-636。
 * - A 类：命令发令前的有效来源是另一条向后传播（forward-update）。发令前的快照取自另一条传播，不能由最终前驱还原。
 * - B 类：命令的来源是同日让出顺序号、后移了一位的记录。台账记的来源位置与最终位置不同，旧命令应作废，不能再按旧起点入选。
 * 识别条件：A 看来源自己的字段来源行折叠到发令那一版之前的有效来源是否为 forward-update；B 看来源在最终时间轴上的位置
 * 与台账 `source_point` 是否不同。两者都只在命令确实会被某个目标重放时才拒绝，普通场景（发令前是复制 / 人工 / 锚点，
 * 来源位置不变，或命令的来源不是被让位的记录）照常自动重建。
 * 第 6 轮：命中时旧窗口 [计划日, 执行日) 可能为空（旧门禁因此放行），所以拒绝必须在改期之前直接抛出，两类各补一个旧窗口为空的入口用例。
 * F-641 第 7 轮（P2-10）：四个命中用例另核失败尝试、审计 after.detail、outbox 三处的明细字段集合与修前相同，
 * 不出现只属于条件 h 的完整拦路成员 members。
 */
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { edit, landingState, rename } from './AC-ORG-38-support.js';
import { activationWorld, type ActivationWorld } from './AC-TRF-activation-support.js';

const database = useTestDb();
const REBUILD_REQUIRED = 'REBUILD_REQUIRED';

/** H 入职；I（10-07）与 O（10-11）由组织改名联动生成；HR 在 10-02 改 H 的工作地，向后传播给 I 与 O；L 计划日 10-05。 */
async function scene(label: string, dates: readonly [string, string] = ['2026-10-07', '2026-10-11']) {
  const w = await activationWorld(database().db, label);
  const { employee, hire } = await w.hired();
  const org = await rename(w, w.from, dates[0]);
  await rename(w, org, dates[1]);
  const [inside, outside] = (await w.session.records(employee.id, dates[1])).filter(
    ({ kind }) => kind === 'org_adjustment',
  );
  w.session.setNow('2026-10-02T01:00:00Z');
  await edit(w, hire.id, { place: '乙地点' });
  const late = await w.approve(await w.apply(employee.id, '2026-10-05', { place: '原地点' }), '2026-10-03T02:00:00Z');
  return { w, employee, hire, late, inside: inside!, outside: outside! };
}

const state = ({ w }: { w: ActivationWorld }, employee: string) => landingState(w.db, w.session.tenant.id, employee);

/** 拒绝回执：调度结果、业务上的失败状态，以及失败审计里保留的旧窗口明细（设计 §6.1、§10.2：非空窗口保留段①的明细）。 */
async function expectRejected(w: ActivationWorld, late: { id: string }, blockerIds: readonly string[]) {
  expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ activated: [], failed: [late.id], errors: [] });
  expect((await w.business(late.id)).activation).toMatchObject({ status: 'failed', failureReason: REBUILD_REQUIRED });
  const failed = (await w.auditEvents(late.id)).find((event) => event.action === 'employment.activation.failed');
  const detail = failed?.after?.detail as { blockers: { id: string }[]; truncated: boolean };
  expect(
    detail.blockers.map(({ id }) => id),
    '失败审计的阻塞明细是旧窗口 [计划日, 执行日) 内的记录',
  ).toEqual(blockerIds);
  expect(detail.truncated).toBe(false);
  expect(
    await failureDetailKeys(w, late.id),
    '尝试、审计、outbox 的失败明细字段与修前相同（F-641 第 7 轮 P2-10）',
  ).toEqual({
    attempts: [DETAIL_KEYS],
    audit: [DETAIL_KEYS],
    outbox: [DETAIL_KEYS],
  });
}

/** 迟到调动重建失败的明细字段：只有窗口样本与截断标记，完整拦路成员只属于条件 h（离职 / 退休）。 */
const DETAIL_KEYS = ['blockers', 'executionDate', 'plannedEffectiveDate', 'truncated'];

/** 失败尝试、失败审计 after.detail、outbox payload.after.detail 三处各自的字段集合（按字母序）。 */
async function failureDetailKeys(w: ActivationWorld, businessId: string) {
  const tenant = w.session.tenant.id;
  return withTenant(w.db, tenant, async (tx) => {
    const keys = async (statement: ReturnType<typeof sql>) =>
      rowsOf<{ keys: string[] }>(await tx.execute(statement)).map((row) => row.keys);
    const sorted = (detail: ReturnType<typeof sql>) =>
      sql`ARRAY(SELECT k FROM jsonb_object_keys(${detail}) k ORDER BY k)`;
    return {
      attempts: await keys(sql`SELECT ${sorted(sql`detail`)} AS keys FROM employment_activation_attempts
        WHERE tenant_id=${tenant} AND business_id=${businessId}::uuid AND outcome='failed' ORDER BY attempt_no`),
      audit: await keys(sql`SELECT ${sorted(sql`after->'detail'`)} AS keys FROM audit_events
        WHERE tenant_id=${tenant} AND object_id=${businessId} AND action='employment.activation.failed'`),
      outbox: await keys(sql`SELECT ${sorted(sql`payload->'after'->'detail'`)} AS keys FROM employment_outbox
        WHERE tenant_id=${tenant} AND object_id::text=${businessId} AND event_type='employment.activation.failed'`),
    };
  });
}

describe('AC-ORG-39 A 类：发令前的有效来源是另一条传播', () => {
  it('命中：I 的工作地是 H 传播来的（forward-update），HR 再改 I，命令传给 O → 迟到落地 REBUILD_REQUIRED，零写入', async () => {
    const s = await scene('f036-s4p-a-hit');
    s.w.session.setNow('2026-10-08T01:00:00Z');
    await edit(s.w, s.inside.id, { place: '丙地点' });
    const before = await state(s, s.employee.id);

    await expectRejected(s.w, s.late, [s.inside.id]);
    expect(await state(s, s.employee.id), '载荷、时间轴、来源行、命令台账都不动').toEqual(before);
  });

  it('命中且旧窗口为空：I、O 都在落地日之后（10-12、10-14），旧门禁无 blocker 也必须 REBUILD_REQUIRED，零写入', async () => {
    const s = await scene('f036-s4p-a-empty-window', ['2026-10-12', '2026-10-14']);
    s.w.session.setNow('2026-10-08T01:00:00Z');
    await edit(s.w, s.inside.id, { place: '丙地点' });
    const before = await state(s, s.employee.id);

    await expectRejected(s.w, s.late, []);
    expect(await state(s, s.employee.id), '载荷、时间轴、来源行、命令台账都不动').toEqual(before);
  });

  it('不命中：I 被改的字段发令前是复制来源（不是传播）→ 照常自动重建落地，命令沿用', async () => {
    const s = await scene('f036-s4p-a-miss');
    s.w.session.setNow('2026-10-08T01:00:00Z');
    await edit(s.w, s.inside.id, { employmentForm: 'regular' });

    expect(await s.w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({
      activated: [s.late.id],
      failed: [],
      errors: [],
    });
    expect((await s.w.session.record(s.outside.id)).fields).toMatchObject({ employmentForm: 'regular' });
  });
});

/** H 入职；R（10-07）、I（10-10，与 L 落地日同日）、O（10-11）由组织改名联动生成；L 计划日 10-05、10-10 落地。 */
async function sameDayScene(label: string, withEarly = true) {
  const w = await activationWorld(database().db, label);
  const { employee } = await w.hired();
  const first = withEarly ? await rename(w, w.from, '2026-10-07') : w.from;
  const second = await rename(w, first, '2026-10-10');
  await rename(w, second, '2026-10-11');
  const adjustments = (await w.session.records(employee.id, '2026-10-11')).filter(
    ({ kind }) => kind === 'org_adjustment',
  );
  const [early, sameDay, outside] = withEarly ? adjustments : [undefined, ...adjustments];
  const late = await w.approve(await w.apply(employee.id, '2026-10-05', { place: '调动地点' }), '2026-10-03T02:00:00Z');
  return { w, employee, late, early: early!, sameDay: sameDay!, outside: outside! };
}

describe('AC-ORG-39 B 类：来源被同日落地的迟到调动让出顺序号', () => {
  it('命中：I 与 L 落地日同日（L 插在它前面、I 后移一位），HR 在当日改过 I → REBUILD_REQUIRED，零写入', async () => {
    const s = await sameDayScene('f036-s4p-b-hit');
    s.w.session.setNow('2026-10-10T00:30:00Z');
    await edit(s.w, s.sameDay.id, { place: '当日地点' });
    const before = await state(s, s.employee.id);

    await expectRejected(s.w, s.late, [s.early.id]);
    expect(await state(s, s.employee.id), '载荷、时间轴、来源行、命令台账都不动').toEqual(before);
  });

  it('命中且旧窗口为空：没有 10-07 的 R，旧窗口 [10-05, 10-10) 里没有任何记录，也必须 REBUILD_REQUIRED，零写入', async () => {
    const s = await sameDayScene('f036-s4p-b-empty-window', false);
    s.w.session.setNow('2026-10-10T00:30:00Z');
    await edit(s.w, s.sameDay.id, { place: '当日地点' });
    const before = await state(s, s.employee.id);

    await expectRejected(s.w, s.late, []);
    expect(await state(s, s.employee.id), '载荷、时间轴、来源行、命令台账都不动').toEqual(before);
  });

  it('不命中：同日让位的是 I，但命令的来源是不让位的 R（10-07）→ 照常自动重建落地，命令沿用', async () => {
    const s = await sameDayScene('f036-s4p-b-miss');
    s.w.session.setNow('2026-10-08T01:00:00Z');
    await edit(s.w, s.early.id, { place: '早先地点' });

    expect(await s.w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({
      activated: [s.late.id],
      failed: [],
      errors: [],
    });
    // I 后移到 L 之后，O 的前驱换成 L：R 的命令按镜像不命中，O 随 L。
    expect((await s.w.session.record(s.outside.id)).fields).toMatchObject({ place: '调动地点' });
  });
});
