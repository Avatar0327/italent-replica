/**
 * BE-11e 第 2 轮（DEC-1142）：增量只落本级、新建取 DEFAULT 方案与 E 年 1 月 1 日、同组织一行（路由 25 / 26 与审批编辑共用一个判断）。
 * 每条都是业务断言红：旧实现把增量加到派生的含下级上、编制明细没有“同组织一行”的审批编辑入口判断。
 * 例外：4 条特征用例（`both` 同加两级、含职位细分保存时 400、DEFAULT 方案新建取 1 月 1 日、同组织第二行路由 409）在旧实现上
 * 已绿，只固定行为不证明修复。第 3 轮（DEC-1144 ⑤）：DEFAULT 判定按“每个方案在生效日的现行版本”，停用与改码都记
 * ESTABLISHMENT_SCHEME_UNAVAILABLE 且直接断言失败组没有写入编制对象与版本。
 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { oaNodes } from './AC-OA-approval-support.js';
import { estWorld, EST, type EstWorld } from './AC-OA-11e-support.js';
import { expectError } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const DUPLICATE = 'ORG_ADJUSTMENT_ITEM_DUPLICATE';

/** 编制模块首次写入时预置的 DEFAULT 方案（仅本级维护）。 */
async function defaultScheme(w: EstWorld) {
  const res = await w.call('GET', `${EST}/schemes`);
  expect(res.status, await res.clone().text()).toBe(200);
  const items = ((await res.json()) as { items: { id: string; code: string; revision: number }[] }).items;
  return items.find((item) => item.code === 'DEFAULT')!;
}

const levels = (rows: { version_no: number; local_capacity: number | null; inclusive_capacity: number | null }[]) =>
  rows.map((v) => [v.version_no, v.local_capacity, v.inclusive_capacity]);

it('DEC-1142① DEFAULT（仅本级）方案的编制减 2：只写本级，含下级是派生值不落库', async () => {
  const w = await estWorld(testDb().db, 'r2-local-delta');
  const def = await defaultScheme(w);
  await w.capacity(w.a, 5, { schemeId: def.id, inclusiveCapacity: undefined });
  await w.estAdd({ operation: 2, orgId: w.a, delta: -2 });
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  expect(levels(await w.versions([w.a]))).toEqual([
    [1, 5, null],
    [2, 3, null],
  ]);
  expect((await w.listed(w.a))[0]).toMatchObject({ localCapacity: 3 });
  expect(await w.estRows()).toMatchObject([{ execution_result: 1 }]);
});

it('DEC-1142① 本级 + 含下级都维护的方案：同一个增量同时加到两个层级', async () => {
  const w = await estWorld(testDb().db, 'r2-both-delta');
  await w.capacity(w.a, 5, { inclusiveCapacity: 8 });
  await w.estAdd({ operation: 2, orgId: w.a, delta: 2 });
  await w.approve();
  expect((await w.run()).completed).toEqual([w.view.id]);
  expect(levels(await w.versions([w.a]))).toEqual([
    [1, 5, 8],
    [2, 7, 10],
  ]);
});

it('DEC-1142① 含职位细分的方案：保存时 400 且不留明细行（后续 F-642）', async () => {
  const w = await estWorld(testDb().db, 'r2-subdivision', { subdivision: 'position' });
  await w.capacity(w.a, 5, { reservedLocal: 5, reservedInclusive: 5 });
  await expectError(
    await w.estSend('POST', '', { operation: 2, orgId: w.a, delta: 1 }),
    400,
    'VALIDATION_FAILED',
    'ORG_ADJUSTMENT_ESTABLISHMENT_SUBDIVISION_UNSUPPORTED',
  );
  expect(await w.estRows()).toEqual([]);
});

/** 新建编制的对象：方案编码与期间起点（行本身不带方案与期间）。 */
const created = (w: EstWorld, orgId: string) =>
  w.inTenant(async (tx) =>
    resultRows<{ code: string; period_start: string }>(
      await tx.execute(sql`SELECT s.code, o.period_start::text AS period_start FROM establishment_objects o
        JOIN establishment_scheme_versions s ON s.tenant_id = o.tenant_id AND s.scheme_id = o.scheme_id
        WHERE o.org_id = ${orgId}::uuid`),
    ),
  );

async function newOrgRow(w: EstWorld) {
  const org = (await w.item(w.view.id, newOrg(w.a, { code: `EST-${randomUUID()}` }))).items[0]!;
  await w.estAdd({ operation: 1, orgItemId: org.id, delta: 3 });
  await w.approve();
  return org.id;
}

it('DEC-1142② 新建编制：方案取 DEFAULT，期间起点是生效日所在年的 1 月 1 日', async () => {
  const w = await estWorld(testDb().db, 'r2-new-default');
  const itemId = await newOrgRow(w);
  expect((await w.run()).completed).toEqual([w.view.id]);
  const orgId = (await w.outcomes(w.view.id)).get(itemId)!.created_org_id!;
  expect(await created(w, orgId)).toEqual([{ code: 'DEFAULT', period_start: '2026-01-01' }]);
});

it('DEC-1142② DEFAULT 方案在生效日不可用：执行记 ESTABLISHMENT_SCHEME_UNAVAILABLE，不新建编制', async () => {
  const w = await estWorld(testDb().db, 'r2-new-unavailable');
  const def = await defaultScheme(w);
  const stopped = await w.call('PATCH', `${EST}/schemes/${def.id}`, {
    ifMatch: def.revision,
    body: { effectiveDate: '2026-01-01', stopDate: '2026-06-30' },
  });
  expect(stopped.status, await stopped.clone().text()).toBe(200);
  const itemId = await newOrgRow(w);
  await w.run();
  expect(await w.estRows()).toMatchObject([
    { execution_result: 2, execution_reason: 'ESTABLISHMENT_SCHEME_UNAVAILABLE' },
  ]);
  const orgId = (await w.outcomes(w.view.id)).get(itemId)?.created_org_id;
  expect(orgId ? await created(w, orgId) : []).toEqual([]);
});

it('DEC-1142③ 路由 25 / 26：同组织第二行 409 ITEM_DUPLICATE；改绑到已有行的组织同样 409，行不变', async () => {
  const w = await estWorld(testDb().db, 'r2-dup-routes');
  await w.capacity(w.a, 5);
  await w.capacity(w.b, 5);
  await w.estAdd({ operation: 2, orgId: w.a, delta: 1 });
  const second = await w.estAdd({ operation: 2, orgId: w.b, delta: 1 });
  await expectError(await w.estSend('POST', '', { operation: 2, orgId: w.a, delta: 2 }), 409, 'CONFLICT', DUPLICATE);
  await expectError(await w.estSend('PATCH', `/${second}`, { orgId: w.a }), 409, 'CONFLICT', DUPLICATE);
  expect((await w.estRows()).map((row) => row.org_id)).toEqual([w.a, w.b]);
});

it('DEC-1142③ 审批中编辑：把一行改到本单已有编制行的组织 → 409 ITEM_DUPLICATE（与路由 26 同一判断），行不变', async () => {
  const w = await estWorld(
    testDb().db,
    'r2-dup-edit',
    {},
    { nodes: oaNodes([{ editableFields: ['establishmentItems.orgId'] }]) },
  );
  await w.capacity(w.a, 5);
  await w.capacity(w.b, 5);
  await w.estAdd({ operation: 2, orgId: w.a, delta: 1 });
  const second = await w.estAdd({ operation: 2, orgId: w.b, delta: 1 });
  await w.submitted(w.view.id);
  const before = await w.estRows();
  const res = await w.act(w.view.id, w.hrbp, 'edit', {
    fields: { 'establishmentItems.orgId': [{ itemId: second, value: w.a }] },
  });
  await expectError(res, 409, 'CONFLICT', DUPLICATE);
  expect(await w.estRows()).toEqual(before);
});

const totals = (w: EstWorld) =>
  w.inTenant(async (tx) =>
    resultRows<{ objects: number; versions: number }>(
      await tx.execute(sql`SELECT (SELECT count(*)::int FROM establishment_objects) AS objects,
        (SELECT count(*)::int FROM establishment_versions) AS versions`),
    ),
  );

async function unavailable(
  label: string,
  ruin: (w: EstWorld, scheme: { id: string; revision: number }) => Promise<void>,
) {
  const w = await estWorld(testDb().db, label);
  await ruin(w, await defaultScheme(w));
  await newOrgRow(w);
  await w.run();
  expect(await w.estRows()).toMatchObject([
    { execution_result: 2, execution_reason: 'ESTABLISHMENT_SCHEME_UNAVAILABLE' },
  ]);
  expect(await totals(w)).toEqual([{ objects: 0, versions: 0 }]);
}

const patchScheme = async (w: EstWorld, scheme: { id: string; revision: number }, body: object) => {
  const res = await w.call('PATCH', `${EST}/schemes/${scheme.id}`, { ifMatch: scheme.revision, body });
  expect(res.status, await res.clone().text()).toBe(200);
};

it('第 3 轮⑤ DEFAULT 被显式停用（enabled=false，失效日未到）：ESTABLISHMENT_SCHEME_UNAVAILABLE，不写对象与版本', () =>
  unavailable('r3-default-disabled', (w, s) => patchScheme(w, s, { effectiveDate: '2026-01-01', enabled: false })));

it('第 3 轮⑤ DEFAULT 在生效日前被改码：不再有 DEFAULT，ESTABLISHMENT_SCHEME_UNAVAILABLE，不写对象与版本', () =>
  unavailable('r3-default-renamed', (w, s) => patchScheme(w, s, { effectiveDate: '2026-01-01', code: 'RENAMED' })));
