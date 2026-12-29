/**
 * 甲-3 第 2 轮：DEC-1177 整条首次部署链路要有可执行的通过判定（P2-2），常规迁移拒绝错误角色（P2-3），
 * F-27 继任主体的配置步骤按现有接口的请求体实测（P2-4）。
 * - 链路（空库 → 迁移 → 启动 API → 建首个平台运营 → 一次鉴权调用）只在普通角色（app_owner）分片跑：
 *   迁移脚本拒绝特权角色，连接串经环境变量传给子进程，不进命令行参数；
 * - 迁移角色门禁只在超级用户分片跑（需要一个特权连接）；普通角色分片由链路用例证明常规迁移照常成功。
 */
import { readFileSync } from 'node:fs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createPgDb, sql, withPlatform, withTenant } from '@italent/db';
import { devIdentityHeaders } from '../../apps/api/src/identity.js';
import { useTestDb, withMigrationQuietLock } from '@italent/testkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connectedRoleIsRestricted,
  createEmptyDatabase,
  type EmptyDatabase,
  migrateEmptyDatabaseBefore,
  migrateEmptyDatabaseFully,
  queryWithUrl,
  repoRoot,
  rowsOf,
  runMigrate,
  runNode,
  runNodeAsync,
  runPlatformCli,
  runtimeRoleUrl,
  startApi,
  startFakeApi,
} from './support/jia3-deploy.js';
import { seedTenantWithMember, tenantApi } from './support/tenant-api.js';

const testDb = useTestDb();
const adminUrl = process.env.TEST_DATABASE_URL;
const migrationsDir = `${repoRoot}packages/db/migrations/`;
const journal = JSON.parse(readFileSync(`${migrationsDir}meta/_journal.json`, 'utf8')) as {
  entries: { tag: string; when: number }[];
};
const journalEntries = journal.entries.length;
const quarantineIndex = journal.entries.findIndex((entry) => entry.tag.endsWith('_contract_inflight_quarantine'));
const quarantineAt = journal.entries[quarantineIndex]!.when;
const QUARANTINED = 'CONTRACT_IN_FLIGHT_QUARANTINED';
const CHECK_SCRIPT = 'scripts/check-first-deploy.mjs';

let restricted = false;
beforeAll(async () => {
  if (adminUrl) restricted = await connectedRoleIsRestricted(testDb().db);
});

const objectsIn = (db: EmptyDatabase) =>
  db.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname IN ('public', 'drizzle')`);

/** 台账条数与 0054 建的列是否在：拒绝时两者都不得变化（没有执行任何 DDL，也没有补录台账）。 */
const ledgerAndStructure = (db: EmptyDatabase) =>
  db.query<{ n: number; calibrated: boolean }>(
    `SELECT (SELECT count(*)::int FROM drizzle.__drizzle_migrations) AS n,
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
        AND table_name = 'permission_admins' AND column_name = 'contract_configuration') AS calibrated`,
  );

/** 库结构停在 0054 之前，台账却补录了 0054 及之后的记录（如只从旧备份恢复了业务表、保留了新台账）。 */
async function oldStructureNewLedger(db: EmptyDatabase): Promise<void> {
  await migrateEmptyDatabaseBefore(db, '_contract_calibration');
  const cut = journal.entries.findIndex((entry) => entry.tag.endsWith('_contract_calibration'));
  const rows = journal.entries.slice(cut).map(({ tag, when }) => {
    const hash = createHash('sha256')
      .update(readFileSync(`${migrationsDir}${tag}.sql`, 'utf8'))
      .digest('hex');
    return `('${hash}', ${when})`;
  });
  await db.query(`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ${rows.join(', ')}`);
}

/** 库结构已过 0054，台账却只剩 0054 之前的记录（如从旧备份恢复了台账表）。 */
async function newStructureOldLedger(db: EmptyDatabase): Promise<void> {
  await migrateEmptyDatabaseFully(db);
  const cut = journal.entries.find((entry) => entry.tag.endsWith('_contract_calibration'))!.when;
  await db.query(`DELETE FROM drizzle.__drizzle_migrations WHERE created_at >= ${cut}`);
}

/** 拒绝迁移的统一断言：非零退出、不报成功、台账与结构都不变。返回本次运行结果，供调用方再核对诊断内容。 */
async function expectRefusedUnchanged(db: EmptyDatabase, env: Record<string, string>) {
  const before = await ledgerAndStructure(db);
  const result = runMigrate({ DATABASE_URL: db.url, ...env });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('拒绝迁移');
  expect(result.stdout).not.toContain('迁移完成');
  expect(await ledgerAndStructure(db)).toEqual(before);
  return result;
}

/**
 * 结构与台账都停在 0054（0055 待执行，如从分步升级的快照恢复），库里有同一员工、同一合同类型的两份在途合同
 * （DEC-190 的重复在途组；合成数据）。租户数据经 withTenant 写入：普通角色分片下表属主也受 FORCE RLS 约束。
 */
async function stoppedAt0054WithInflight(db: EmptyDatabase): Promise<{ tenantId: string; ids: string[] }> {
  await migrateEmptyDatabaseBefore(db, '_contract_inflight_quarantine');
  const tenantId = randomUUID();
  const [employeeId, typeId, companyId] = [randomUUID(), randomUUID(), randomUUID()];
  const ids = [randomUUID(), randomUUID()].sort();
  const own = createPgDb(db.url, { max: 1 });
  try {
    await withPlatform(own.db, (tx) =>
      tx.execute(sql`INSERT INTO tenants (id, code, name) VALUES (${tenantId}, 'jia3-upgrade', '合成租户')`),
    );
    await withTenant(own.db, tenantId, async (tx) => {
      await tx.execute(sql`INSERT INTO employment_employees (id, tenant_id, code, name)
        VALUES (${employeeId}, ${tenantId}, 'E-0001', '合成员工')`);
      await tx.execute(sql`INSERT INTO contract_types (id, tenant_id, code, name)
        VALUES (${typeId}, ${tenantId}, 'labor', '劳动合同')`);
      await tx.execute(sql`INSERT INTO contract_companies (id, tenant_id, code, name)
        VALUES (${companyId}, ${tenantId}, 'company', '合成法人公司')`);
      for (const [i, id] of ids.entries()) {
        await tx.execute(sql`INSERT INTO contract_requests
          (id, tenant_id, employee_id, number, type_id, company_id, term_type, effective_date, end_date,
            signing_count, operation, mode, status, created_by)
          VALUES (${id}, ${tenantId}, ${employeeId}, ${`INFLIGHT-${i}`}, ${typeId}, ${companyId}, 'fixed',
            ${i ? '2027-02-01' : '2027-01-01'}::date, '2027-12-31', 1, 'create', 'application',
            ${i ? 'in_review' : 'approved'}, ${randomUUID()})`);
      }
    });
  } finally {
    await own.close();
  }
  return { tenantId, ids };
}

/** 0055 对该租户写下的隔离结果：失败待办（逐条）、隔离审计与 outbox 条数。 */
async function quarantineOf(db: EmptyDatabase, tenantId: string) {
  const own = createPgDb(db.url, { max: 1 });
  try {
    return await withTenant(own.db, tenantId, async (tx) => ({
      attempts: rowsOf<{ id: string; kind: string; state: string; error: string }>(
        await tx.execute(sql`SELECT object_id::text AS id, kind, state, error
          FROM contract_job_attempts ORDER BY object_id`),
      ),
      audits: rowsOf<{ n: number }>(
        await tx.execute(sql`SELECT count(*)::int AS n FROM audit_events
          WHERE action = 'contract.request.quarantine'`),
      )[0]!.n,
      events: rowsOf<{ n: number }>(
        await tx.execute(sql`SELECT count(*)::int AS n FROM contract_outbox
          WHERE event_type = 'contract.request.quarantine'`),
      )[0]!.n,
    }));
  } finally {
    await own.close();
  }
}
const NOTHING_QUARANTINED = { attempts: [], audits: 0, events: 0 };

describe('AC-DEP-jia3 / P2-3：常规迁移拒绝特权角色（超级用户分片）', () => {
  const databases: EmptyDatabase[] = [];
  afterAll(async () => {
    for (const db of databases) await db.drop();
  });

  it.skipIf(!adminUrl)(
    '空库用超级用户 / BYPASSRLS 连接迁移：非零退出，且没有建出任何迁移对象',
    async (ctx) => {
      if (restricted) return ctx.skip();
      const db = await createEmptyDatabase(adminUrl!);
      databases.push(db);
      const result = runMigrate({ DATABASE_URL: db.url });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('app_owner');
      expect(result.stdout).not.toContain('迁移完成');
      expect(await objectsIn(db)).toEqual([{ n: 0 }]);
      // 升级例外只给“已有迁移记录、且 0054 尚未执行”的旧库：开关本身不能让空库放行
      const withSwitch = runMigrate({ DATABASE_URL: db.url, MIGRATE_ALLOW_PRIVILEGED_UPGRADE: '1' });
      expect(withSwitch.status).toBe(1);
      expect(await objectsIn(db)).toEqual([{ n: 0 }]);
    },
    180_000,
  );

  it.skipIf(!adminUrl)(
    'DEC-190 例外：0054 之前的旧库、显式开关、特权连接 → 允许升级；缺开关仍拒绝',
    async (ctx) => {
      if (restricted) return ctx.skip();
      const db = await createEmptyDatabase(adminUrl!);
      databases.push(db);
      await migrateEmptyDatabaseBefore(db, '_contract_calibration');
      const refused = runMigrate({ DATABASE_URL: db.url });
      expect(refused.status).toBe(1);
      const allowed = await withMigrationQuietLock(() =>
        runMigrate({ DATABASE_URL: db.url, MIGRATE_ALLOW_PRIVILEGED_UPGRADE: '1' }),
      );
      expect(allowed.stderr).toContain('警告');
      expect(allowed.status).toBe(0);
      expect(allowed.stdout).toContain('迁移完成');
    },
    240_000,
  );
});

describe('AC-DEP-jia3 / P2：DEC-190 例外按实际迁移版本核对，不只看台账行数（超级用户分片）', () => {
  const databases: EmptyDatabase[] = [];
  afterAll(async () => {
    for (const db of databases) await db.drop();
  });
  const privileged = { MIGRATE_ALLOW_PRIVILEGED_UPGRADE: '1' };

  it.skipIf(!adminUrl)(
    '台账条数少、但已经有 0054 或更新的记录：开关打开也拒绝，不执行任何迁移',
    async (ctx) => {
      if (restricted) return ctx.skip();
      const db = await createEmptyDatabase(adminUrl!);
      databases.push(db);
      await migrateEmptyDatabaseFully(db);
      // 台账被截断（只剩最新的 5 条）：条数 5 远小于 0054 的序号，但这 5 条都在 0054 之后
      await db.query(
        'DELETE FROM drizzle.__drizzle_migrations WHERE id NOT IN ' +
          '(SELECT id FROM drizzle.__drizzle_migrations ORDER BY id DESC LIMIT 5)',
      );
      const result = runMigrate({ DATABASE_URL: db.url, ...privileged });
      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain('迁移完成');
      expect(result.stderr).toContain('app_owner');
    },
    240_000,
  );

  it.skipIf(!adminUrl)(
    '台账只剩 0054 之前的记录、但 0054 建的列已在：按实际对象判定，开关打开也拒绝，台账不变',
    async (ctx) => {
      if (restricted) return ctx.skip();
      const db = await createEmptyDatabase(adminUrl!);
      databases.push(db);
      await migrateEmptyDatabaseFully(db);
      // 台账最新的若干条丢失（如从旧备份恢复了台账表）：max(created_at) 落在 0054 之前，但库结构已是 0054 之后
      await db.query(
        'DELETE FROM drizzle.__drizzle_migrations WHERE id >= ' +
          '(SELECT id FROM drizzle.__drizzle_migrations ORDER BY id LIMIT 1 OFFSET 40)',
      );
      const count = 'SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations';
      const [before] = await db.query<{ n: number }>(count);
      const result = runMigrate({ DATABASE_URL: db.url, ...privileged });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('拒绝迁移');
      expect(result.stdout).not.toContain('迁移完成');
      expect(await db.query<{ n: number }>(count)).toEqual([before]);
    },
    240_000,
  );

  it.skipIf(!adminUrl)(
    '反向：0054 建的列不在、但台账已有 0054 及之后的记录：开关打开也拒绝，台账与结构不变，0055 不会被跳过还报成功',
    async (ctx) => {
      if (restricted) return ctx.skip();
      const db = await createEmptyDatabase(adminUrl!);
      databases.push(db);
      await oldStructureNewLedger(db);
      expect(await ledgerAndStructure(db)).toEqual([{ n: journalEntries, calibrated: false }]);
      await expectRefusedUnchanged(db, privileged);
      await expectRefusedUnchanged(db, {});
    },
    240_000,
  );

  it.skipIf(!adminUrl)(
    '停在 0054（0055 待执行）且有两条重复在途合同：无开关拒绝、零写入；按手册用特权连接 + 开关执行后两条都进入隔离、0055 入账',
    async (ctx) => {
      if (restricted) return ctx.skip();
      const db = await createEmptyDatabase(adminUrl!);
      databases.push(db);
      const { tenantId, ids } = await stoppedAt0054WithInflight(db);
      expect(await ledgerAndStructure(db)).toEqual([{ n: quarantineIndex, calibrated: true }]);
      await expectRefusedUnchanged(db, {});
      expect(await quarantineOf(db, tenantId)).toEqual(NOTHING_QUARANTINED);

      const upgraded = await withMigrationQuietLock(() => runMigrate({ DATABASE_URL: db.url, ...privileged }));
      expect(upgraded.stderr).toContain('警告');
      expect(upgraded.status).toBe(0);
      expect(upgraded.stdout).toContain('迁移完成');
      expect(await ledgerAndStructure(db)).toEqual([{ n: journalEntries, calibrated: true }]);
      const [entered] = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations WHERE created_at = ${quarantineAt}`,
      );
      expect(entered).toEqual({ n: 1 });
      // 整组隔离、不选获胜者：两条都有失败待办，各一条审计与 outbox
      expect(await quarantineOf(db, tenantId)).toEqual({
        attempts: ids.map((id) => ({ id, kind: 'quarantine', state: 'failed', error: QUARANTINED })),
        audits: 2,
        events: 2,
      });
    },
    300_000,
  );

  it.skipIf(!adminUrl)(
    '升级已经完成（台账完整）后再次打开开关：仍然拒绝',
    async (ctx) => {
      if (restricted) return ctx.skip();
      const db = await createEmptyDatabase(adminUrl!);
      databases.push(db);
      await migrateEmptyDatabaseBefore(db, '_contract_calibration');
      const upgraded = await withMigrationQuietLock(() => runMigrate({ DATABASE_URL: db.url, ...privileged }));
      expect(upgraded.status).toBe(0);
      const again = runMigrate({ DATABASE_URL: db.url, ...privileged });
      expect(again.status).toBe(1);
      expect(again.stdout).not.toContain('迁移完成');
    },
    300_000,
  );
});

describe('AC-DEP-jia3 / P2：结构与台账不一致、或停在 0054 之前的库，表属主连接也拒绝（普通角色分片）', () => {
  const databases: EmptyDatabase[] = [];
  afterAll(async () => {
    for (const db of databases) await db.drop();
  });
  const cases: Record<string, (db: EmptyDatabase) => Promise<void>> = {
    '旧结构 + 新台账（迁移器会跳过 0054 / 0055 并报成功）': oldStructureNewLedger,
    '新结构 + 旧台账（迁移器会重放 0054）': newStructureOldLedger,
    // 0055 在 FORCE RLS 下扫不到任何租户的行：表属主跑完也是假成功，这次升级须走 DEC-190 的专用升级角色
    '旧结构 + 旧台账（0054 之前的旧库）': (db) => migrateEmptyDatabaseBefore(db, '_contract_calibration'),
  };

  for (const [name, prepare] of Object.entries(cases)) {
    it.skipIf(!adminUrl)(
      `${name}：app_owner 迁移非零退出、不报成功、台账与结构不变`,
      async (ctx) => {
        if (!restricted) return ctx.skip();
        const db = await createEmptyDatabase(adminUrl!);
        databases.push(db);
        await prepare(db);
        await expectRefusedUnchanged(db, {});
        await expectRefusedUnchanged(db, { MIGRATE_ALLOW_PRIVILEGED_UPGRADE: '1' });
      },
      240_000,
    );
  }
});

describe('AC-DEP-jia3 / P2-1：库停在 0054、0055 待执行时，表属主连接拒绝（普通角色分片）', () => {
  let target: EmptyDatabase | undefined;
  afterAll(async () => {
    await target?.drop();
  });

  it.skipIf(!adminUrl)(
    '两条重复在途合同：app_owner 迁移非零退出、给出 DEC-190 恢复指引，零写入，台账与结构不变（0055 不入账）',
    async (ctx) => {
      if (!restricted) return ctx.skip();
      target = await createEmptyDatabase(adminUrl!);
      const { tenantId } = await stoppedAt0054WithInflight(target);
      expect(await ledgerAndStructure(target)).toEqual([{ n: quarantineIndex, calibrated: true }]);
      expect(await quarantineOf(target, tenantId)).toEqual(NOTHING_QUARANTINED);
      const envs: Record<string, string>[] = [{}, { MIGRATE_ALLOW_PRIVILEGED_UPGRADE: '1' }];
      for (const env of envs) {
        const refused = await expectRefusedUnchanged(target, env);
        // 受控恢复指引：用专用升级角色并显式打开开关，指向手册的迁移角色小节
        expect(refused.stderr).toContain('MIGRATE_ALLOW_PRIVILEGED_UPGRADE=1');
        expect(refused.stderr).toContain('docs/06_部署/01_部署运行手册.md §2.1');
        expect(await quarantineOf(target, tenantId)).toEqual(NOTHING_QUARANTINED);
      }
    },
    240_000,
  );
});

describe('AC-DEP-jia3 / DEC-1177：从空库到第一次带身份调用（普通角色分片）', () => {
  let target: EmptyDatabase | undefined;
  afterAll(async () => {
    await target?.drop();
  });

  it.skipIf(!adminUrl)(
    '空库 → 迁移 → bootstrap → 起 API → 鉴权检查：每一步都有断言',
    async (ctx) => {
      if (!restricted) return ctx.skip();
      target = await createEmptyDatabase(adminUrl!);
      const env = { DATABASE_URL: target.url };

      // 1) 迁移：退出码 0，迁移条数 = journal 条数，所有表都归迁移角色
      const migrated = await withMigrationQuietLock(() => runMigrate(env));
      expect(migrated.stderr).toBe('');
      expect(migrated.status).toBe(0);
      expect(migrated.stdout).toContain('迁移完成');
      const [applied] = await target.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations',
      );
      expect(applied!.n).toBe(journalEntries);
      const owners = await target.query<{ tableowner: string; me: string }>(
        `SELECT DISTINCT tableowner, current_user AS me FROM pg_tables WHERE schemaname = 'public'`,
      );
      expect(owners).toHaveLength(1);
      expect(owners[0]!.tableowner).toBe(owners[0]!.me);

      // 2) 建首个平台运营：输出里的 userId 就是后面鉴权要用的账号
      const email = `first-deploy-${randomBytes(6).toString('hex')}@example.com`;
      const created = runPlatformCli(['bootstrap-operator', '--email', email], env);
      expect(created.status).toBe(0);
      const { status, userId } = JSON.parse(created.stdout) as { status: string; userId: string };
      expect(status).toBe('registered');

      // 3) 起真实 API 进程；4) 对它做鉴权断言：脚本与内联各一次（内联按真实 HTTP 状态码与响应体判定）
      const secret = randomBytes(32).toString('hex');
      // API 用运行时角色 app 的独立连接（与迁移 / bootstrap 的 app_owner 分开），否则测的不是生产形态
      const runtimeUrl = runtimeRoleUrl(target);
      const [who] = await queryWithUrl<{ me: string }>(runtimeUrl, 'SELECT current_user AS me');
      expect(who!.me).toBe('app');
      const api = await startApi({
        DATABASE_URL: runtimeUrl,
        DEV_IDENTITY_SECRET: secret,
        SUCCESSION_SCHEDULER: 'off',
      });
      try {
        const url = `${api.baseUrl}/api/platform/command-failures`;
        expect((await fetch(url)).status).toBe(401);
        const signed = await fetch(url, { headers: devIdentityHeaders(secret, userId) });
        expect(signed.status).toBe(200);
        expect(Array.isArray(((await signed.json()) as { items: unknown[] }).items)).toBe(true);

        const checkEnv = { API_BASE_URL: api.baseUrl, FIRST_OPERATOR_USER_ID: userId, DEV_IDENTITY_SECRET: secret };
        const pass = runNode([CHECK_SCRIPT], checkEnv);
        expect(pass.stdout).toContain('首次部署检查通过');
        expect(pass.status).toBe(0);
        expect(pass.stdout + pass.stderr).not.toContain(secret);

        const wrong = runNode([CHECK_SCRIPT], { ...checkEnv, DEV_IDENTITY_SECRET: randomBytes(32).toString('hex') });
        expect(wrong.status).toBe(1);
        expect(wrong.stdout).toContain('首次部署检查未通过');
      } finally {
        await api.stop();
      }
    },
    300_000,
  );
});

describe('AC-DEP-jia3 / P2-2：检查脚本本身（不需要数据库）', () => {
  it('连不上 API 时退出码非零并说明未通过，不会因为 curl 式的“连上就算成功”而误报通过', () => {
    const result = runNode([CHECK_SCRIPT], {
      API_BASE_URL: 'http://127.0.0.1:9',
      FIRST_OPERATOR_USER_ID: '00000000-0000-4000-8000-000000000000',
      DEV_IDENTITY_SECRET: randomBytes(32).toString('hex'),
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('首次部署检查未通过');
  });

  it('缺少必要环境变量时直接报缺哪一个（机密只从环境变量读，不接受命令行参数）', () => {
    const result = runNode([CHECK_SCRIPT, '--secret=x'], { API_BASE_URL: 'http://127.0.0.1:9' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('DEV_IDENTITY_SECRET');
  });
});

describe('AC-DEP-jia3 / P2：检查脚本断言响应体恰为 { items: [] }（假 API，不需要数据库）', () => {
  const userId = '22222222-2222-4222-8222-222222222222';
  const secret = randomBytes(32).toString('hex');
  /** 无签名 401，带签名按 body 返回 200：模拟一个“鉴权对、但响应体不对”的服务。 */
  const serve = (body: unknown) =>
    startFakeApi((req) =>
      req.headers['x-dev-identity-signature']
        ? { status: 200, body }
        : { status: 401, body: { code: 'UNAUTHENTICATED' } },
    );
  const run = (baseUrl: string) =>
    runNodeAsync([CHECK_SCRIPT], {
      API_BASE_URL: baseUrl,
      FIRST_OPERATOR_USER_ID: userId,
      DEV_IDENTITY_SECRET: secret,
    });

  it('items 为空数组 → 通过', async () => {
    const api = await serve({ items: [] });
    try {
      const result = await run(api.baseUrl);
      expect(result.stdout).toContain('首次部署检查通过');
      expect(result.status).toBe(0);
    } finally {
      await api.close();
    }
  });

  for (const [name, body] of Object.entries({
    非空数组: { items: [{ id: 'x' }] },
    items不是数组: { items: 'x' },
    多出字段: { items: [], extra: 1 },
    缺少items: {},
  })) {
    it(`反例：${name} → 未通过（空库首次部署不应有任何命令失败记录，也不应有别的形状）`, async () => {
      const api = await serve(body);
      try {
        const result = await run(api.baseUrl);
        expect(result.status).toBe(1);
        expect(result.stdout).toContain('首次部署检查未通过');
      } finally {
        await api.close();
      }
    });
  }
});

describe('AC-DEP-jia3 / P2-4：F-27 继任系统主体的配置请求（按手册 §3.1 的步骤）', () => {
  const KEY = 'succession.system_principal_user_id';
  const PATH = `/api/tenant/settings/${KEY}`;

  it('裸 UUID 请求体被拒 400；先读 ETag，再以 { value } 与 If-Match 写入得 200 并读回', async () => {
    const { db } = testDb();
    const api = tenantApi(db);
    const { tenant, user } = await seedTenantWithMember(db, 'f27');
    const as = { user: user.id, tenant: tenant.id };

    const bare = await api.request('PUT', PATH, { ...as, ifMatch: 0, body: user.id });
    expect(bare.status).toBe(400);

    const current = await api.request('GET', PATH, as);
    expect(current.status).toBe(200);
    const etag = current.headers.get('etag')!;
    expect(etag).toMatch(/^"\d+"$/);

    const put = await api.request('PUT', PATH, { ...as, ifMatch: etag.replaceAll('"', ''), body: { value: user.id } });
    expect(put.status, await put.clone().text()).toBe(200);
    const after = await api.request('GET', PATH, as);
    expect(((await after.json()) as { value: unknown }).value).toBe(user.id);
  });
});
