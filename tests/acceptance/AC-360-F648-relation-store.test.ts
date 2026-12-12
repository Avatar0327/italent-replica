/** F-648 片①（DEC-1219 / DEC-1220）：双槽存储、精确日期点查、租户隔离及恢复发布。 */
import { randomUUID } from 'node:crypto';
import { sql, withPlatform, withTenant, type Db, type Tx } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { world360 } from './AC-360-support.js';
import { hire } from './support/f648-confirmer-scene.js';

const database = useTestDb();
const DAY = '2026-10-01';
const EMPTY = { organizations: 0, reports: 0 };
type Counts = typeof EMPTY;
type Point = { operation: string; key: unknown };

function rows<T>(result: unknown): T[] {
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
}

async function createTenant(db: Db, status = 'active') {
  const tenant = randomUUID();
  await withPlatform(db, (tx) =>
    tx.execute(sql`INSERT INTO tenants(id, code, name, status) VALUES (${tenant}, ${tenant}, '合成租户', ${status})`),
  );
  return tenant;
}

async function owner<T>(db: Db, tenant: string, run: (tx: Tx) => Promise<T>) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.tenant_id', ${tenant}, true)`);
    return run(tx);
  });
}

async function counts(db: Db, tenant: string, employee: string, day = DAY, requestedTenant = tenant) {
  const result = await withTenant(db, tenant, (tx) =>
    tx.execute(sql`SELECT public.f648_relation_counts(${requestedTenant}, ${employee}, ${day}) AS counts`),
  );
  return rows<{ counts: Counts }>(result)[0]!.counts;
}

async function scene(db: Db) {
  const w = await world360(db, 'f648store');
  const home = await w.session.org('任职组织', { establishedOn: '2025-01-01' });
  const manager = await hire(w, '负责人', home.id);
  await hire(w, '直属员工', home.id, manager.id);
  await w.session.org('未来负责组织', { establishedOn: DAY, personInChargeId: manager.id });
  return { tenant: w.tenantId, manager: manager.id, home: home.id, world: w };
}

const rebuild = (tx: Tx, tenant: string) => tx.execute(sql`SELECT f648_relation.rebuild(${tenant})`);

it('AC-360-F648-store：同一根按任意日期定位；真实、缺边逐阶段次数一致', async () => {
  const { db } = database();
  const { tenant, manager } = await scene(db);
  await owner(db, tenant, (tx) => rebuild(tx, tenant));

  expect(await counts(db, tenant, manager, '2024-12-31')).toEqual(EMPTY);
  expect(await counts(db, tenant, manager, '2026-09-30')).toEqual({ organizations: 0, reports: 1 });
  expect(await counts(db, tenant, manager)).toEqual({ organizations: 1, reports: 1 });
  expect(await counts(db, tenant, manager, '2099-01-01')).toEqual({ organizations: 1, reports: 1 });

  const absent = randomUUID();
  const expected = [
    ...Array(5).fill('handle'),
    'selector',
    ...Array(4).fill('slot'),
    ...Array(2).fill('status'),
    ...Array(2).fill('head'),
    ...Array(32).fill('directory'),
    ...Array(32).fill('date'),
  ];
  for (const employee of [manager, absent]) {
    const [row] = rows<{ trace: Point[] }>(
      await owner(db, tenant, (tx) =>
        tx.execute(sql`
        SELECT f648_relation.read_counts(${tenant}, ${employee}, ${DAY}, true)->'trace' AS trace
      `),
      ),
    );
    expect(row!.trace.map((point) => point.operation)).toEqual(expected);
    const pages = row!.trace.slice(-66);
    expect(pages.every(({ key }) => Array.isArray(key) && key.length === 2 && key.every(Number.isInteger))).toBe(true);
  }
  expect(await counts(db, tenant, absent)).toEqual(EMPTY);
});

it('AC-360-F648-store：写后回滚仍读上次提交，后续发布可替换回滚槽', async () => {
  const { db } = database();
  const { tenant, manager, world, home } = await scene(db);
  await owner(db, tenant, (tx) => rebuild(tx, tenant));
  await hire(world, '另一直属员工', home, manager);
  // 片②后任职随源事务自动发布，手工重建回滚仍必须保住已提交的双直属根。
  const rollback = new Error('测试主动回滚');
  await expect(
    owner(db, tenant, async (tx) => {
      await rebuild(tx, tenant);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
  expect(await counts(db, tenant, manager)).toEqual({ organizations: 1, reports: 2 });
  await owner(db, tenant, async (tx) => {
    // 保存点回滚后外层可以提交，发布必须在写任何序列前阻止这一交错。
    await expect(tx.transaction((savepoint) => rebuild(savepoint, tenant))).rejects.toMatchObject({
      cause: { code: '25000' },
    });
  });
  expect(await counts(db, tenant, manager)).toEqual({ organizations: 1, reports: 2 });

  await owner(db, tenant, (tx) => rebuild(tx, tenant));
  expect(await counts(db, tenant, manager)).toEqual({ organizations: 1, reports: 2 });
});

it('AC-360-F648-store：恢复仍隔离时不能读，开放前从源事实重建并验封', async () => {
  const { db } = database();
  const { tenant, manager } = await scene(db);
  await withPlatform(db, (tx) => tx.execute(sql`UPDATE tenants SET status = 'restoring' WHERE id = ${tenant}`));
  expect(await counts(db, tenant, manager)).toBeNull();
  await owner(db, tenant, async (tx) => {
    // 模拟逻辑导入不含物理头、槽状态及大对象。
    await tx.execute(sql`SELECT f648_relation.discard(${tenant})`);
    // 全部新建的槽随保存点回滚；真实恢复可以在保存点内完成开放。
    const rollback = new Error('撤销首次恢复开放');
    const open = (sp: Tx) => sp.execute(sql`UPDATE tenants SET status = 'active' WHERE id = ${tenant}`);
    await expect(
      tx.transaction(async (sp) => {
        await open(sp);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    const result = await tx.execute(sql`SELECT status FROM tenants WHERE id = ${tenant}`);
    expect(rows(result)).toEqual([{ status: 'restoring' }]);
    await tx.transaction(open);
  });
  expect(await counts(db, tenant, manager)).toEqual({ organizations: 1, reports: 1 });
});

it('AC-360-F648-store：应用直读私有槽、原生大对象及内部帮助函数都被拒', async () => {
  const { db } = database();
  const tenant = await createTenant(db);
  const member = randomUUID();
  expect(await counts(db, tenant, member)).toEqual(EMPTY);
  const [object] = rows<{ object_id: number }>(
    await owner(db, tenant, (tx) => tx.execute(sql`SELECT object_id FROM f648_relation.objects`)),
  );
  const sequence = sql.identifier(`s_${tenant.replaceAll('-', '')}_selector`);
  for (const query of [
    sql`SELECT last_value FROM f648_relation.${sequence}`,
    sql`SELECT pg_catalog.lo_get(${object!.object_id}::oid, 0, 2048)`,
    sql`SELECT f648_relation.read_counts(${tenant}, ${member}, ${DAY}, true)`,
  ]) {
    await expect(withTenant(db, tenant, (tx) => tx.execute(query))).rejects.toMatchObject({
      cause: { code: '42501' },
    });
  }
});

it('AC-360-F648-store：收口函数拒绝在当前租户解析另一租户的稳定句柄', async () => {
  const { db } = database();
  const tenant = await createTenant(db);
  const foreign = await createTenant(db);
  const member = randomUUID();
  expect(await counts(db, foreign, member)).toEqual(EMPTY);
  await expect(counts(db, tenant, member, DAY, foreign)).rejects.toMatchObject({ cause: { code: '42501' } });
});

it('AC-360-F648-store：登记表强制 RLS 且槽位只按租户独立分配', async () => {
  const { db } = database();
  const a = await createTenant(db);
  const b = await createTenant(db);
  const [flags] = rows<{ enabled: boolean; forced: boolean; policy: boolean }>(
    await db.execute(sql`
    SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced,
      EXISTS (SELECT FROM pg_policy WHERE polrelid = pg_class.oid) AS policy
    FROM pg_class WHERE oid = 'f648_relation.objects'::regclass
  `),
  );
  expect(flags).toEqual({ enabled: true, forced: true, policy: true });
  const [role] = rows<{ rolsuper: boolean }>(
    await db.execute(sql`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`),
  );
  if (!role!.rolsuper) {
    for (const tenant of [a, b]) {
      const result = await owner(db, tenant, (tx) => tx.execute(sql`SELECT tenant_id FROM f648_relation.objects`));
      expect(rows(result)).toEqual([{ tenant_id: tenant }]);
    }
  }
});

it('AC-360-F648-store：租户私有读页禁止应用直读直写，属主同样受 RLS 限制', async () => {
  const { db } = database();
  const a = await createTenant(db);
  const b = await createTenant(db);
  const name = `p_${a.replaceAll('-', '')}`;
  const projection = sql.identifier(name);
  const query = sql`SELECT page FROM f648_relation.${projection} ORDER BY page`;
  const attempts = {
    直读: query,
    直接插入: sql`INSERT INTO f648_relation.${projection} VALUES (${a}, 0, 2, '{}'::jsonb)`,
    直接更新: sql`UPDATE f648_relation.${projection} SET payload = '{}'::jsonb`,
    直接删除: sql`DELETE FROM f648_relation.${projection}`,
  };
  for (const [operation, statement] of Object.entries(attempts)) {
    await expect(
      withTenant(db, a, (tx) => tx.execute(statement)),
      operation,
    ).rejects.toMatchObject({
      cause: { code: '42501' },
    });
  }
  const [info] = rows<{ enabled: boolean; forced: boolean; app_privilege: boolean; bypass_rls: boolean }>(
    await db.execute(sql`SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced,
      has_table_privilege('app_user', oid, 'SELECT, INSERT, UPDATE, DELETE') AS app_privilege,
      (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass_rls
      FROM pg_class WHERE oid = ${`f648_relation.${name}`}::regclass`),
  );
  expect(info).toMatchObject({ enabled: true, forced: true, app_privilege: false });
  if (!info!.bypass_rls) {
    expect(rows(await owner(db, a, (tx) => tx.execute(query)))).toEqual([{ page: 0 }, { page: 1 }]);
    expect(rows(await owner(db, b, (tx) => tx.execute(query)))).toEqual([]);
  }
});

it.skipIf(testDbMode() !== 'pg')('AC-360-F648-store：真实与空键点查都不访问关系历史和源事实', async () => {
  const { db } = database();
  const { tenant, manager } = await scene(db);
  await owner(db, tenant, (tx) => rebuild(tx, tenant));
  await owner(db, tenant, async (tx) => {
    await tx.execute(sql`
      LOCK TABLE org_versions, employment_records, employment_timeline, employment_payload_versions,
        org_charge_spans, employment_manager_spans IN ACCESS EXCLUSIVE MODE
    `);
    for (const [key, expected] of [
      [manager, { organizations: 1, reports: 1 }],
      [randomUUID(), EMPTY],
    ] as const) {
      const result = await withTenant(db, tenant, async (reader) => {
        await reader.execute(sql`SET LOCAL lock_timeout = '1s'`);
        return reader.execute(sql`SELECT public.f648_relation_counts(${tenant}, ${key}, ${DAY}) AS counts`);
      });
      expect(rows(result)).toEqual([{ counts: expected }]);
    }
  });
});
