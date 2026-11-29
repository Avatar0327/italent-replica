import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { employmentCycles, eq } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { world as buildWorld, type World } from './support/integration-plans-world.js';
import { hidden, notStarted, scopeProbe, visible } from './support/integration-plans-probe.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const world = (label: string) => buildWorld(database, label);
const businessRevision = async (w: World, recordId: string) =>
  ((await (await w.s.request('GET', `/businesses/${recordId}`)).json()) as { revision: number }).revision;

describe('AC-ON-BE16-02 第 3 轮 P1-1 当前任职部门取任职读模型的最新生效快照', () => {
  // 每个用例独立租户：页签计数是全租户口径，共用会互相计入。
  let w: World;
  beforeEach(async () => {
    w = await world(`ZZ_BE16_R3_LOC_${uniqueSuffix()}`);
  });

  it('任职更正改部门后：原部门范围看不到，新部门范围看得到；列表、计数、详情、审计同口径', async () => {
    const { employeeId, cycleId } = await w.hire(`ZZ_BE16_更正_${uniqueSuffix()}`, w.orgA);
    const plan = await w.start(cycleId, w.orgA);
    expect(await scopeProbe(w, plan, cycleId, [w.orgA], '2026-11-21')).toEqual(visible);
    expect(await scopeProbe(w, plan, cycleId, [w.orgB], '2026-11-21')).toEqual(hidden);

    const [record] = (await w.s.records(employeeId)).filter(({ kind }) => kind === 'hire');
    const edited = await w.s.request('PATCH', `/records/${record!.id}`, {
      ifMatch: await businessRevision(w, record!.id),
      body: { fields: { departmentId: w.orgB } },
    });
    expect(edited.status, await edited.clone().text()).toBe(200);

    expect(await scopeProbe(w, plan, cycleId, [w.orgA], '2026-11-21')).toEqual(hidden);
    expect(await scopeProbe(w, plan, cycleId, [w.orgB], '2026-11-21')).toEqual(visible);
  });

  it('在职实习员工未来转正到他部门：转正前目标部门不可见，转正当日起可见，原部门随之不可见', async () => {
    const { employeeId, cycleId } = await w.hire(`ZZ_BE16_转正_${uniqueSuffix()}`, w.orgA, '2026-11-18', {
      fields: { departmentId: w.orgA, employType: 'intern' },
    });
    await w.business(employeeId, {
      kind: 'intern_regularization',
      mode: 'direct',
      effectiveDate: '2026-12-05',
      fields: { departmentId: w.orgB },
    });
    const regularized = await w.run(async (tx) =>
      (await tx.select().from(employmentCycles).where(eq(employmentCycles.employeeId, employeeId))).find(
        ({ entryType }) => entryType === 'intern_regularization',
      ),
    );
    expect(regularized).toBeDefined();
    const next = regularized!.id;
    const plan = await w.start(next, w.orgB);

    // 转正前员工仍在实习部门甲：只有目标部门乙范围的人看不到新周期计划，部门甲范围看得到。
    expect(await scopeProbe(w, plan, next, [w.orgB], '2026-11-21')).toEqual(hidden);
    expect(await scopeProbe(w, plan, next, [w.orgA], '2026-11-21')).toEqual(visible);
    // 转正生效当日起员工在部门乙：范围对调。
    expect(await scopeProbe(w, plan, next, [w.orgB], '2026-12-05')).toEqual(visible);
    expect(await scopeProbe(w, plan, next, [w.orgA], '2026-12-05')).toEqual(hidden);
    expect(cycleId).not.toBe(next);
  });

  it('人员确实尚未入职（待入职、无生效记录）：仍按入职部门授权可见，不因兜底丢失', async () => {
    const { cycleId } = await w.hire(`ZZ_BE16_未入职_${uniqueSuffix()}`, w.orgA, '2026-12-20', {
      pendingEntry: true,
    });
    const plan = await w.start(cycleId, w.orgA);
    expect(await scopeProbe(w, plan, cycleId, [w.orgA], '2026-11-21')).toEqual(visible);
    expect(await scopeProbe(w, plan, cycleId, [w.orgB], '2026-11-21')).toEqual(hidden);
  });
});

describe('AC-ON-BE16-02 第 3 轮 P2-1 未发起按最新快照核对已生效的入职事实', () => {
  let w: World;
  beforeAll(async () => {
    w = await world('ZZ_BE16_R3_NOTSTARTED');
  });
  const pending = (name: string, date: string) =>
    w.hire(`ZZ_BE16_${name}_${uniqueSuffix()}`, w.orgA, date, { pendingEntry: true });
  const hireRecord = async (employeeId: string) =>
    (await w.s.records(employeeId, '2026-12-31')).find(({ kind }) => kind === 'hire')!;
  const action = async (employeeId: string, name: 'cancel' | 'complete', body: object) => {
    const record = await hireRecord(employeeId);
    const response = await w.s.request('POST', `/pending-entries/${record.id}/${name}`, {
      ifMatch: await businessRevision(w, record.id),
      body,
    });
    expect(response.status, await response.clone().text()).toBe(200);
  };

  it('计划入职日已过但尚未办理入职（待入职，到期未办理）：不进未发起，列表与计数一致', async () => {
    const before = await notStarted(w, '2026-11-21');
    const { cycleId } = await pending('到期未办理', '2026-11-10');
    const after = await notStarted(w, '2026-11-21');
    expect(after.cycles).not.toContain(cycleId);
    expect(after).toMatchObject({ total: before.total, count: before.count });
  });

  it('取消入职之后：最新版本入职状态为取消，不进未发起', async () => {
    const before = await notStarted(w, '2026-11-21');
    const { employeeId, cycleId } = await pending('取消入职', '2026-11-10');
    await action(employeeId, 'cancel', {});
    const after = await notStarted(w, '2026-11-21');
    expect(after.cycles).not.toContain(cycleId);
    expect(after).toMatchObject({ total: before.total, count: before.count });
  });

  it('实际办理入职后：进入未发起，列表与计数各加一', async () => {
    const before = await notStarted(w, '2026-11-21');
    const { employeeId, cycleId } = await pending('办理入职', '2026-11-10');
    expect((await notStarted(w, '2026-11-21')).cycles).not.toContain(cycleId);
    await action(employeeId, 'complete', { probation: false });
    const after = await notStarted(w, '2026-11-21');
    expect(after.cycles).toContain(cycleId);
    expect(after).toMatchObject({ total: before.total + 1, count: before.count + 1 });
  });
});
