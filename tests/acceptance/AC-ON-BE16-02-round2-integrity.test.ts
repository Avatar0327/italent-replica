import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  employmentBusinessObjects,
  eq,
  onboardingIntegrationPlans as plans,
  onboardingIntegrationSchemes as schemes,
  pgErrorCode,
} from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { base, world as buildWorld, type World } from './support/integration-plans-world.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const world = (label: string) => buildWorld(database, label);

describe('AC-ON-BE16-02 第 2 轮 P2-5 计划与方案、来源业务的库级关联', () => {
  let w: World;
  beforeAll(async () => {
    w = await world('ZZ_BE16_R2_FK');
  });

  /** 以已有计划为模板再插一条已终止的计划，只改被测列，其余合法。 */
  async function insertVariant(planId: string, patch: Partial<typeof plans.$inferInsert>) {
    return w
      .run(async (tx) => {
        const [row] = await tx.select().from(plans).where(eq(plans.id, planId));
        await tx.insert(plans).values({
          ...row!,
          id: randomUUID(),
          attempt: row!.attempt + 1,
          status: 'terminated',
          endedAt: new Date(),
          startKey: null,
          ...patch,
        });
      })
      .then(
        () => 'inserted',
        (error) => pgErrorCode(error) ?? String(error),
      );
  }

  it('计划的方案编号必须指向本租户存在的方案，来源业务必须属于该员工', async () => {
    const mine = await w.hire(`ZZ_BE16_外键甲_${uniqueSuffix()}`, w.orgA);
    const other = await w.hire(`ZZ_BE16_外键乙_${uniqueSuffix()}`, w.orgB);
    const plan = await w.start(mine.cycleId, w.orgA);
    const otherBusiness = await w.run(async (tx) => {
      const [row] = await tx
        .select({ id: employmentBusinessObjects.id })
        .from(employmentBusinessObjects)
        .where(eq(employmentBusinessObjects.employeeId, other.employeeId));
      return row!.id;
    });
    expect(await insertVariant(plan.id, { schemeId: randomUUID() })).toBe('23503');
    expect(await insertVariant(plan.id, { sourceBusinessId: randomUUID() })).toBe('23503');
    expect(await insertVariant(plan.id, { sourceBusinessId: otherBusiness })).toBe('23503');
  });

  it('端口拒绝不属于该周期员工的来源业务，且不留下计划', async () => {
    const mine = await w.hire(`ZZ_BE16_来源甲_${uniqueSuffix()}`, w.orgA);
    const other = await w.hire(`ZZ_BE16_来源乙_${uniqueSuffix()}`, w.orgB);
    const otherBusiness = await w.run(async (tx) => {
      const [row] = await tx
        .select({ id: employmentBusinessObjects.id })
        .from(employmentBusinessObjects)
        .where(eq(employmentBusinessObjects.employeeId, other.employeeId));
      return row!.id;
    });
    await expect(w.start(mine.cycleId, w.orgA, { sourceBusinessId: otherBusiness })).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'INTEGRATION_SOURCE_BUSINESS_MISMATCH' },
    });
    expect(await w.run((tx) => tx.select().from(plans).where(eq(plans.staffId, mine.cycleId)))).toEqual([]);
  });

  it('已被计划引用的方案删除时归档：方案对外不可见，历史计划仍可读；未被引用的方案物理删除', async () => {
    const adminDelete = (id: string, revision: number) =>
      w.api.request('DELETE', `${base}/schemes/${id}`, { ...w.as, ifMatch: revision });
    const referenced = await w.hire(`ZZ_BE16_归档_${uniqueSuffix()}`, w.orgA);
    const plan = await w.start(referenced.cycleId, w.orgA);
    const before = await w.json<{ items: { id: string }[] }>(await w.get('/schemes'));
    expect(before.items.map(({ id }) => id)).toContain(w.schemeA.id);

    expect((await adminDelete(w.schemeA.id, w.schemeA.revision)).status).toBe(204);
    const after = await w.json<{ items: { id: string }[] }>(await w.get('/schemes'));
    expect(after.items.map(({ id }) => id)).not.toContain(w.schemeA.id);
    expect((await w.get(`/schemes/${w.schemeA.id}`)).status).toBe(404);
    const [row] = await w.run((tx) => tx.select().from(schemes).where(eq(schemes.id, w.schemeA.id)));
    expect(row).toMatchObject({ archived: true });
    expect((await w.get(`/plans/${plan.id}`)).status).toBe(200);

    // 方案乙从未被引用：物理删除，行不再存在。
    expect((await adminDelete(w.schemeB.id, w.schemeB.revision)).status).toBe(204);
    expect(await w.run((tx) => tx.select().from(schemes).where(eq(schemes.id, w.schemeB.id)))).toEqual([]);
  });

  it('归档方案不再参与匹配：该组织新周期报未匹配，不静默命中旧方案', async () => {
    const next = await w.hire(`ZZ_BE16_归档后_${uniqueSuffix()}`, w.orgA);
    await expect(w.start(next.cycleId, w.orgA)).rejects.toMatchObject({
      details: { reason: 'INTEGRATION_SCHEME_NOT_MATCHED' },
    });
  });
});
