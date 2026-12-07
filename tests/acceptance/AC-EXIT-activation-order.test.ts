/**
 * R2-T03 B3-1 / AC-DM-14（共存）、26：离职与调动的先后——前序 0a、终止依赖、单一队列、§5.8 摘下已落地未来调动。
 * 覆盖 B-10、B-11 / B-11a / B-11b（编排器层）、B-85a / B-85b（不含撤销入口）、B-87 ①′ / ②（对照例；公开入口版见 AC-EXIT-open-order）。
 * 入口只用内部编排器（activateExit）；调动一侧走公开的调度 / 审批端口（关口只拦离职）。
 */
import './support/exit-gate-enforced.js';
import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { pendingActivations } from '../../apps/api/src/modules/employment/activation-store.js';
import { operatorRebuildActor } from '../../apps/api/src/modules/employment/late-rebuild.js';
import { runEmploymentTransition } from '../../apps/api/src/modules/employment/transitions.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { revocable } from './support/revocable-rights.js';
import { queueContext } from './AC-EXIT-queue-support.js';
import { exitActivationWorld, type ExitActivationWorld } from './AC-EXIT-activation-support.js';

const database = useTestDb();
const TODAY = '2026-10-06';
const world = (label: string) => exitActivationWorld(database().db, label, TODAY);

/** 已批准、未到计划日的调动申请（调度与审批端口都不会提前落地）。 */
async function approvedTransfer(x: ExitActivationWorld, effectiveDate: string, approveAt = TODAY) {
  const applied = await x.apply(x.employee.id, effectiveDate, { departmentId: x.to.id });
  return x.approve(applied, `${approveAt}T02:00:00Z`);
}

const queueOf = (x: ExitActivationWorld, today: string) =>
  withTenant(x.db, x.session.tenant.id, (tx) =>
    pendingActivations(tx, queueContext(x, today), x.employee.id).then((rows) => rows.map((row) => row.id)),
  );

describe('AC-DM-26 B-11 迟到调动与离职交错（§10.1，场景 S：T 计划 10-10、离职 E = 10-16、10-18 执行）', () => {
  async function scenario(label: string) {
    const x = await world(label);
    const transfer = await approvedTransfer(x, '2026-10-10');
    const leave = await x.directLeave('2026-10-15');
    return { x, transfer, leave };
  }

  // 原 ①～④ 的前提是“区间内有在途 / 已批准离职 → 迟到调动 T 记 REBUILD_REQUIRED、离职 PREDECESSOR_FAILED 挂起”，
  // 即旧条件 b。S5′ 去掉条件 b（DEC-1128），T 与离职都落地；失败 / 挂起 / 重试语义随 S7′ 重新定义（DEC-1137）。
  it('① 调度到期：T 与离职都落地（原 T REBUILD_REQUIRED、离职挂起），队列清空，时间轴 A → T → 离职', async () => {
    const { x, transfer, leave } = await scenario('b11-1');
    expect(await queueOf(x, '2026-10-18')).toEqual([transfer.id, leave.id]);
    expect(await x.runScheduler('2026-10-18T01:00:00Z')).toMatchObject({
      activated: [transfer.id, leave.id],
      failed: [],
      suspended: [],
    });
    expect((await x.attempts(transfer.id)).map((row) => row.outcome)).toEqual(['effective']);
    expect((await x.attempts(leave.id)).map((row) => row.outcome)).toEqual(['effective']);
    expect([await x.stateOfBusiness(transfer.id), await x.stateOfBusiness(leave.id)]).toEqual([
      'effective',
      'effective',
    ]);
    expect((await x.timeline()).map((row) => [row.kind, row.start_date])).toEqual([
      ['hire', '2026-09-01'],
      ['transfer', '2026-10-18'],
      ['leave', '2026-10-18'],
    ]);
    expect(await queueOf(x, '2026-10-18')).toEqual([]);
  });

  it('② HR 先重试离职：前序 T 尚未执行 → 409 ACTIVATION_PREDECESSOR_PENDING，无写入', async () => {
    const { x, leave } = await scenario('b11-2');
    const before = await x.stateOf(x.employee.id);
    await expect(x.activate(leave.id, '2026-10-18', { trigger: 'retry' })).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'ACTIVATION_PREDECESSOR_PENDING' },
    });
    expect(await x.stateOf(x.employee.id)).toEqual(before);
  });
  it.todo('② 后半：T 失败后 HR 重试 T 仍失败、离职仍挂起（S7′：T 失败源于区间内离职，条件 h 放开后重定）');

  it('③ 前半：离职 10-18 才批准，T 尚未执行 → 审批落地不落地、不记尝试', async () => {
    const x = await world('b11-3a');
    const transfer = await approvedTransfer(x, '2026-10-10');
    const leave = await x.approvedLeave('2026-10-15', '2026-10-18');
    expect(await x.activate(leave.id, '2026-10-18', { trigger: 'approval' })).toMatchObject({ outcome: 'pending' });
    expect(await x.attempts(leave.id)).toEqual([]);
    expect((await x.timeline()).map((row) => row.kind)).toEqual(['hire']);
    expect(await x.stateOfBusiness(transfer.id)).toBe('approved');
  });

  // 原后半（区间内离职触发 T 重建失败、离职因终止依赖挂起）是条件 b / h 的语义，随 S7′ 重定（DEC-1137、DEC-1138）。
  it.todo('③ 后半（失败侧）：T 10-18 才批准且区间内有离职，T 重建失败、离职因终止依赖挂起（S7′：条件 h 放开后重定）');

  it('③ 后半（成功侧）：T 10-18 才批准，审批入口有范围与字段写权 → T 落地，离职随后按序落地', async () => {
    const y = await world('b11-3b');
    const leaveB = await y.directLeave('2026-10-15');
    const applied = await y.apply(y.employee.id, '2026-10-10', { departmentId: y.to.id });
    const { authorize } = revocable();
    const result = await runEmploymentTransition(
      y.db,
      {
        tenantId: y.session.tenant.id,
        userId: y.session.user.id,
        timezone: y.session.tenant.timezone,
        now: new Date('2026-10-18T02:00:00Z'),
        commandId: randomUUID(),
        expectedRevision: (await y.business(applied.id)).revision,
      },
      {
        id: applied.id,
        action: 'approve',
        approvalRebuildActor: async () =>
          operatorRebuildActor({ scope: { ...EMPTY_SCOPE, all: true, hasDataPermission: true }, authorize }),
      },
    );
    expect(result.body).toMatchObject({ status: 'effective', effectiveDate: '2026-10-18' });
    expect(await y.attempts(applied.id)).toEqual([]);
    expect(await y.activate(leaveB.id, '2026-10-18', { trigger: 'approval' })).toMatchObject({ outcome: 'effective' });
    expect((await y.timeline()).map((row) => [row.kind, row.start_date])).toEqual([
      ['hire', '2026-09-01'],
      ['transfer', '2026-10-18'],
      ['leave', '2026-10-18'],
    ]);
  });

  it.todo('HR 删除失败的 T 后重试离职：简单顺延成功（L′ = 10-17、E′ = 10-18），计划日仍是 10-16（S7′：需 T 先失败）');

  it('B-11b 正例：T 按期先落地，离职随后落地，A → T → 离职，前驱为 T', async () => {
    const { x, transfer, leave } = await scenario('b11b');
    expect(await x.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ activated: [transfer.id] });
    expect(await x.activate(leave.id, '2026-10-16')).toMatchObject({ outcome: 'effective', postponed: false });
    expect((await x.timeline()).map((row) => row.kind)).toEqual(['hire', 'transfer', 'leave']);
  });
});

describe('AC-DM-26 B-85a / B-85b 共同迟到后删除 T 再重试离职（不含撤销入口）', () => {
  it.todo('队列 [T, 离职] 共同迟到：T 失败、离职挂起；删除 T 后离职顺延落地，位置按计划日 10-30（S7′：需 T 先失败）');
});

describe('AC-DM-26 B-87 计划日取首次顺延前的日期，同日已落地迟到调动的先后', () => {
  it('①′ 新建 L = 10-19、11-01 才执行：顺延落地，计划日 10-20，不受后续版本影响', async () => {
    const x = await world('b87-1');
    const leave = await x.approvedLeave('2026-10-19', '2026-11-01');
    expect(await x.activate(leave.id, '2026-11-01', { trigger: 'approval' })).toMatchObject({
      outcome: 'effective',
      lastWorkDate: '2026-10-31',
      effectiveDate: '2026-11-01',
    });
    expect((await x.versions(leave.id)).map((v) => v.planned)).toEqual(['2026-10-20', '2026-10-20']);
  });

  it('② 对照：T 计划 10-15 先于离职计划日 → 离职插在 T 之后、前驱 = T，不摘下', async () => {
    const x = await world('b87-3');
    const transfer = await approvedTransfer(x, '2026-10-15');
    expect(await x.runScheduler('2026-11-01T01:00:00Z')).toMatchObject({ activated: [transfer.id] });
    x.setNow('2026-11-01T01:00:00Z');
    const leave = await x.directLeave('2026-10-19');
    expect(await x.activate(leave.id, '2026-11-01')).toMatchObject({ outcome: 'effective', postponed: true });
    expect((await x.timeline()).map((row) => [row.kind, row.start_date])).toEqual([
      ['hire', '2026-09-01'],
      ['transfer', '2026-11-01'],
      ['leave', '2026-11-01'],
    ]);
    expect((await x.effects(leave.id)).map((row) => row.kind)).not.toContain('future_transfer_detached');
  });
});

describe('AC-DM-14 B-10 / DEC-725③（取代 DEC-263②）已落地未来直接调动 T：离职照常生效，T 摘下并作废', () => {
  it('摘下 T 并作废（记录保留、墓碑）、员工自 E′ 起离职；台账与审计；T 到期不再复查、不记失败', async () => {
    const x = await world('b10');
    const employee = await x.session.getEmployee(x.employee.id);
    const transfer = await x.session.business(
      x.employee.id,
      { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-25', fields: { departmentId: x.to.id } },
      employee.revision,
    );
    const leave = await x.directLeave('2026-10-20');
    expect(await x.activate(leave.id, '2026-10-21')).toMatchObject({ outcome: 'effective' });
    expect((await x.timeline()).map((row) => [row.kind, row.valid])).toEqual([
      ['hire', '[2026-09-01,2026-10-21)'],
      ['leave', '[2026-10-21,)'],
    ]);
    expect(await x.sqlRows(sql`SELECT 1 FROM employment_records WHERE id=${transfer.id}::uuid`)).toHaveLength(1);
    const effects = await x.effects(leave.id);
    const detached = effects.find((row) => row.kind === 'future_transfer_detached');
    expect(detached).toMatchObject({ phase: 'effective', target_id: transfer.id });
    expect(detached!.detail).toMatchObject({ window: { from: '2026-10-25', to: null } });
    expect(effects.filter((row) => row.kind === 'application_voided')).toMatchObject([
      { phase: 'effective', target_id: transfer.id, detail: { kind: 'transfer', effectiveDate: '2026-10-25' } },
    ]);
    expect((await x.audits(leave.id, 'employment.exit.future_transfer_warning')).length).toBe(1);
    expect((await x.audits(transfer.id, 'employment.transfer.voided_by_exit')).length).toBe(1);
    expect(await x.stateOfBusiness(transfer.id)).toBe('voided');
    // 已作废：到期调度不再复查，不产生失败尝试（DEC-725③）
    expect(await x.runScheduler('2026-10-25T01:00:00Z')).toMatchObject({ failed: [] });
    expect(await x.attempts(transfer.id)).not.toContainEqual(expect.objectContaining({ outcome: 'failed' }));
    expect((await x.timeline()).map((row) => row.kind)).toEqual(['hire', 'leave']);
  });
});
