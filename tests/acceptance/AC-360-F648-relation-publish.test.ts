/** DEC-1219：权威源提交才发布，保存点回滚不泄漏，负责人投影保持时态。 */
import { randomUUID } from 'node:crypto';
import { runPlatformCommand, sql, withPlatform, withTenant, type Db, type Tx } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { employmentSession } from './AC-EMP-support.js';
import { tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const FIRST = '2025-01-01';
const DAY = '2026-10-01';
const FUTURE = '2026-11-01';
const END = '2099-01-01';

type Counts = { organizations: number; reports: number };

function rows<T>(result: unknown): T[] {
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
}

async function asOwner<T>(db: Db, tenant: string, run: (tx: Tx) => Promise<T>) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.tenant_id', ${tenant}, true)`);
    return run(tx);
  });
}

async function counts(db: Db, tenant: string, employee: string, day: string) {
  const result = await withTenant(db, tenant, (tx) =>
    tx.execute(sql`SELECT public.f648_relation_counts(${tenant}, ${employee}, ${day}) AS counts`),
  );
  return rows<{ counts: Counts }>(result)[0]!.counts;
}

async function sourceCounts(db: Db, tenant: string, employee: string, day: string) {
  const result = await asOwner(db, tenant, (tx) =>
    tx.execute(sql`
      SELECT count(DISTINCT org_id)::int AS organizations, count(*) FILTER (WHERE org_id IS NULL)::int AS reports
      FROM f648_relation.source_intervals(${tenant})
      WHERE manager = ${employee} AND start_date <= ${day}::date AND ${day}::date < until_date
    `),
  );
  return rows<Counts>(result)[0]!;
}

async function orgScene(db: Db) {
  const s = await employmentSession(db, 'f648publish');
  s.setNow(`${DAY}T01:00:00Z`);
  const dept = await s.org('入职组织', { establishedOn: FIRST });
  const hire = async (name: string, manager?: string) => {
    const emp = await s.employee(name);
    await s.business(
      emp.id,
      {
        kind: 'hire',
        mode: 'direct',
        effectiveDate: FIRST,
        fields: { departmentId: dept.id, ...(manager ? { directManagerId: manager } : {}) },
      },
      emp.revision,
    );
    return emp.id;
  };
  const first = await hire('第一负责人');
  const second = await hire('第二负责人');
  const tenant = s.tenant.id;
  const api = tenantApi(db, { clock: () => new Date(`${DAY}T01:00:00Z`) });
  const patch = async (org: { id: string; revision: number }, fields: Record<string, unknown>, suffix = '') => {
    const res = await api.request('PATCH', `/api/tenant/org/organizations/${org.id}${suffix}`, {
      tenant,
      user: s.user.id,
      ifMatch: org.revision,
      body: fields,
    });
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as { id: string; revision: number };
  };
  return { tenant, session: s, first, second, hire, org: s.org, patch };
}

it('AC-360-F648-publish：新增、未来改挂和日期更正后，任意业务日点查与源事实一致', async () => {
  const { db } = database();
  const s = await orgScene(db);
  const a = await s.org('初始负责组织', { establishedOn: DAY, personInChargeId: s.first });
  await s.org('未变负责人组织', { establishedOn: FIRST, personInChargeId: s.second });
  const verify = async () => {
    for (const employee of [s.first, s.second]) {
      for (const day of [FIRST, '2026-09-30', DAY, '2026-10-31', FUTURE, END]) {
        expect(await counts(db, s.tenant, employee, day)).toEqual(await sourceCounts(db, s.tenant, employee, day));
      }
    }
  };
  await verify();
  const moved = await s.patch(a, { personInChargeId: s.second, effectiveDate: FUTURE });
  await verify();
  await s.patch(moved, { enabled: false, effectiveDate: '2026-11-02' });
  await verify();
  const rectified = await s.org('日期更正组织', { establishedOn: DAY, personInChargeId: s.first });
  await s.patch(rectified, { establishedOn: '2026-09-30' }, '/correction');
  await verify();
});

it('AC-360-F648-publish：任职区间重排、快照追加和删除级联与源事实一致', async () => {
  const { db } = database();
  const s = await orgScene(db);
  const employee = await s.hire('直属', s.first);
  const dept = await s.org('调入组织', { establishedOn: FIRST });
  const transfer = await s.session.business(
    employee,
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-09-15',
      fields: { departmentId: dept.id, directManagerId: s.second },
    },
    (await s.session.getEmployee(employee)).revision,
  );
  expect(await counts(db, s.tenant, s.first, '2026-09-14')).toEqual({ organizations: 0, reports: 1 });
  expect(await counts(db, s.tenant, s.first, DAY)).toEqual({ organizations: 0, reports: 0 });
  expect(await counts(db, s.tenant, s.second, DAY)).toEqual({ organizations: 0, reports: 1 });
  const edited = await s.session.request('PATCH', `/records/${transfer.id}`, {
    ifMatch: transfer.revision,
    body: { fields: { directManagerId: s.first } },
  });
  expect(edited.status, await edited.clone().text()).toBe(200);
  expect(await counts(db, s.tenant, s.first, DAY)).toEqual({ organizations: 0, reports: 1 });
  expect(await counts(db, s.tenant, s.second, DAY)).toEqual({ organizations: 0, reports: 0 });
  const res = await s.session.request('DELETE', `/records/${transfer.id}`, {
    ifMatch: ((await edited.json()) as { revision: number }).revision,
  });
  expect(res.status, await res.clone().text()).toBe(200);
  for (const employeeId of [s.first, s.second]) {
    expect(await counts(db, s.tenant, employeeId, DAY)).toEqual(await sourceCounts(db, s.tenant, employeeId, DAY));
  }
  const surviving = await withTenant(db, s.tenant, (tx) =>
    tx.execute(sql`
    SELECT record_id FROM employment_manager_spans WHERE tenant_id = ${s.tenant} AND record_id = ${transfer.id}
  `),
  );
  expect(rows(surviving), '删除时间轴级联清除旧区间').toEqual([]);
});

async function slots(db: Db, tenant: string) {
  return rows<{ selected: number; heads: number[]; states: string[] }>(
    await asOwner(db, tenant, (tx) =>
      tx.execute(sql`
      SELECT selected, ARRAY(SELECT x::bigint FROM unnest(ids) x) AS heads, states
      FROM f648_relation.read_slots(${tenant}, false)
    `),
    ),
  )[0]!;
}

it('AC-360-F648-publish：回滚的保存点不排队，源写提交后只发布一次', async () => {
  const { db } = database();
  const s = await orgScene(db);
  const a = await s.org('可更正', { establishedOn: DAY, personInChargeId: s.first });
  const before = await slots(db, s.tenant);
  const rejected = new Error('撤销保存点');
  await asOwner(db, s.tenant, async (tx) => {
    await expect(
      tx.transaction(async (sp) => {
        await correct(sp, s.tenant, a.id, '2026-09-29');
        throw rejected;
      }),
    ).rejects.toBe(rejected);
  });
  expect(await slots(db, s.tenant)).toEqual(before);
  await asOwner(db, s.tenant, (tx) => correct(tx, s.tenant, a.id, '2026-09-30'));
  expect(await counts(db, s.tenant, s.first, '2026-09-30')).toEqual({ organizations: 1, reports: 0 });
  expect((await slots(db, s.tenant)).selected).toBe(3 - before.selected);
});

async function correct(tx: Tx, tenant: string, org: string, day: string) {
  await tx.execute(sql`SELECT set_config('italent.org_correction', 'established_on', true)`);
  await tx.execute(sql`UPDATE org_versions SET start_date = ${day}, established_on = ${day}
    WHERE tenant_id = ${tenant} AND org_id = ${org} AND version_no = 1`);
}

function latch<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.skipIf(testDbMode() !== 'pg')('AC-360-F648-publish：组织等待排序锁时，任职快照仍可先发布', async () => {
  const { db } = database();
  const s = await orgScene(db);
  const org = await s.org('等待排序的组织', { establishedOn: DAY, personInChargeId: s.first });
  const employee = await s.hire('并发改直线经理的员工', s.second);
  const { promise: locked, resolve: lockReady } = latch<void>();
  const { promise: released, resolve: unlock } = latch<void>();
  const held = asOwner(db, s.tenant, async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('personnel_sort_ranks:' || ${s.tenant}, 0))`);
    lockReady();
    await released;
  });
  await Promise.race([
    locked,
    held.then(() => {
      throw new Error('排序锁未就绪');
    }),
  ]);
  const { promise: writerPid, resolve: announce } = latch<number>();
  const writer = asOwner(db, s.tenant, async (tx) => {
    const [row] = rows<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`));
    await correct(tx, s.tenant, org.id, '2026-09-30');
    announce(row!.pid);
  });
  try {
    const pid = await Promise.race([
      writerPid,
      writer.then(() => {
        throw new Error('并发写者未登记');
      }),
    ]);
    await expect
      .poll(async () => {
        const [row] = rows<{ waiting: boolean }>(
          await db.execute(sql`
        SELECT cardinality(pg_blocking_pids(${pid})) > 0 AS waiting
      `),
        );
        return row!.waiting;
      })
      .toBe(true);
    await asOwner(db, s.tenant, async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '3s'`);
      await tx.execute(sql`
        INSERT INTO employment_payload_versions
        SELECT (jsonb_populate_record(NULL::employment_payload_versions, to_jsonb(p) || jsonb_build_object(
          'id', gen_random_uuid(), 'version_no', p.version_no + 1, 'previous_version_id', p.id,
          'is_record_snapshot', true, 'command_id', ${randomUUID()}::text, 'trigger_business_id', p.business_id,
          'direct_manager_id', ${s.first}::uuid
        ))).*
        FROM employment_payload_versions p WHERE p.tenant_id = ${s.tenant} AND p.employee_id = ${employee}
        ORDER BY p.version_no DESC LIMIT 1
      `);
    });
    expect(await counts(db, s.tenant, s.first, '2026-09-30')).toEqual({ organizations: 0, reports: 1 });
  } finally {
    unlock();
    await Promise.all([held, writer]);
  }
  expect(await counts(db, s.tenant, s.first, '2026-09-30')).toEqual({ organizations: 1, reports: 1 });
});

it('AC-360-F648-publish：平台切换租户后仍只在根事务结束时发布', async () => {
  const { db } = database();
  const s = await orgScene(db);
  const o = await s.org('平台事务源对象', { establishedOn: DAY, personInChargeId: s.first });
  const before = await slots(db, s.tenant);
  await runPlatformCommand(db, { actorUserId: null, commandId: randomUUID() }, 'test.f648.publish', {}, async (ctx) => {
    await ctx.inTenant(s.tenant, (tx) => correct(tx, s.tenant, o.id, '2026-09-29'));
    await ctx.inTenant(s.tenant, (tx) => correct(tx, s.tenant, o.id, '2026-09-30'));
    return { ok: true };
  });
  expect((await slots(db, s.tenant)).selected).toBe(3 - before.selected);
  expect(await counts(db, s.tenant, s.first, '2026-09-29')).toEqual({ organizations: 0, reports: 0 });
  expect(await counts(db, s.tenant, s.first, '2026-09-30')).toEqual({ organizations: 1, reports: 0 });
});

async function projectedPages(tx: Tx, tenant: string) {
  const heap = sql.identifier(`p_${tenant.replaceAll('-', '')}`);
  const projected = rows<{ objectId: string; page: number; payload: unknown; valid: boolean }>(
    await tx.execute(sql`
      SELECT p.object_id::text AS "objectId", p.page, p.payload,
        CASE WHEN o.object_id IS NULL THEN false
          ELSE p.payload = f648_relation.get_block(p.object_id, p.page) END AS valid
      FROM f648_relation.${heap} p
      LEFT JOIN f648_relation.objects o ON o.tenant_id = p.tenant_id AND o.object_id = p.object_id
      ORDER BY p.object_id, p.page
    `),
  );
  expect(projected.length, '私有堆应包含实际投影').toBeGreaterThan(0);
  expect(
    projected.filter((p) => !p.valid),
    '投影不能有孤块，内容必须与同地址 LO 一致',
  ).toEqual([]);
  const missing = rows(
    await tx.execute(sql`
      SELECT b.object_id, b.page FROM f648_relation.blocks b
      LEFT JOIN f648_relation.${heap} p
        ON p.tenant_id = b.tenant_id AND p.object_id = b.object_id AND p.page = b.page
      WHERE b.tenant_id = ${tenant} AND p.object_id IS NULL
    `),
  );
  expect(missing, '每个活块都应有私有堆投影').toEqual([]);
  return projected;
}

async function hasLargeObject(db: Db, objectId: string | number) {
  const [row] = rows<{ present: boolean }>(
    await db.execute(sql`
      SELECT EXISTS(SELECT FROM pg_largeobject_metadata WHERE oid = ${objectId}::oid) AS present
    `),
  );
  return row!.present;
}

it('AC-360-F648-publish：已写槽后回滚，密封根、源前镜像与后续提交保持一致', async () => {
  const { db } = database();
  const s = await orgScene(db);
  const org = await s.org('回滚改挂', { establishedOn: DAY, personInChargeId: s.first });
  const before = await slots(db, s.tenant);
  const beforePages = await asOwner(db, s.tenant, (tx) => projectedPages(tx, s.tenant));
  const rollback = new Error('回滚已发布的候选');
  await expect(
    asOwner(db, s.tenant, async (tx) => {
      await correct(tx, s.tenant, org.id, '2026-09-30');
      // 先冲刷原约束，手工进入真实发布原语，在写完选择位后强制回滚。
      await tx.execute(sql`SET CONSTRAINTS public.personnel_org_ranks_flush IMMEDIATE`);
      await tx.execute(sql`SELECT f648_relation.publish_pending(${s.tenant})`);
      const [stage] = rows<{ selected: number; objectId: string }>(
        await tx.execute(sql`
      SELECT selected, ids[selected]::text AS "objectId" FROM f648_relation.read_slots(${s.tenant}, false)
    `),
      );
      expect(stage!.selected).toBe(3 - before.selected);
      expect(beforePages.some((page) => page.objectId === stage!.objectId)).toBe(false);
      expect(await projectedPages(tx, s.tenant)).toContainEqual(
        expect.objectContaining({ objectId: stage!.objectId, page: 0 }),
      );
      throw rollback;
    }),
  ).rejects.toBe(rollback);
  const aborted = await slots(db, s.tenant);
  expect(aborted.states[aborted.selected - 1]).toBe('aborted');
  expect(aborted.heads[before.selected - 1]).toEqual(before.heads[before.selected - 1]);
  expect(await asOwner(db, s.tenant, (tx) => projectedPages(tx, s.tenant))).toEqual(beforePages);
  expect(await hasLargeObject(db, aborted.heads[aborted.selected - 1]!)).toBe(false);
  expect(await counts(db, s.tenant, s.first, '2026-09-30')).toEqual({ organizations: 0, reports: 0 });
  await asOwner(db, s.tenant, (tx) => correct(tx, s.tenant, org.id, '2026-09-30'));
  expect(await counts(db, s.tenant, s.first, '2026-09-30')).toEqual({ organizations: 1, reports: 0 });
  const after = await slots(db, s.tenant);
  expect(after.states).toEqual(['committed', 'committed']);
  expect(await asOwner(db, s.tenant, (tx) => projectedPages(tx, s.tenant))).toContainEqual(
    expect.objectContaining({ objectId: String(after.heads[after.selected - 1]), page: 0 }),
  );
});

it('AC-360-F648-publish：未变分支保留原块，两槽均不可达以后才回收', async () => {
  const { db } = database();
  const s = await orgScene(db);
  await s.org('未变分支', { establishedOn: FIRST, personInChargeId: s.second });
  const a = await s.org('变化分支', { establishedOn: DAY, personInChargeId: s.first });
  const leaf = async () => {
    const [row] = rows<{ trace: { operation: string; key: [number, number] }[] }>(
      await asOwner(db, s.tenant, (tx) =>
        tx.execute(sql`
        SELECT f648_relation.read_counts(${s.tenant}, ${s.second}, ${DAY}, true)->'trace' AS trace
      `),
      ),
    );
    return row!.trace.filter((p) => p.operation === 'directory').at(-1)!.key;
  };
  const original = await leaf();
  await asOwner(db, s.tenant, (tx) => correct(tx, s.tenant, a.id, '2026-09-30'));
  expect(await leaf(), '不复制未变负责人叶块').toEqual(original);
  for (const present of [true, false]) {
    await asOwner(db, s.tenant, (tx) => tx.execute(sql`SELECT f648_relation.rebuild(${s.tenant})`));
    expect(await hasLargeObject(db, original[0])).toBe(present);
    const pages = await asOwner(db, s.tenant, (tx) => projectedPages(tx, s.tenant));
    expect(pages.some((page) => page.objectId === String(original[0]))).toBe(present);
  }
  expect(await counts(db, s.tenant, s.second, DAY)).toEqual({ organizations: 1, reports: 0 });
});

async function bareTenant(db: Db) {
  const tenant = randomUUID();
  await withPlatform(db, (tx) =>
    tx.execute(sql`
    INSERT INTO tenants(id, code, name) VALUES (${tenant}, ${tenant}, '合成租户')
  `),
  );
  return tenant;
}

it('AC-360-F648-publish：内部发布拒绝跨租户', async () => {
  const { db } = database();
  const tenant = await bareTenant(db);
  const other = await bareTenant(db);
  await expect(
    asOwner(db, tenant, (tx) => tx.execute(sql`SELECT f648_relation.publish_pending(${other})`)),
  ).rejects.toMatchObject({ cause: { code: '42501' } });
});

it.each(['读槽', '写槽', '读大对象', '写大对象'] as const)('AC-360-F648-publish：应用禁止直%s', async (op) => {
  const { db } = database();
  const tenant = await bareTenant(db);
  const head = await slots(db, tenant);
  const oid = head.heads[head.selected - 1]!;
  const name = `f648_relation.s_${tenant.replaceAll('-', '')}_selector`;
  const sequence = sql.identifier(`s_${tenant.replaceAll('-', '')}_selector`);
  const queries = {
    读槽: sql`SELECT last_value FROM f648_relation.${sequence}`,
    写槽: sql`SELECT setval(${name}::regclass, 0)`,
    读大对象: sql`SELECT lo_get(${oid}::oid, 0, 2048)`,
    写大对象: sql`SELECT lo_put(${oid}::oid, 0, decode('00', 'hex'))`,
  };
  await expect(withTenant(db, tenant, (tx) => tx.execute(queries[op]))).rejects.toMatchObject({
    cause: { code: '42501' },
  });
});
