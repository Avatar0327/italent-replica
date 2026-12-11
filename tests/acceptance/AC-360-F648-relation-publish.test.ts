/** DEC-1219：权威源提交才发布，保存点回滚不泄漏，负责人投影保持时态。 */
import { randomUUID } from 'node:crypto';
import { sql, withTenant, type Db, type Tx } from '@italent/db';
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
  return { tenant, user: s.user.id, first, second, hire, org: s.org, patch };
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
  await s.patch(a, { personInChargeId: s.second, effectiveDate: FUTURE });
  await verify();
  const rectified = await s.org('日期更正组织', { establishedOn: DAY, personInChargeId: s.first });
  await s.patch(rectified, { establishedOn: '2026-09-30' }, '/correction');
  await verify();
});

it('AC-360-F648-publish：任职新增和删除时间轴覆盖半开区间及级联', async () => {
  const { db } = database();
  const s = await orgScene(db);
  const employee = await s.hire('直属', s.first);
  expect(await counts(db, s.tenant, s.first, DAY)).toEqual({ organizations: 0, reports: 1 });
  const api = tenantApi(db, { clock: () => new Date(`${DAY}T01:00:00Z`) });
  const { record_id: recordId } = rows<{ record_id: string }>(
    await withTenant(db, s.tenant, (tx) =>
      tx.execute(sql`
    SELECT record_id FROM employment_timeline WHERE tenant_id = ${s.tenant} AND employee_id = ${employee}
  `),
    ),
  )[0]!;
  const res = await api.request('DELETE', `/api/tenant/employment/records/${recordId}`, {
    tenant: s.tenant,
    user: s.user,
    ifMatch: 1,
  });
  expect(res.status, await res.clone().text()).toBeLessThan(300);
  expect(await counts(db, s.tenant, s.first, DAY)).toEqual(await sourceCounts(db, s.tenant, s.first, DAY));
  expect(await counts(db, s.tenant, s.first, DAY)).toEqual({ organizations: 0, reports: 0 });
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

it.skipIf(testDbMode() !== 'pg')('AC-360-F648-publish：并发写者共用上一代，等待中的新读看到两笔提交', async () => {
  const { db } = database();
  const s = await orgScene(db);
  const a = await s.org('并发甲', { establishedOn: DAY, personInChargeId: s.first });
  const b = await s.org('并发乙', { establishedOn: DAY, personInChargeId: s.first });
  await Promise.all([a, b].map((o) => asOwner(db, s.tenant, (tx) => correct(tx, s.tenant, o.id, '2026-09-30'))));
  expect(await counts(db, s.tenant, s.first, '2026-09-30')).toEqual({ organizations: 2, reports: 0 });
});

it('AC-360-F648-publish：内部发布拒绝跨租户，应用不能直接写槽或大对象', async () => {
  const { db } = database();
  const s = await orgScene(db);
  const other = await orgScene(db);
  await expect(
    asOwner(db, s.tenant, (tx) => tx.execute(sql`SELECT f648_relation.publish_pending(${other.tenant})`)),
  ).rejects.toMatchObject({ cause: { code: '42501' } });
  const head = await slots(db, s.tenant);
  const oid = head.heads[head.selected - 1]!;
  const name = `f648_relation.s_${s.tenant.replaceAll('-', '')}_selector`;
  for (const query of [sql`SELECT setval(${name}::regclass, 0)`, sql`SELECT lo_put(${oid}::oid, 0, '\\x00'::bytea)`]) {
    await expect(withTenant(db, s.tenant, (tx) => tx.execute(query))).rejects.toMatchObject({
      cause: { code: '42501' },
    });
  }
  expect(await slots(db, s.tenant)).toEqual(head);
});

it('AC-360-F648-publish：不存在的负责人返回空计数', async () => {
  const { db } = database();
  const s = await orgScene(db);
  expect(await counts(db, s.tenant, randomUUID(), DAY)).toEqual({ organizations: 0, reports: 0 });
});
