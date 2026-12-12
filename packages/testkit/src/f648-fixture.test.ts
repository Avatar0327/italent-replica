import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql, withPlatform, withTenant } from '@italent/db';
import { describe, expect, it } from 'vitest';
import { needsConfirmationRelations, prepareConfirmationRelations } from './f648-fixture.js';
import { testDbMode } from './test-db.js';
import { useTestDb } from './vitest.js';

const acceptanceFile = (name: string) =>
  fileURLToPath(new URL(`../../../tests/acceptance/${name}.test.ts`, import.meta.url));
const unknownConfirmationFile = acceptanceFile('AC-NEW-confirmation');
const registeredFile = 'AC-TRF-F181a-draft-guard';
const rows = (result: unknown): unknown[] => (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows);

it('DEC-1239：只有登记的验收文件才可推迟建模', () => {
  expect(needsConfirmationRelations(undefined)).toBe(true);
  for (const file of ['AC-360-F648-relation-store', 'AC-360-R2-access', 'AC-EMP-F058-avatar-token', 'AC-TEN-06']) {
    expect(needsConfirmationRelations(acceptanceFile(file))).toBe(true);
  }
  expect(needsConfirmationRelations(acceptanceFile(registeredFile))).toBe(false);
});

it('未登记的新确认验收文件默认真维护', () => {
  expect(needsConfirmationRelations(unknownConfirmationFile)).toBe(true);
});

it('相同文件名但完整路径不匹配时保持真维护', () => {
  expect(needsConfirmationRelations(`tests/acceptance/${registeredFile}.test.ts`)).toBe(true);
  expect(needsConfirmationRelations(acceptanceFile(`nested/${registeredFile}`))).toBe(true);
  expect(needsConfirmationRelations(acceptanceFile(registeredFile) + '/')).toBe(true);
});

describe.skipIf(testDbMode() !== 'pg')('DEC-1239：PG 新文件默认真维护', () => {
  const database = useTestDb({ confirmationRelations: true });
  const unreadableTestPath = () => {
    throw new Error('测试路径元数据不可读');
  };
  it.each([
    { scenario: '未登记文件', readPath: () => unknownConfirmationFile },
    { scenario: '判定出错', readPath: unreadableTestPath },
  ])('$scenario 保持四个维护触发器为 O', async ({ readPath }) => {
    const handle = database();
    await prepareConfirmationRelations(handle, readPath);
    const triggers = (await handle.db.execute(sql`
      SELECT tgname, tgenabled FROM pg_trigger
      WHERE (tgrelid, tgname) IN (
        ('public.tenants'::regclass, 'f648_relation_tenant_insert'),
        ('public.org_versions'::regclass, 'f648_source_org'),
        ('public.employment_timeline'::regclass, 'f648_source_timeline'),
        ('public.employment_payload_versions'::regclass, 'f648_source_snapshot')
      ) ORDER BY tgname
    `)) as readonly unknown[];
    expect([...triggers]).toEqual([
      { tgname: 'f648_relation_tenant_insert', tgenabled: 'O' },
      { tgname: 'f648_source_org', tgenabled: 'O' },
      { tgname: 'f648_source_snapshot', tgenabled: 'O' },
      { tgname: 'f648_source_timeline', tgenabled: 'O' },
    ]);
  });
});

describe('DEC-1236 / DEC-1256：PG 与 PGlite 确认关系夹具', () => {
  const database = useTestDb({ confirmationRelations: true });
  it('推迟建模后，意外读取必须令该文件失败', async () => {
    const handle = database();
    const { db } = handle;
    const tenant = randomUUID();
    const check = await prepareConfirmationRelations(handle, () => acceptanceFile(registeredFile));
    if (!check) throw new Error('已登记文件未使用推迟建模夹具');
    await withPlatform(db, (tx) =>
      tx.execute(sql`INSERT INTO tenants(id, code, name) VALUES (${tenant}, ${tenant}, '合成租户')`),
    );
    const [storage] = rows(
      await db.execute(sql`
      SELECT f648_relation.tenant_read_table(${tenant}::uuid) IS NULL AS missing
    `),
    );
    expect(storage).toEqual({ missing: true });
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
