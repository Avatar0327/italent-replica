import { randomUUID } from 'node:crypto';
import { sql, withPlatform, withTenant } from '@italent/db';
import { describe, expect, it } from 'vitest';
import { deferConfirmationRelations, needsConfirmationRelations } from './f648-fixture.js';
import { testDbMode } from './test-db.js';
import { useTestDb } from './vitest.js';

it('DEC-1236：确认入口和恢复验收使用真实维护，其他 PG 验收才可推迟建模', () => {
  expect(needsConfirmationRelations(undefined)).toBe(true);
  for (const file of ['AC-360-F648-relation-store', 'AC-360-R2-access', 'AC-EMP-F058-avatar-token', 'AC-TEN-06']) {
    expect(needsConfirmationRelations(`/repo/tests/acceptance/${file}.test.ts`)).toBe(true);
  }
  expect(needsConfirmationRelations('/repo/tests/acceptance/AC-TRF-F181a-draft-guard.test.ts')).toBe(false);
});

describe.skipIf(testDbMode() !== 'pg')('DEC-1236：PG 确认关系夹具', () => {
  const database = useTestDb({ confirmationRelations: true });
  it('推迟建模后，意外读取必须令该文件失败', async () => {
    const handle = database();
    const { db } = handle;
    const tenant = randomUUID();
    const check = await deferConfirmationRelations(handle);
    await withPlatform(db, (tx) =>
      tx.execute(sql`INSERT INTO tenants(id, code, name) VALUES (${tenant}, ${tenant}, '合成租户')`),
    );
    const [storage] = (await db.execute(sql`
      SELECT f648_relation.tenant_read_table(${tenant}::uuid) IS NULL AS missing
    `)) as unknown as { missing: boolean }[];
    expect(storage?.missing).toBe(true);
    await expect(check()).resolves.toBeUndefined();
    await expect(
      withTenant(db, tenant, (tx) =>
        tx.execute(sql`
        SELECT public.f648_relation_counts(${tenant}::uuid, ${randomUUID()}::uuid, '2026-10-01'::date)
      `),
      ),
    ).rejects.toMatchObject({ cause: { code: '55000' } });
    await expect(check()).rejects.toThrow('请使用 useTestDb');
  });
});
