/**
 * AC-TEN-06 备份恢复遇到原生 json 列一律失败关闭（甲-4a 第 6 轮，DEC-1174②）：
 * json（非 jsonb）单元格的数值原文经 to_jsonb / jsonb 写入会被改写（7.1200e+003 → 7120.0），写后回读也看不出，
 * 所以导出与导入都拒绝，固定错误码 NATIVE_JSON_UNSUPPORTED，指出 表.列名，不写任何数据。当前迁移库的 JSON 列全是 jsonb。
 */
import { BackupIntegrityError, type Db, exportTenantBackup, sql, tenants, withPlatform } from '@italent/db';
import { createTestDb, useTestDb } from '@italent/testkit';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { newUser, provisioned, type ProvisionResult, seedOperator } from './support/platform-api.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { importTenantBackup } from './support/tenant-restore.js';

const testDb = useTestDb();

describe('AC-TEN-06 原生 json 列：导出与导入失败关闭', { timeout: 90_000 }, () => {
  let operator: Awaited<ReturnType<typeof seedOperator>>;
  let a: ProvisionResult;
  const targets: { close(): Promise<void> }[] = [];

  afterEach(async () => {
    while (targets.length) await targets.pop()!.close();
  });

  beforeAll(async () => {
    const { db } = testDb();
    operator = await seedOperator(db);
    const admin = await newUser(db, 'nj-admin');
    const api = tenantApi(db, { authorize: undefined });
    a = await provisioned(api, operator, { firstAdminUserId: admin.id, exceptionAdminUserId: admin.id });
  });

  const addJson = (db: Db, table: string) => db.execute(sql.raw(`ALTER TABLE ${table} ADD COLUMN raw_json json`));

  async function rejected(promise: Promise<unknown>, where: string) {
    const failure = await promise.catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BackupIntegrityError);
    expect(failure).toMatchObject({ reason: 'NATIVE_JSON_UNSUPPORTED' });
    expect((failure as Error).message).toContain(where);
  }

  it('源库的租户表带原生 json 列：导出拒绝并指出 audit_events.raw_json', async () => {
    const source = await createTestDb();
    targets.push(source);
    const admin = await newUser(source.db, 'nj-src');
    const api = tenantApi(source.db, { authorize: undefined });
    const op = await seedOperator(source.db);
    const own = await provisioned(api, op, { firstAdminUserId: admin.id, exceptionAdminUserId: admin.id });
    await addJson(source.db, 'audit_events');
    await rejected(
      exportTenantBackup(source.db, { tenantId: own.tenant.id, codeVersion: 'native-json' }, cmd(op.id)),
      'audit_events.raw_json',
    );
  });

  it.each(['audit_events', 'system_settings'])(
    '目标库的 %s 带原生 json 列：导入拒绝并指出表与列，目标保持为空且系统预置不变',
    async (table) => {
      const backup = await exportTenantBackup(
        testDb().db,
        { tenantId: a.tenant.id, codeVersion: 'nj' },
        cmd(operator.id),
      );
      const isolated = await createTestDb();
      targets.push(isolated);
      await addJson(isolated.db, table);
      const before = await withPlatform(isolated.db, (tx) =>
        tx.execute(sql`SELECT * FROM system_settings ORDER BY key`),
      );
      await rejected(importTenantBackup(isolated.db, backup, cmd(operator.id)), `${table}.raw_json`);
      expect(await withPlatform(isolated.db, (tx) => tx.select().from(tenants))).toEqual([]);
      expect(
        await withPlatform(isolated.db, (tx) => tx.execute(sql`SELECT * FROM system_settings ORDER BY key`)),
      ).toEqual(before);
    },
  );
});
