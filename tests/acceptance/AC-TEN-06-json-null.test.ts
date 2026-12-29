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
import { importTenantBackup } from './support/tenant-restore.js';

const testDb = useTestDb();

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

const RESTORE_TIMEOUT = { timeout: 90_000 };

const TEXT_VALUE = '{"a":[1.2300,0.1,1e+3,-0,4e-324,9007199254740993],"b":{"c":0.50,"d":[10.0,1.5]}}';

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

  /** 库里 big-1 这一行 after 的原始文本（jsonb 数值保留全部有效数字）。 */
  async function bigValue(db: Db, tenantId: string) {
    return withTenant(db, tenantId, async (tx) =>
      rowsOf<{ v: string }>(
        await tx.execute(sql`SELECT "after"::text AS v FROM audit_events WHERE object_id = 'big-1'`),
      ).map((r) => r.v),
    );
  }

  /** text-1 这一行 after 的库内文本（jsonb 保留数值的小数位数，`1.2300` 与 `1.23` 的 scale 不同）。 */
  const textValue = (db: Db, tenantId: string) => tinyValue(db, tenantId, 'text-1');

  async function tinyValue(db: Db, tenantId: string, objectId = 'tiny-1') {
    return withTenant(db, tenantId, async (tx) =>
      rowsOf<{ v: string }>(
        await tx.execute(sql`SELECT "after"::text AS v FROM audit_events WHERE object_id = ${objectId}`),
      ).map((r) => r.v),
    );
  }

  /** 把 big-1 的 after 换成长得像 JSON.rawJSON 包装的普通对象（备份文件里无法与大整数数值区分的那个写法）。 */
  function withBigAsObject(source: TenantBackup): TenantBackup {
    const swap = (r: Record<string, unknown>) =>
      r.object_id === 'big-1' ? { ...r, after: { rawJSON: '9007199254740993' } } : r;
    const forged = {
      ...source,
      tables: { ...source.tables, audit_events: source.tables.audit_events!.map(swap) },
      manifest: { ...source.manifest },
    } as TenantBackup;
    forged.manifest.checksum = backupChecksum(forged);
    return forged;
  }

  /** 导入被拒后目标库不得有任何写入：没有租户，系统预置也保持迁移后的原样。 */
  async function snapshotTarget(db: Db) {
    return withPlatform(db, async (tx) => ({
      tenants: await tx.select().from(tenants),
      settings: rowsOf(await tx.execute(sql`SELECT * FROM system_settings ORDER BY key`)),
    }));
  }

  async function rejects(forged: TenantBackup, table: string) {
    const isolated = await target();
    const before = await snapshotTarget(isolated);
    const failure = await importTenantBackup(isolated, forged, cmd(operator.id)).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BackupIntegrityError);
    expect(failure).toMatchObject({ reason: 'TABLE_HASH_MISMATCH' });
    expect((failure as Error).message).toContain(table);
    expect(await snapshotTarget(isolated)).toEqual(before);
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
      // 超出 JS 安全整数的数值：9007199254740993 经 Number 会变成 …992（P2-1）
      await tx.execute(sql`
        INSERT INTO audit_events (tenant_id, action, object_type, object_id, "after")
        VALUES (${a.tenant.id}, 'jn.test', 'jn', 'big-1', '9007199254740993'::jsonb)`);
      // 非零但小到 Number 下溢成 0 的数值（10⁻³³¹，第 3 轮 P2-1）
      await tx.execute(sql`
        INSERT INTO audit_events (tenant_id, action, object_type, object_id, "after")
        VALUES (${a.tenant.id}, 'jn.test', 'jn', 'tiny-1', '1e-331'::jsonb)`);
      // 嵌套在数组里的 4e-324：Number 把它与相邻的 5e-324 都解析成同一个值（第 4 轮 P2-1）
      await tx.execute(sql`
        INSERT INTO audit_events (tenant_id, action, object_type, object_id, "after")
        VALUES (${a.tenant.id}, 'jn.test', 'jn', 'tiny-2', '[4e-324]'::jsonb)`);
      // 嵌套数组 / 对象里的各种数值写法：尾随零、0.1、-0、指数、次正规数、大整数（第 5 轮 P2-1）
      await tx.execute(sql`
        INSERT INTO audit_events (tenant_id, action, object_type, object_id, "after")
        VALUES (${a.tenant.id}, 'jn.test', 'jn', 'text-1', ${TEXT_VALUE}::jsonb)`);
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

  it('超出安全整数的数值恢复后保持原值（P2-1）：直接导入与加密封装往返都不被 Number 改写', async () => {
    expect(await bigValue(testDb().db, a.tenant.id)).toEqual(['9007199254740993']);
    const direct = await target();
    await importTenantBackup(direct, backup, cmd(operator.id));
    expect(await bigValue(direct, a.tenant.id)).toEqual(['9007199254740993']);
    const key = randomBytes(32);
    const viaFile = await target();
    await importTenantBackup(viaFile, openBackup(sealBackup(backup, key), key), cmd(operator.id));
    expect(await bigValue(viaFile, a.tenant.id)).toEqual(['9007199254740993']);
  });

  it('改动已恢复的平台表内容（system_settings，重算整体校验和）：写入前拒绝并指出表名（P2-2）', async () => {
    const forged = structuredClone(plain);
    expect(forged.platform.systemSettings.length).toBeGreaterThan(0);
    forged.platform.systemSettings[0]!.description = '篡改';
    forged.manifest.checksum = backupChecksum(forged);
    await rejects(forged, 'system_settings');
  });

  it('把整张非空表从数据、行数、表哈希里一起删掉（重算整体校验和）：按同版本应有的表集拒绝并指出表名（P2-2）', async () => {
    const forged = structuredClone(plain);
    expect(forged.tables.audit_events!.length).toBeGreaterThan(0);
    const manifest = forged.manifest as unknown as Record<string, Record<string, unknown>>;
    delete forged.tables.audit_events;
    delete manifest.rowCounts!.audit_events;
    delete manifest.tableHashes!.audit_events;
    forged.manifest.checksum = backupChecksum(forged);
    await rejects(forged, 'audit_events');
  });

  it('数据库导入过程中内容被改写（写入前校验全通过）：写入后读回比对失败并整笔回滚（P2-3）', async () => {
    const isolated = await target();
    // 目标库的重写规则在导入期间改动刚写入的审计行；触发器在导入期间已卸下，规则不受影响
    await isolated.execute(sql`
      CREATE RULE jn_mutate AS ON INSERT TO audit_events
        DO ALSO UPDATE audit_events SET action = 'mutated' WHERE audit_events.id = NEW.id`);
    const failure = await importTenantBackup(isolated, plain, cmd(operator.id)).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BackupIntegrityError);
    expect(failure).toMatchObject({ reason: 'TABLE_HASH_MISMATCH' });
    expect((failure as Error).message).toContain('audit_events');
    expect(await withPlatform(isolated, (tx) => tx.select().from(tenants))).toEqual([]);
  });

  it('数值 9007199254740993 被换成普通对象 {"rawJSON":…}（重算整体校验和）：写入前按表哈希拒绝（第 3 轮 P2-1）', async () => {
    await rejects(withBigAsObject(backup), 'audit_events');
  });

  it('导入过程中目标库把大整数数值改成对象（备份原样）：写入后读回比对失败并整笔回滚（第 3 轮 P2-1）', async () => {
    const isolated = await target();
    await isolated.execute(sql`
      CREATE RULE jn_big AS ON INSERT TO audit_events WHERE NEW.object_id = 'big-1'
        DO ALSO UPDATE audit_events SET "after" = '{"rawJSON":"9007199254740993"}'::jsonb
         WHERE audit_events.id = NEW.id`);
    const failure = await importTenantBackup(isolated, backup, cmd(operator.id)).catch((e: unknown) => e);
    expect(failure).toMatchObject({ reason: 'TABLE_HASH_MISMATCH' });
    expect((failure as Error).message).toContain('audit_events');
    expect(await withPlatform(isolated, (tx) => tx.select().from(tenants))).toEqual([]);
  });

  it('非零极小数 10⁻³³¹ 备份→恢复后保持原值，不下溢成 0（第 3 轮 P2-1）', async () => {
    const original = await tinyValue(testDb().db, a.tenant.id);
    expect(original).toHaveLength(1);
    expect(Number(original[0])).toBe(0); // 夹具自检：Number 下溢，只有按原文处理才不丢
    expect(original[0]).not.toMatch(/^0(\.0+)?$/);
    const key = randomBytes(32);
    const direct = await target();
    await importTenantBackup(direct, backup, cmd(operator.id));
    expect(await tinyValue(direct, a.tenant.id)).toEqual(original);
    const viaFile = await target();
    await importTenantBackup(viaFile, openBackup(sealBackup(backup, key), key), cmd(operator.id));
    expect(await tinyValue(viaFile, a.tenant.id)).toEqual(original);
  });

  it('隔离库已有同 ID 但内容不同的全局账号（ON CONFLICT 跳过）：写后回读发现 users 不一致并整笔回滚（第 3 轮 P2-2）', async () => {
    const [seed] = plain.platform.users;
    const isolated = await target();
    await withPlatform(isolated, (tx) =>
      tx.execute(sql`
        INSERT INTO users (id, display_name, status) VALUES (${String(seed!.id)}::uuid, '目标库原有', 'disabled')`),
    );
    const failure = await importTenantBackup(isolated, plain, cmd(operator.id)).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BackupIntegrityError);
    expect(failure).toMatchObject({ reason: 'TABLE_HASH_MISMATCH' });
    expect((failure as Error).message).toContain('users');
    expect(await withPlatform(isolated, (tx) => tx.select().from(tenants))).toEqual([]);
    const [kept] = await withPlatform(isolated, async (tx) =>
      rowsOf<{ status: string }>(await tx.execute(sql`SELECT status FROM users WHERE id = ${String(seed!.id)}::uuid`)),
    );
    expect(kept).toEqual({ status: 'disabled' });
  });

  it.each([
    ['system_settings', 'description'],
    ['tenants', 'name'],
  ])(
    '导入过程中目标库改写了 %s 的 %s（备份原样）：写后回读发现不一致并整笔回滚（第 3 轮 P2-2）',
    async (table, column) => {
      const isolated = await target();
      await isolated.execute(
        sql.raw(`
      CREATE FUNCTION jn_mutate_${table}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.${column} := 'mutated'; RETURN NEW; END $$`),
      );
      await isolated.execute(
        sql.raw(`
      CREATE TRIGGER jn_mutate BEFORE INSERT OR UPDATE ON ${table}
        FOR EACH ROW EXECUTE FUNCTION jn_mutate_${table}()`),
      );
      const failure = await importTenantBackup(isolated, plain, cmd(operator.id)).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(BackupIntegrityError);
      expect(failure).toMatchObject({ reason: 'TABLE_HASH_MISMATCH' });
      expect((failure as Error).message).toContain(table);
      expect(await withPlatform(isolated, (tx) => tx.select().from(tenants))).toEqual([]);
    },
  );

  it('数组里的 4e-324 备份→恢复后仍是 4e-324，不变成相邻的 5e-324（第 4 轮 P2-1）', async () => {
    const original = await tinyValue(testDb().db, a.tenant.id, 'tiny-2');
    expect(original).toEqual([expect.stringMatching(/^\[0\.0+4\]$/)]);
    const key = randomBytes(32);
    const direct = await target();
    await importTenantBackup(direct, backup, cmd(operator.id));
    expect(await tinyValue(direct, a.tenant.id, 'tiny-2')).toEqual(original);
    const viaFile = await target();
    await importTenantBackup(viaFile, openBackup(sealBackup(backup, key), key), cmd(operator.id));
    expect(await tinyValue(viaFile, a.tenant.id, 'tiny-2')).toEqual(original);
  });

  it('导入过程中目标库把 4e-324 改成 5e-324（备份原样）：写后回读失败、指出 audit_events 并整笔回滚（第 4 轮 P2-1）', async () => {
    const isolated = await target();
    await isolated.execute(sql`
      CREATE RULE jn_tiny AS ON INSERT TO audit_events WHERE NEW.object_id = 'tiny-2'
        DO ALSO UPDATE audit_events SET "after" = '[5e-324]'::jsonb WHERE audit_events.id = NEW.id`);
    const failure = await importTenantBackup(isolated, backup, cmd(operator.id)).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BackupIntegrityError);
    expect(failure).toMatchObject({ reason: 'TABLE_HASH_MISMATCH' });
    expect((failure as Error).message).toContain('audit_events');
    expect(await withPlatform(isolated, (tx) => tx.select().from(tenants))).toEqual([]);
  });

  it('嵌套数值恢复后库内原文逐字相同：1.2300 不变成 1.23，0.1、-0、1e+3、4e-324、大整数一并保真（第 5 轮 P2-1）', async () => {
    const original = await textValue(testDb().db, a.tenant.id);
    expect(original).toEqual([expect.stringContaining('1.2300')]);
    const key = randomBytes(32);
    const direct = await target();
    await importTenantBackup(direct, backup, cmd(operator.id));
    expect(await textValue(direct, a.tenant.id)).toEqual(original);
    const viaFile = await target();
    await importTenantBackup(viaFile, openBackup(sealBackup(backup, key), key), cmd(operator.id));
    expect(await textValue(viaFile, a.tenant.id)).toEqual(original);
  });

  it('导入过程中目标库把 1.2300 改成 1.23（jsonb 下等价、备份原样）：写后回读失败、指出 audit_events 并整笔回滚（第 5 轮 P2-1）', async () => {
    const isolated = await target();
    await isolated.execute(sql`
      CREATE RULE jn_scale AS ON INSERT TO audit_events WHERE NEW.object_id = 'text-1'
        DO ALSO UPDATE audit_events SET "after" = replace("after"::text, '1.2300', '1.23')::jsonb
          WHERE audit_events.id = NEW.id`);
    const failure = await importTenantBackup(isolated, backup, cmd(operator.id)).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(BackupIntegrityError);
    expect(failure).toMatchObject({ reason: 'TABLE_HASH_MISMATCH' });
    expect((failure as Error).message).toContain('audit_events');
    expect(await withPlatform(isolated, (tx) => tx.select().from(tenants))).toEqual([]);
  });
});
