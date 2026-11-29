import { beforeAll, describe, expect, it } from 'vitest';
import { employmentCycles, eq } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { auditApi } from './AC-AUD-support.js';
import {
  clientAt,
  ports,
  restricted,
  restrictedAuthorizer,
  world as buildWorld,
  type World,
} from './support/integration-plans-world.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const world = (label: string) => buildWorld(database, label);
const at = (date: string) => new Date(`${date}T08:00:00Z`);
const ids = (body: { items: { cycleId?: string; id?: string }[] }) => body.items.map((item) => item.cycleId ?? item.id);

describe('AC-ON-BE16-02 第 2 轮 P1-1 当前任职定位器按租户今日生效记录', () => {
  let w: World;
  beforeAll(async () => {
    w = await world('ZZ_BE16_R2_LOC');
  });

  it('未来调动生效前计划仍属原部门，生效当日起随新部门；列表、计数、详情、审计同一口径', async () => {
    const { employeeId, cycleId } = await w.hire(`ZZ_BE16_调动_${uniqueSuffix()}`, w.orgA);
    const plan = await w.start(cycleId, w.orgA);
    await w.business(employeeId, {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-12-10',
      fields: { departmentId: w.orgB },
    });
    const config = (orgs: string[]) => ({ employment: orgs, plan: orgs });
    const audit = async (orgs: string[], date: string) =>
      (
        await auditApi(w.db, () => at(date), { authorize: restrictedAuthorizer(config(orgs)) }).dataChanges(w.as, {
          objectId: plan.id,
        })
      ).items;
    const probe = async (orgs: string[], date: string) => {
      const api = restricted(w, config(orgs), at(date));
      const counts = await w.json<{ counts: Record<string, number> }>(await w.get('/views', api));
      const list = await w.json<{ items: { id: string }[]; total: number }>(await w.get('/views/initiated', api));
      const detail = (await w.get(`/plans/${plan.id}`, api)).status;
      return { count: counts.counts.initiated, listed: ids(list).includes(cycleId), total: list.total, detail };
    };

    // 今日（11-21）员工仍在部门甲：仅部门乙范围看不到，部门甲范围看得到。
    expect(await probe([w.orgB], '2026-11-21')).toMatchObject({ count: 0, total: 0, listed: false, detail: 404 });
    expect(await audit([w.orgB], '2026-11-21')).toEqual([]);
    expect(await probe([w.orgA], '2026-11-21')).toMatchObject({ count: 1, total: 1, listed: true, detail: 200 });
    expect(await audit([w.orgA], '2026-11-21')).toHaveLength(1);

    // 调动生效当日（12-10）起员工在部门乙：范围对调。
    expect(await probe([w.orgB], '2026-12-10')).toMatchObject({ count: 1, total: 1, listed: true, detail: 200 });
    expect(await audit([w.orgB], '2026-12-10')).toHaveLength(1);
    expect(await probe([w.orgA], '2026-12-10')).toMatchObject({ count: 0, total: 0, listed: false, detail: 404 });
    expect(await audit([w.orgA], '2026-12-10')).toEqual([]);
  });
});

describe('AC-ON-BE16-02 第 2 轮 P2-1 未发起按当前有效周期与入职 / 实习转正事实', () => {
  let w: World;
  beforeAll(async () => {
    w = await world('ZZ_BE16_R2_NOTSTARTED');
  });
  const listed = async (date: string) => ids(await w.json(await w.get('/views/not-started', clientAt(w, date))));
  const counted = async (date: string) =>
    (await w.json<{ counts: Record<string, number> }>(await w.get('/views', clientAt(w, date)))).counts['not-started'];

  it('未来入职生效前不进未发起，生效当日起进入', async () => {
    const { cycleId } = await w.hire(`ZZ_BE16_未来入职_${uniqueSuffix()}`, w.orgA, '2026-12-01');
    expect(await listed('2026-11-21')).not.toContain(cycleId);
    const before = await counted('2026-11-21');
    expect(await listed('2026-12-01')).toContain(cycleId);
    expect(await counted('2026-12-01')).toBe(before! + 1);
  });

  it('实习生入职是入职事实；实习转正开新周期，转正生效当日起新周期进入、旧实习周期退出', async () => {
    const { employeeId, cycleId } = await w.hire(`ZZ_BE16_实习_${uniqueSuffix()}`, w.orgA, '2026-11-18', {
      fields: { departmentId: w.orgA, employType: 'intern' },
    });
    await w.business(employeeId, {
      kind: 'intern_regularization',
      mode: 'direct',
      effectiveDate: '2026-12-05',
      fields: {},
    });
    const regularized = await w.run(async (tx) =>
      (await tx.select().from(employmentCycles).where(eq(employmentCycles.employeeId, employeeId))).find(
        ({ entryType }) => entryType === 'intern_regularization',
      ),
    );
    expect(regularized).toBeDefined();
    // 转正生效前：只有实习入职周期是当前有效的入职事实，转正周期尚未生效。
    expect(await listed('2026-11-21')).toContain(cycleId);
    expect(await listed('2026-11-21')).not.toContain(regularized!.id);
    // 转正生效当日：新周期成为候选转正事实，旧实习周期已结束、不再当前有效。
    expect(await listed('2026-12-05')).toContain(regularized!.id);
    expect(await listed('2026-12-05')).not.toContain(cycleId);
  });

  it('已有任一次发起（含已终止）的周期不再出现在未发起', async () => {
    const cycleId = await w.staff(`ZZ_BE16_已发起_${uniqueSuffix()}`, w.orgA);
    expect(await listed('2026-11-21')).toContain(cycleId);
    const plan = await w.start(cycleId, w.orgA);
    expect(await listed('2026-11-21')).not.toContain(cycleId);
    await w.run(async (tx) => (await ports()).terminateIntegrationPlan(tx, w.ctx(plan.revision), plan.id));
    expect(await listed('2026-11-21')).not.toContain(cycleId);
  });
});

describe('AC-ON-BE16-02 第 2 轮 P2-2 过期未完成包含尚未开启的任务，即将到期仍要求可执行', () => {
  let w: World;
  beforeAll(async () => {
    w = await world('ZZ_BE16_R2_OVERDUE');
  });

  it('开启调度未跑：scheduled 任务截止日已过也算过期未完成，但不算即将到期', async () => {
    const cycleId = await w.staff(`ZZ_BE16_逾期调度_${uniqueSuffix()}`, w.orgA);
    const plan = await w.start(cycleId, w.orgA);
    const tasks = await w.taskRows(plan.id);
    const scheduled = tasks.find(({ name }) => name === 'ZZ_BE16_待开')!;
    expect(scheduled.status).toBe('scheduled');
    const names = async (view: string, date: string) =>
      (
        await w.json<{ items: { id: string; planId: string; name: string }[] }>(
          await w.get(`/views/${view}`, clientAt(w, date)),
        )
      ).items
        .filter((item) => item.planId === plan.id)
        .map(({ name }) => name);

    // 12-05：待开任务（12-07 截止，提醒 3 天）尚在提醒窗口但还没开启，不算即将到期。
    expect(await names('due-soon', '2026-12-05')).not.toContain('ZZ_BE16_待开');
    // 12-10：截止日已过，调度从未开启它，仍须进入过期未完成。
    expect(await names('overdue', '2026-12-10')).toContain('ZZ_BE16_待开');
    const counts = (await w.json<{ counts: Record<string, number> }>(await w.get('/views', clientAt(w, '2026-12-10'))))
      .counts;
    expect(counts.overdue).toBeGreaterThanOrEqual(1);
  });

  it('已完成与终止的任务不进过期未完成', async () => {
    const cycleId = await w.staff(`ZZ_BE16_逾期完成_${uniqueSuffix()}`, w.orgA);
    const plan = await w.start(cycleId, w.orgA);
    const open = (await w.taskRows(plan.id)).find(({ name }) => name === 'ZZ_BE16_逾期')!;
    await w.run(async (tx) =>
      (await ports()).settleIntegrationTask(tx, w.ctx(open.revision), open.id, { score: 'ok' }),
    );
    const overdue = await w.json<{ items: { id: string }[] }>(await w.get('/views/overdue', clientAt(w, '2026-11-21')));
    expect(overdue.items.map(({ id }) => id)).not.toContain(open.id);
  });
});
