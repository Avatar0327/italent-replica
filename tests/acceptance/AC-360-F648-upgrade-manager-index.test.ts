/**
 * F-648 真升级（DEC-913）：0261 新建两张负责关系生效区间派生表（组织负责人、任职直线经理）及其候选索引，并回填存量租户。
 * 库先只迁到 0261 之前，用当前接口造出“负责人 + 有账号 + 有下属”的数据，再跑真实迁移：
 * 派生表与索引已建；升级前绑定的负责人账号直接调真实 managerIdentity 仍判成负责人（第 8 轮 P3-2，靠回填），
 * 非负责人仍不是；升级前造的数据在新查询下仍给出候选。
 */
import { sql, withTenant } from '@italent/db';
import { testDbMode, useTestDb, withCurrentWriteColumns } from '@italent/testkit';
import { expect, it } from 'vitest';
import { managerIdentity } from '../../apps/api/src/modules/permission/manager-identity.js';
import { fullAccess, world360 } from './AC-360-support.js';
import { accountOf } from './support/f648-accounts.js';
import { externalConfirmerScene, hire } from './support/f648-confirmer-scene.js';
import { recordPressure, withOldSnapshot } from './support/f648-pressure.js';
import { assertWarmedBudget, observeWorkload, spanDrift } from './support/f648-workload.js';

const rowsOf = (r: unknown): unknown[] => (Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? []));
const database = useTestDb({ migrateBefore: '_f648_manager_index' });
const TABLES = ['org_charge_spans', 'employment_manager_spans'];
const INDEXES = ['org_charge_spans_person', 'employment_manager_spans_manager'];
const AS_OF = '2026-10-01';

it('AC-360-F648-upgrade：迁移建派生表与索引并回填；升级前绑定的负责人账号升级后仍判成负责人、仍给出候选', async () => {
  const handle = database();
  const w = await world360(handle.db, 'f648m', { access: fullAccess() });
  const s = await withCurrentWriteColumns(handle.db, async () => {
    const scene = await externalConfirmerScene(w);
    await scene.attach();
    return scene;
  });
  // 同部门不带下属、不负责组织的普通员工，作为“非负责人”对照
  const plain = await withCurrentWriteColumns(handle.db, () => hire(w, '普通员工N', s.alpha.id));
  await withCurrentWriteColumns(handle.db, () => w.ok(w.request('POST', '/people/sync', { body: {} })));
  const present = async () => {
    const tables = await handle.db.execute(
      sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN (${sql.join(
        TABLES.map((n) => sql`${n}`),
        sql`, `,
      )})`,
    );
    const indexes = await handle.db.execute(
      sql`SELECT indexname FROM pg_indexes WHERE indexname IN (${sql.join(
        INDEXES.map((n) => sql`${n}`),
        sql`, `,
      )})`,
    );
    return rowsOf(tables).length + rowsOf(indexes).length;
  };
  expect(await present(), '升级前派生表与索引都不存在').toBe(0);

  // 同一租户、同一员工、每次新会话。释放早于迁移的快照，让旧函数目录项在两次冷读间可清理。
  if (testDbMode() === 'pg') {
    const read = () =>
      observeWorkload(handle.db, (origin) =>
        withTenant(origin, w.tenantId, (tx) =>
          tx.execute(sql`SELECT public.f648_relation_counts(${w.tenantId}, ${s.M.id}, ${AS_OF}) AS counts`),
        ),
      );
    const baseline = await withOldSnapshot(handle.db, async () => {
      await handle.migrate();
      return read();
    });
    const first = await read();
    const second = await read();
    const third = await read();
    for (const result of [baseline, first, second, third])
      expect(result.values).toEqual([{ organizations: 0, reports: 2 }]);
    const pair = { enabled: second.modelPages, disabled: third.modelPages };
    recordPressure('迁移前快照释放/同键', {
      baseline: baseline.modelPages,
      first: first.modelPages,
      second: pair.enabled,
      third: pair.disabled,
    });
    // DEC-1339：首读仍取样、仍受 baseline + 256；两路之差只比已预热的第 2、3 次读。
    assertWarmedBudget('释放后同键', [first.modelPages], [pair], baseline.modelPages);
  } else await handle.migrate();

  expect(await present(), '升级后两张派生表与两个索引都已建').toBe(TABLES.length + INDEXES.length);
  expect(await spanDrift(handle.db, w.tenantId), '存量回填与整租户重算逐行一致').toEqual({ extra: [], missing: [] });
  const result = await withTenant(handle.db, w.tenantId, (tx) =>
    tx.execute(sql`SELECT public.f648_relation_counts(${w.tenantId}, ${s.M.id}, ${AS_OF}) AS counts`),
  );
  expect(rowsOf(result), '升级回填后可直接按负责人和业务日点查两名直属').toEqual([
    { counts: { organizations: 0, reports: 2 } },
  ]);
  const identityOf = async (employeeId: string) => {
    const { userId } = await accountOf(w, employeeId);
    return withTenant(handle.db, w.tenantId, (tx) =>
      managerIdentity(tx, { tenantId: w.tenantId, userId, asOf: AS_OF }),
    );
  };
  const manager = await identityOf(s.M.id);
  expect(manager, '升级前绑定的负责人账号：真实 managerIdentity 判成负责人').toMatchObject({
    active: true,
    employeeId: s.M.id,
  });
  expect(await identityOf(plain.id), '非负责人账号升级后仍不是负责人').toMatchObject({
    active: false,
    employeeId: plain.id,
  });

  await s.setSuperior(s.personOf(s.P1.id));
  const fresh = await s.invite(s.P1.id);
  const res = await fresh('GET', '/confirmation/candidates');
  const body = (await res.json()) as { items: { name: string }[] };
  expect(res.status).toBe(200);
  expect(body.items.map((item) => item.name)).toContain('同部门P1');
}, 90_000);
