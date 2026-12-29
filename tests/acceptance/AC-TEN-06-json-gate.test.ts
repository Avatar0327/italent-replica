/**
 * AC-TEN-06 原生 json 门禁只有一个卡点（甲-4a 第 7 轮，DEC-1174②；审查第 6 轮 P2-1～P2-4）：
 * - P2-1 导出先过门禁再读任何行：tenants 上 jsonb 装不下的原生 json 值（1e+200000）也报 NATIVE_JSON_UNSUPPORTED；
 * - P2-2 备份与恢复只命中目录枚举出的 public 关系：search_path 里排在前面的同名视图不被读、不被写；
 * - P2-3 同一命令 ID 重试（导入已提交、校验未完成，或校验已完成）与开放都先过门禁，拒绝时零写入；
 * - P2-4 按 pg_catalog.json / jsonb 的类型 OID 认列：同名域 extra.json（text）放行，
 *   json 的数组 / 域 / 复合类型，以及 jsonb 的数组 / 域一律失败关闭；
 * - 并发 DDL（仅真 PG）：导出期间别的会话给租户表加带默认值的原生 json 列，提交后导出同样拒绝。
 */
import {
  BackupIntegrityError,
  createPgDb,
  type Db,
  exportTenantBackup,
  sql,
  type TenantBackup,
  withPlatform,
  withTenant,
} from '@italent/db';
import { createTestDb, testDbMode, useTestDb } from '@italent/testkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newUser, provisioned, type ProvisionResult, seedOperator } from './support/platform-api.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { openRestoredTenant, restoreTenant, importTenantBackup } from './support/tenant-restore.js';

const testDb = useTestDb();

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

const SHADOW_VIEW = [
  'CREATE SCHEMA IF NOT EXISTS extra',
  `CREATE OR REPLACE VIEW extra.tenants AS SELECT t.*, '7.1200e+003'::json AS raw_json FROM public.tenants t`,
];

async function run(db: Db, statements: readonly string[]) {
  for (const statement of statements) await db.execute(sql.raw(statement));
}

/** 让 fn 拿到的连接 search_path = extra, public（PGlite 单连接改会话；真 PG 改库默认值后另开一个连接）。 */
async function shadowed<T>(db: Db, fn: (db: Db) => Promise<T>): Promise<T> {
  if (testDbMode() === 'pglite') {
    await db.execute(sql`SET search_path = extra, public`);
    try {
      return await fn(db);
    } finally {
      await db.execute(sql`RESET search_path`);
    }
  }
  const [{ name }] = rowsOf<{ name: string }>(await db.execute(sql`SELECT current_database() AS name`)) as [
    { name: string },
  ];
  await db.execute(sql.raw(`ALTER DATABASE "${name}" SET search_path = extra, public`));
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `/${name}`;
  const handle = createPgDb(url.toString(), { max: 1 });
  try {
    return await fn(handle.db);
  } finally {
    await handle.close();
    await db.execute(sql.raw(`ALTER DATABASE "${name}" RESET search_path`));
  }
}

async function resolvesTo(db: Db, name: string) {
  const [row] = rowsOf<{ rel: string }>(
    await db.execute(sql`SELECT n.nspname || '.' || c.relname AS rel FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass(${name})`),
  );
  return row?.rel;
}

async function rejected(promise: Promise<unknown>, where: string) {
  const failure = await promise.catch((e: unknown) => e);
  expect(failure).toBeInstanceOf(BackupIntegrityError);
  expect(failure).toMatchObject({ reason: 'NATIVE_JSON_UNSUPPORTED' });
  expect((failure as Error).message).toContain(where);
}

describe('AC-TEN-06 原生 json 门禁：一个入口、先于一切读写、绑定同一批关系', { timeout: 180_000 }, () => {
  let operator: Awaited<ReturnType<typeof seedOperator>>;
  let a: ProvisionResult;
  let backup: TenantBackup;
  const handles: { close(): Promise<void> }[] = [];
  const noAttachments = { sha256: async () => null };

  async function target(): Promise<Db> {
    const handle = await createTestDb();
    handles.push(handle);
    return handle.db;
  }

  const source = () => testDb().db;
  const exportA = (db: Db = source()) =>
    exportTenantBackup(db, { tenantId: a.tenant.id, codeVersion: 'json-gate' }, cmd(operator.id));

  async function withColumn<T>(db: Db, table: string, ddl: string, fn: () => Promise<T>): Promise<T> {
    await db.execute(sql.raw(`ALTER TABLE ${table} ADD COLUMN ${ddl}`));
    try {
      return await fn();
    } finally {
      await db.execute(sql.raw(`ALTER TABLE ${table} DROP COLUMN ${ddl.split(' ')[0]}`));
    }
  }

  /** 隔离库上会被恢复写入的三处（平台审计、命令台账、租户审计）与租户状态。 */
  async function footprint(db: Db) {
    const [platform] = rowsOf<{ audits: number; ledger: number; status: string }>(
      await db.execute(sql`SELECT (SELECT count(*)::int FROM public.platform_audit_events) AS audits,
        (SELECT count(*)::int FROM public.platform_command_ledger) AS ledger,
        (SELECT status FROM public.tenants WHERE id = ${a.tenant.id}::uuid) AS status`),
    );
    const [tenant] = await withTenant(db, a.tenant.id, async (tx) =>
      rowsOf<{ n: number }>(await tx.execute(sql`SELECT count(*)::int AS n FROM public.audit_events`)),
    );
    return { ...platform, tenantAudits: tenant?.n };
  }

  afterAll(async () => {
    for (const handle of handles) await handle.close();
  });

  beforeAll(async () => {
    const { db } = testDb();
    operator = await seedOperator(db);
    const admin = await newUser(db, 'gate-admin');
    const api = tenantApi(db, { authorize: undefined });
    a = await provisioned(api, operator, { firstAdminUserId: admin.id, exceptionAdminUserId: admin.id });
    await run(db, [
      'CREATE SCHEMA extra',
      'CREATE DOMAIN extra.json AS text',
      'CREATE DOMAIN json_doc AS json',
      'CREATE DOMAIN jsonb_doc AS jsonb',
      'CREATE TYPE json_pair AS (v json)',
    ]);
    backup = await exportA();
  });

  it('P2-1：tenants 的原生 json 值 jsonb 装不下（1e+200000），导出仍先报 NATIVE_JSON_UNSUPPORTED', async () => {
    await withColumn(source(), 'tenants', `raw_json json DEFAULT '1e+200000'`, () =>
      rejected(exportA(), 'tenants.raw_json'),
    );
  });

  it('P2-2：search_path 里同名视图排在 public 前，导出读的仍是 public.tenants（不带视图列）', async () => {
    await run(source(), SHADOW_VIEW);
    try {
      const exported = await shadowed(source(), async (db) => {
        expect(await resolvesTo(db, 'tenants')).toBe('extra.tenants');
        return exportA(db);
      });
      expect(exported.platform.tenants).toHaveLength(1);
      expect(exported.platform.tenants[0]).not.toHaveProperty('raw_json');
      expect(exported.manifest.tableHashes).toEqual(backup.manifest.tableHashes);
    } finally {
      await source().execute(sql`DROP VIEW extra.tenants`);
    }
  });

  it('P2-2：目标库 search_path 里有同名视图，导入写进 public.tenants', async () => {
    const isolated = await target();
    await run(isolated, SHADOW_VIEW);
    const report = await shadowed(isolated, (db) =>
      importTenantBackup(db, backup, cmd(operator.id)).catch((e: unknown) => e),
    );
    expect(report).toMatchObject({ tenantId: a.tenant.id });
    const [row] = await withPlatform(isolated, async (tx) =>
      rowsOf<{ n: number }>(await tx.execute(sql`SELECT count(*)::int AS n FROM public.tenants`)),
    );
    expect(row?.n).toBe(1);
  });

  it('P2-4：同名域 extra.json（基于 text）不是原生 json，导出放行', async () => {
    const exported = await withColumn(source(), 'audit_events', 'raw_note extra.json', () =>
      exportA().catch((e: unknown) => e),
    );
    expect(exported).not.toBeInstanceOf(Error);
    expect(exported).toHaveProperty('manifest.tenantId', a.tenant.id);
  });

  it.each(['json[]', 'json_doc', 'json_pair', 'jsonb[]', 'jsonb_doc'])(
    'JSON 派生类型 %s 的列：导出失败关闭并指出 audit_events.raw_x',
    async (type) => {
      await withColumn(source(), 'audit_events', `raw_x ${type}`, () => rejected(exportA(), 'audit_events.raw_x'));
    },
  );

  it('P2-3：导入已提交、校验未完成时目标加了原生 json 列，同一命令 ID 重试拒绝且零写入', async () => {
    const isolated = await target();
    const meta = cmd(operator.id);
    await importTenantBackup(isolated, backup, meta);
    await isolated.execute(sql`ALTER TABLE audit_events ADD COLUMN raw_json json`);
    const before = await footprint(isolated);
    expect(before.status).toBe('restoring');
    await rejected(
      restoreTenant(isolated, { backup, live: source(), attachments: noAttachments }, meta),
      'audit_events.raw_json',
    );
    expect(await footprint(isolated)).toEqual(before);
  });

  it('P2-3：校验已完成后目标加了原生 json 列，同一命令 ID 重试与开放都拒绝，零写入且租户保持隔离', async () => {
    const isolated = await target();
    const meta = cmd(operator.id);
    const input = { backup, live: source(), attachments: noAttachments };
    expect((await restoreTenant(isolated, input, meta)).ok).toBe(true);
    await isolated.execute(sql`ALTER TABLE audit_events ADD COLUMN raw_json json`);
    const before = await footprint(isolated);
    await rejected(restoreTenant(isolated, input, meta), 'audit_events.raw_json');
    await rejected(
      openRestoredTenant(isolated, { tenantId: a.tenant.id, live: source(), backup }, cmd(operator.id)),
      'audit_events.raw_json',
    );
    expect(await footprint(isolated)).toEqual({ ...before, status: 'restoring' });
  });

  it.skipIf(testDbMode() === 'pglite')(
    '并发 DDL：导出期间别的会话加带默认值的原生 json 列并提交，导出等锁后拒绝',
    async () => {
      const [{ name }] = rowsOf<{ name: string }>(await source().execute(sql`SELECT current_database() AS name`)) as [
        { name: string },
      ];
      const url = new URL(process.env.TEST_DATABASE_URL!);
      url.pathname = `/${name}`;
      const other = createPgDb(url.toString(), { max: 1 });
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let altered!: () => void;
      const ready = new Promise<void>((resolve) => (altered = resolve));
      const ddl = other.db.transaction(async (tx) => {
        await tx.execute(sql`ALTER TABLE audit_events ADD COLUMN raw_late json DEFAULT '7.1200e+003'`);
        altered();
        await held;
      });
      try {
        await ready;
        const exporting = exportA().catch((e: unknown) => e);
        for (let i = 0; i < 400; i++) {
          const [w] = rowsOf<{ n: number }>(
            await source().execute(sql`SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`),
          );
          if (w && w.n > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        release();
        await ddl;
        await rejected(exporting, 'audit_events.raw_late');
      } finally {
        release();
        await ddl.catch(() => undefined);
        await other.close();
        await source().execute(sql`ALTER TABLE audit_events DROP COLUMN IF EXISTS raw_late`);
      }
    },
  );
});
