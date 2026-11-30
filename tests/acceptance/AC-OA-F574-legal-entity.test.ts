/**
 * F-574 部门法人归属可按生效日查询（DEC-1025，R2-T08 AC-OA-09 的部门归属侧）：
 * 独立版本表 org_legal_entity_versions（只增不改的版本链），服务层 legalEntityOf(tx, tenant, orgId, asOf)；
 * 本单不加写路由，测试经内部服务函数 appendLegalEntityVersion 造数。读写一律在对应租户的 withTenant 内（F-212）。
 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { transferWorld } from './AC-OA-11cb-support.js';
import { legalEntityApi } from './AC-OA-F574-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();

async function setup(label: string) {
  const w = await transferWorld(testDb().db, label);
  const companyX = await w.otherLegalCompany('ZZ_法人X');
  const companyY = await w.otherLegalCompany('ZZ_法人Y');
  const { append, attribution } = legalEntityApi(w);
  return { w, companyX, companyY, append, attribution };
}

describe('AC-OA-09 部门法人归属：版本链与按生效日查询', () => {
  it('同一部门先归属 X、后改归属 Y：按生效日分别读回，版本链 1→2，未设置前为空', async () => {
    const { w, companyX, companyY, append, attribution } = await setup('f574-chain');

    const first = await append({ orgId: w.a, companyId: companyX, startDate: '2026-01-01' });
    const second = await append({ orgId: w.a, companyId: companyY, startDate: '2026-12-01' });

    expect(first.versionNo).toBe(1);
    expect(second.versionNo).toBe(2);
    expect(await attribution(w.a, '2025-12-31')).toBeNull();
    expect((await attribution(w.a, '2026-01-01'))?.companyId).toBe(companyX);
    expect((await attribution(w.a, '2026-11-30'))?.companyId).toBe(companyX);
    expect((await attribution(w.a, '2026-12-01'))?.companyId).toBe(companyY);
    const chain = await w.inTenant(async (tx) =>
      resultRows<{ version_no: number; previous_version_id: string | null }>(
        await tx.execute(sql`SELECT version_no, previous_version_id FROM org_legal_entity_versions
          WHERE org_id = ${w.a} ORDER BY version_no`),
      ),
    );
    expect(chain).toEqual([
      { version_no: 1, previous_version_id: null },
      { version_no: 2, previous_version_id: first.versionId },
    ]);
  });

  it('各部门各自归属：A 归属 X、B 归属 Y 互不影响；没有归属的部门不会被兜底成其他法人', async () => {
    const { w, companyX, companyY, append, attribution } = await setup('f574-per-org');
    await append({ orgId: w.a, companyId: companyX, startDate: '2026-01-01' });
    await append({ orgId: w.b, companyId: companyY, startDate: '2026-01-01' });

    expect((await attribution(w.a, '2026-11-01'))?.companyId).toBe(companyX);
    expect((await attribution(w.b, '2026-11-01'))?.companyId).toBe(companyY);
    expect(await attribution(w.subject, '2026-11-01')).toBeNull();
  });

  it('带结束日的版本：结束日当天有效，次日无归属', async () => {
    const { w, companyX, append, attribution } = await setup('f574-stop');
    await append({ orgId: w.a, companyId: companyX, startDate: '2026-01-01', stopDate: '2026-06-30' });

    expect((await attribution(w.a, '2026-06-30'))?.companyId).toBe(companyX);
    expect(await attribution(w.a, '2026-07-01')).toBeNull();
  });
});

describe('AC-OA-09 部门法人归属：校验、只增不改与租户隔离', () => {
  it('结束日早于开始日、部门不存在、法人公司不存在 → 拒绝且不落库', async () => {
    const { w, companyX, append } = await setup('f574-invalid');

    await expect(
      append({ orgId: w.a, companyId: companyX, startDate: '2026-06-01', stopDate: '2026-05-31' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(append({ orgId: randomUUID(), companyId: companyX, startDate: '2026-06-01' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(append({ orgId: w.a, companyId: randomUUID(), startDate: '2026-06-01' })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    const [count] = await w.inTenant(async (tx) =>
      resultRows<{ n: number }>(await tx.execute(sql`SELECT count(*)::int AS n FROM org_legal_entity_versions`)),
    );
    expect(count!.n).toBe(0);
  });

  it('日期边界：无效日期（2 月 30 日）→ 400 而不是 500；0001-01-01 与 9999-12-31 两端都可查', async () => {
    const { w, companyX, append, attribution } = await setup('f574-date-bounds');
    await append({ orgId: w.a, companyId: companyX, startDate: '2026-01-01' });

    await expect(attribution(w.a, '2026-02-30')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(append({ orgId: w.a, companyId: companyX, startDate: '2026-13-01' })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    expect(await attribution(w.a, '0001-01-01')).toBeNull();
    expect((await attribution(w.a, '9999-12-31'))?.companyId).toBe(companyX);
  });

  it('年零日期（0000-01-01）：读与写（开始 / 结束日期）都是 VALIDATION_FAILED，追加失败后版本链不变', async () => {
    const { w, companyX, append, attribution } = await setup('f574-year-zero');
    const first = await append({ orgId: w.a, companyId: companyX, startDate: '2026-01-01' });

    await expect(attribution(w.a, '0000-01-01')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(append({ orgId: w.a, companyId: companyX, startDate: '0000-01-01' })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    await expect(
      append({ orgId: w.a, companyId: companyX, startDate: '2026-06-01', stopDate: '0000-01-01' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const chain = await w.inTenant(async (tx) =>
      resultRows<{ id: string; version_no: number }>(
        await tx.execute(sql`SELECT id, version_no FROM org_legal_entity_versions WHERE org_id = ${w.a}`),
      ),
    );
    expect(chain).toEqual([{ id: first.versionId, version_no: 1 }]);
    expect((await attribution(w.a, '2026-11-01'))?.companyId).toBe(companyX);
  });

  it('版本只增不改：UPDATE / DELETE 历史版本一律被拒', async () => {
    const { w, companyX, companyY, append } = await setup('f574-append-only');
    await append({ orgId: w.a, companyId: companyX, startDate: '2026-01-01' });

    await expect(
      w.inTenant((tx) => tx.execute(sql`UPDATE org_legal_entity_versions SET company_id = ${companyY}::uuid`)),
    ).rejects.toThrow();
    await expect(w.inTenant((tx) => tx.execute(sql`DELETE FROM org_legal_entity_versions`))).rejects.toThrow();
  });

  it('租户隔离：别的租户的法人公司不能挂到本租户部门；换一个租户读不到本租户的归属', async () => {
    const { w, companyX, append } = await setup('f574-tenant-a');
    const other = await setup('f574-tenant-b');
    await append({ orgId: w.a, companyId: companyX, startDate: '2026-01-01' });

    await expect(append({ orgId: w.a, companyId: other.companyX, startDate: '2026-02-01' })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    expect(await other.attribution(w.a, '2026-11-01')).toBeNull();
  });
});
