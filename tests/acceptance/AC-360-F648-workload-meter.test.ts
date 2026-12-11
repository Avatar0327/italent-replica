/** AC-360-F648 片③ P2-1：Result 节点的执行页必须进入总账。 */
import { randomUUID } from 'node:crypto';
import { sql, withPlatform, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { assertPageBudget, observeWorkload, totalPages, workload } from './support/f648-workload.js';

const database = useTestDb();

it.each([787, 1_000_000])('AC-360-F648：模型 Result 根的实际 %i 页不可漏计', async (pages) => {
  // 第一档来自原执行计划。第二档保留节点形状，只放大内部缓冲区读取。
  const plan = { 'Node Type': 'Result', 'Actual Rows': 1, 'Actual Loops': 1, 'Shared Hit Blocks': pages };
  const captured = [{ 'QUERY PLAN': [{ Plan: plan }] }];
  const work = await workload(database().db, randomUUID(), [], 'default', [captured]);
  expect(totalPages(work), '无 Relation Name 的 Result 也必须计入顶层原执行页数').toBe(pages);
});

it('AC-360-F648：读模型内部额外读取命中单路门槛，返回计数保持相同', async () => {
  const { db } = database();
  const tenant = randomUUID();
  const employee = randomUUID();
  await withPlatform(db, (tx) =>
    tx.execute(sql`INSERT INTO tenants(id, code, name) VALUES (${tenant}, ${tenant}, '合成租户')`),
  );
  const read = () =>
    observeWorkload(db, (origin) =>
      withTenant(origin, tenant, (tx) =>
        tx.execute(sql`SELECT public.f648_relation_counts(${tenant}, ${employee}, '2026-10-01') AS counts`),
      ),
    );
  const baseline = await read();
  await db.execute(sql`CREATE TABLE f648_relation.test_model_scan(tenant_id uuid not null, value text not null)`);
  await db.execute(sql`ALTER TABLE f648_relation.test_model_scan ALTER COLUMN value SET STORAGE PLAIN`);
  await db.execute(sql`INSERT INTO f648_relation.test_model_scan
    SELECT ${tenant}, repeat('x', 3000) FROM generate_series(1, 2400)`);
  await db.execute(sql`
    DO $probe$
    DECLARE definition text := pg_get_functiondef('public.f648_relation_counts(uuid,uuid,date)'::regprocedure);
    BEGIN
      EXECUTE replace(definition, 'RETURN f648_relation.read_counts',
        'PERFORM sum(octet_length(value)) FROM f648_relation.test_model_scan WHERE tenant_id = p_tenant;
        RETURN f648_relation.read_counts');
    END
    $probe$`);
  const inflated = await read();
  expect(inflated.values).toEqual(baseline.values);
  expect(inflated.modelPages - baseline.modelPages, '模型内部读取必须进入顶层读页').toBeGreaterThanOrEqual(512);
  expect(() =>
    assertPageBudget(
      '模型内部额外读取',
      { enabled: inflated.modelPages, disabled: inflated.modelPages },
      baseline.modelPages,
    ),
  ).toThrow('单路总页数');
  process.stdout.write(`模型额外读取负对照 ${baseline.modelPages}→${inflated.modelPages}\n`);
});
