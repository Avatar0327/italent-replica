/**
 * AC-TEN-06 备份恢复的 JSON null 保真与按表内容哈希（甲-4a，DEC-1174②；Fable 5-deploy F-10）：
 * - jsonb 列里的 JSON null 与 SQL NULL 是两种值：备份→恢复后逐值一致（jsonb_typeof 区分），
 *   NOT NULL 的 jsonb 列存着 JSON null 时恢复不得整体失败；
 * - 恢复校验按表计算内容哈希（同一规范化序列化），与备份清单里的哈希比对；篡改一行（即便重算整体校验和）
 *   在写入前即被拒绝并指出表名；
 * - 备份格式带了表哈希，旧格式备份不兼容，读到即明确报错（DEC-402）。
 */
import { randomBytes } from 'node:crypto';
import {
  backupChecksum,
  BackupIntegrityError,
  type Db,
  exportTenantBackup,
  importTenantBackup,
  openBackup,
  sealBackup,
  sql,
  type TenantBackup,
  tenants,
  withPlatform,
  withTenant,
} from '@italent/db';
import { createTestDb, useTestDb } from '@italent/testkit';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { newUser, provisioned, type ProvisionResult, seedOperator } from './support/platform-api.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const testDb = useTestDb();

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

const RESTORE_TIMEOUT = { timeout: 90_000 };

describe('AC-TEN-06 备份恢复：JSON null 保真与按表内容哈希', RESTORE_TIMEOUT, () => {
  let operator: Awaited<ReturnType<typeof seedOperator>>;
  let a: ProvisionResult;
  let overrideKey: string;
  let backup: TenantBackup;
  /** 没有 JSON null 夹具行的备份：篡改 / 旧格式用例只验证各自的拒绝原因，不受 JSON null 缺陷干扰。 */
  let plain: TenantBackup;
  const targets: { close(): Promise<void> }[] = [];

  afterEach(async () => {
    while (targets.length) await targets.pop()!.close();
  });

  async function target(): Promise<Db> {
    const handle = await createTestDb();
    targets.push(handle);
    return handle.db;
  }

  /** 三种值的类型形态：可空列的 JSON null、NOT NULL 列的 JSON null、SQL NULL（jsonb_typeof 为 NULL）。 */
  async function shape(db: Db, tenantId: string) {
    return withTenant(db, tenantId, async (tx) => ({
      audit: rowsOf<{ object_id: string; before: string | null; after: string | null }>(
        await tx.execute(sql`
          SELECT object_id, jsonb_typeof("before") AS "before", jsonb_typeof("after") AS "after"
            FROM audit_events WHERE object_id LIKE 'jn-%' ORDER BY object_id`),
      ),
      overrides: rowsOf<{ key: string; value: string }>(
        await tx.execute(sql`
          SELECT key, jsonb_typeof(value) AS value FROM tenant_setting_overrides WHERE key = ${overrideKey}`),
      ),
    }));
  }

  beforeAll(async () => {
    const { db } = testDb();
    const api = tenantApi(db, { authorize: undefined });
    operator = await seedOperator(db);
    const admin = await newUser(db, 'jn-admin');
    a = await provisioned(api, operator, { firstAdminUserId: admin.id, exceptionAdminUserId: admin.id });
    const [setting] = rowsOf<{ key: string }>(
      await db.execute(sql`SELECT key FROM system_settings ORDER BY key LIMIT 1`),
    );
    overrideKey = setting!.key;
    plain = await exportTenantBackup(db, { tenantId: a.tenant.id, codeVersion: 'plain' }, cmd(operator.id));
    await withTenant(db, a.tenant.id, async (tx) => {
      // 可空 jsonb 列：JSON null 与 SQL NULL 各占一行，另有一行普通值作对照
      await tx.execute(sql`
        INSERT INTO audit_events (tenant_id, action, object_type, object_id, "before", "after")
        VALUES (${a.tenant.id}, 'jn.test', 'jn', 'jn-1', 'null'::jsonb, NULL),
               (${a.tenant.id}, 'jn.test', 'jn', 'jn-2', NULL, 'null'::jsonb),
               (${a.tenant.id}, 'jn.test', 'jn', 'jn-3', '{"k":null}'::jsonb, '[null]'::jsonb)`);
      // NOT NULL jsonb 列里存 JSON null
      await tx.execute(sql`
        INSERT INTO tenant_setting_overrides (tenant_id, key, value, updated_by)
        VALUES (${a.tenant.id}, ${overrideKey}, 'null'::jsonb, ${admin.id})`);
    });
    backup = await exportTenantBackup(db, { tenantId: a.tenant.id, codeVersion: 'json-null' }, cmd(operator.id));
  });

  it('夹具自检：源库里三种值确实可由 jsonb_typeof 区分', async () => {
    expect(await shape(testDb().db, a.tenant.id)).toEqual({
      audit: [
        { object_id: 'jn-1', before: 'null', after: null },
        { object_id: 'jn-2', before: null, after: 'null' },
        { object_id: 'jn-3', before: 'object', after: 'array' },
      ],
      overrides: [{ key: overrideKey, value: 'null' }],
    });
  });

  it('备份→恢复后：可空列 JSON null、NOT NULL 列 JSON null、SQL NULL 逐值一致', async () => {
    const isolated = await target();
    await importTenantBackup(isolated, backup, cmd(operator.id));
    expect(await shape(isolated, a.tenant.id)).toEqual(await shape(testDb().db, a.tenant.id));
  });

  it('加密封装往返后同样保真（落盘的是同一份备份）', async () => {
    const key = randomBytes(32);
    const reopened = openBackup(sealBackup(backup, key), key);
    const isolated = await target();
    await importTenantBackup(isolated, reopened, cmd(operator.id));
    expect(await shape(isolated, a.tenant.id)).toEqual(await shape(testDb().db, a.tenant.id));
  });

  it('篡改一行（重算整体校验和）：写入前按表哈希拒绝并指出表名，目标保持为空', async () => {
    const forged = structuredClone(plain);
    expect(forged.tables.audit_events!.length).toBeGreaterThan(0);
    forged.tables.audit_events![0]!.object_id = '篡改';
    forged.manifest.checksum = backupChecksum(forged);
    const isolated = await target();
    const failure = await importTenantBackup(isolated, forged, cmd(operator.id)).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BackupIntegrityError);
    expect(failure).toMatchObject({ reason: 'TABLE_HASH_MISMATCH' });
    expect((failure as Error).message).toContain('audit_events');
    expect(await withPlatform(isolated, (tx) => tx.select().from(tenants))).toEqual([]);
  });

  it('旧格式备份不兼容：导入与解密读取都明确报 FORMAT_UNSUPPORTED', async () => {
    const legacy = structuredClone(plain);
    (legacy.manifest as { formatVersion: number }).formatVersion = 1;
    legacy.manifest.checksum = backupChecksum(legacy);
    const isolated = await target();
    await expect(importTenantBackup(isolated, legacy, cmd(operator.id))).rejects.toMatchObject({
      reason: 'FORMAT_UNSUPPORTED',
    });
    const key = randomBytes(32);
    expect(() => openBackup(sealBackup(legacy, key), key)).toThrow(
      expect.objectContaining({ reason: 'FORMAT_UNSUPPORTED' }),
    );
  });
});
