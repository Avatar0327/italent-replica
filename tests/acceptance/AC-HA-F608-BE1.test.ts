import type { Authorizer } from '@italent/api';
import { sql } from '@italent/db';
import { HR_STRUCTURE_OBJECT, MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, expect, it } from 'vitest';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import {
  boardClient,
  STRUCTURE_BASE,
  structureWorld,
  TODAY,
  type Board,
  type DetailPage,
} from './AC-HA-13a-support.js';
import { parseCsv } from './AC-HA-roster-support.js';

const database = useTestDb();
const orgCandidates = '/api/tenant/analytics/organization-candidates?object=HrStructure';
const sequences = '/api/tenant/job/sequences';
const options = '/api/tenant/employment/employment-types/options';
type Person = { id: string };
type Query = Record<string, string>;

async function fixture() {
  const w = await structureWorld(database().db, 'f608-be1');
  const parent = await w.org('合成父机构', undefined, '机构');
  const child = await w.org('合成子机构', parent, '机构');
  const outside = await w.org('合成外机构', undefined, '机构');
  const foreignWorld = await structureWorld(database().db, 'f608-be1-foreign');
  const foreign = await foreignWorld.org('合成父机构', undefined, '机构');
  const p = await w.category('合成类别P');
  const q = await w.category('合成类别Q');
  const sequence = await w.job('sequences', '合成可选序列');
  const hire = (name: string, department: Person, category?: Person, educationLevel = '大专') =>
    w.hire(name, {
      date: '2026-03-12',
      department,
      profile: { educationLevel },
      fields: { ...(category ? { employmentType: category.id } : {}) },
    });
  const parentP = await hire('父机构本科P', parent, p, '本科');
  const parentQ = await hire('父机构专科Q', parent, q);
  const childP = await hire('子机构本科P', child, p, '本科');
  const outsideEmpty = await hire('外机构空类别', outside);
  const childHidden = await hire('子机构范围外员工', child, q);
  return { w, parent, child, outside, foreign, p, q, sequence, parentP, parentQ, childP, outsideEmpty, childHidden };
}

let x: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  x = await fixture();
}, 120_000);

function reader(people: Person[], dictionaries = true, board = true) {
  const rights = { dictionaries, sequenceName: true };
  const authorize: Authorizer = ({ action, resource }) => {
    if (action !== 'object.view') return false;
    if (resource === HR_STRUCTURE_OBJECT) return board;
    return (
      rights.dictionaries &&
      (resource === MODULE_OBJECTS.employmentRecord.code || resource === MODULE_OBJECTS.jobSequence.code)
    );
  };
  registerScopeProvider(authorize, {
    authorize: async (request) => authorize(request),
    scope: async ({ objectCode }) =>
      objectCode === MODULE_OBJECTS.jobSequence.code
        ? { ...EMPTY_SCOPE, all: true, hasDataPermission: true }
        : {
            ...EMPTY_SCOPE,
            hasDataPermission: true,
            orgIds: [x.parent.id, x.child.id],
            terms: [{ dimension: 'management', orgIds: [], personIds: people.map(({ id }) => id) }],
          },
    fields: async (_tenant, _user, objectCode) =>
      new Set(objectCode === MODULE_OBJECTS.jobSequence.code && rights.sequenceName ? ['id', 'name'] : ['id']),
  });
  return { ...boardClient(x.w.db, x.w.who, authorize), rights };
}

const eq = (field: string, values: string[], includeChildren?: boolean) => ({
  field,
  op: 'eq',
  values,
  includeChildren,
});
const conditions = (...pairs: unknown[]): Query => ({ conditions: JSON.stringify(pairs) });
const linkage = (source: string, ...groups: string[]): Query => ({
  linkage: JSON.stringify([{ source, points: groups.map((group) => ({ group })) }]),
});
const suffix = (query: Query) => new URLSearchParams({ asOf: TODAY, ...query }).toString();
const detail = (code: string) => `${STRUCTURE_BASE}/components/${code}`;
const everyOutlet = [STRUCTURE_BASE, detail('6.01'), `${detail('6.01')}/export`] as const;

async function json<T>(response: Response) {
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as T;
}
async function board(get: ReturnType<typeof reader>['get'], query: Query) {
  return json<Board>(await get(`${STRUCTURE_BASE}?${suffix(query)}`));
}
async function componentRows(get: ReturnType<typeof reader>['get'], code: string, query: Query, expected: Person[]) {
  const path = detail(code);
  const d = await json<DetailPage>(await get(`${path}?${suffix({ ...query, pageSize: '200' })}`));
  expect(d.total, `${code} 明细总数`).toBe(expected.length);
  expect(d.items.map(({ id }) => id).sort()).toEqual(expected.map(({ id }) => id).sort());
  const exported = await get(`${path}/export?${suffix(query)}`);
  expect(exported.status).toBe(200);
  expect(exported.headers.get('content-type')).toContain('text/csv');
  expect(parseCsv(await exported.text())).toEqual([
    ['明细行 ID', '员工 ID', '组织 ID'],
    ...d.items.map(({ id, employeeId, organizationId }) => [id, employeeId, organizationId]),
  ]);
}
async function counts(get: ReturnType<typeof reader>['get'], query: Query, expected: Person[]) {
  const result = await board(get, query);
  expect(result.components[0], '6.01 统计须等于授权人员并集').toMatchObject({ code: '6.01', value: expected.length });
  await componentRows(get, '6.01', query, expected);
}

it('AC-HA-F608-01 父子任选含下级不重复，精确模式与人员范围独立', async () => {
  const { parent, child, parentP, childP, outsideEmpty } = x;
  const { get } = reader([parentP, childP, outsideEmpty]);
  for (const include of [true, false]) {
    await counts(get, conditions(eq('departmentId', [parent.id.toUpperCase(), child.id, parent.id], include)), [
      parentP,
      childP,
    ]);
  }
  await counts(get, conditions(eq('departmentId', [parent.id], false)), [parentP]);
  const scoped = reader([childP]);
  await expectCandidateDenied(scoped.get, conditions(eq('departmentId', [child.id, x.outside.id])));
  const ids = [parent.id, child.id];
  expect(await json<{ items: Person[] }>(await scoped.get(`${orgCandidates}&asOf=${TODAY}`))).toMatchObject({
    items: expect.arrayContaining(ids.map((id) => expect.objectContaining({ id }))),
  });
  await counts(scoped.get, conditions(eq('departmentId', ids)), [childP]);
  await counts(
    scoped.get,
    conditions({ field: 'departmentId', op: 'ne', values: [parent.id], includeChildren: false }),
    [childP],
  );
});

it('AC-HA-F608-01 人员类别 P/Q/空按真值表计算', async () => {
  const { parentP, parentQ, outsideEmpty } = x;
  const { get } = reader([parentP, parentQ, outsideEmpty]);
  for (const [op, values, expected] of [
    ['eq', ['合成类别P', '合成类别Q'], [parentP, parentQ]],
    ['ne', ['合成类别P'], [parentQ]],
    ['ne', ['合成类别P', '合成类别Q'], []],
    ['is_empty', undefined, [outsideEmpty]],
    ['not_empty', undefined, [parentP, parentQ]],
    ['all', undefined, [parentP, parentQ, outsideEmpty]],
  ] as const) {
    await counts(get, conditions({ field: 'employmentType', op, values }), [...expected]);
  }
});

it('AC-HA-F608-01 机构联动精确匹配，6.11 选总体但钻取只给分子', async () => {
  const { parent, child, parentP, parentQ, childP, outsideEmpty } = x;
  const { get } = reader([parentP, parentQ, childP, outsideEmpty]);
  const filters = conditions(eq('institutionId', [parent.id]));
  const picked = { ...filters, ...linkage('6.11', parent.id.toUpperCase()) };
  await counts(get, picked, [parentP, parentQ]);
  const source = (await board(get, picked)).components.find(({ code }) => code === '6.11');
  expect(source?.groups).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ key: parent.id, total: 2, count: 1, ratio: 0.5 }),
      expect.objectContaining({ key: child.id, total: 1, count: 1, ratio: 1 }),
    ]),
  );
  await componentRows(get, '6.11', { ...picked, group: parent.id }, [parentP]);
  const twoParents = { ...filters, ...linkage('6.04', parent.id, child.id) };
  const intersection: Query = {
    ...filters,
    linkage: JSON.stringify([
      { source: '6.04', points: [{ group: parent.id }, { group: child.id }] },
      { source: '6.12', points: [{ group: 'bachelor' }] },
    ]),
  };
  await counts(get, twoParents, [parentP, parentQ, childP]);
  // 6.04 拿来筛 6.11 时，分母同样使用已联动的人员集。
  const target = (await board(get, { ...filters, ...linkage('6.04', parent.id) })).components.find(
    ({ code }) => code === '6.11',
  );
  expect(target?.groups).toEqual([expect.objectContaining({ key: parent.id, total: 2, count: 1, ratio: 0.5 })]);
  await counts(get, intersection, [parentP, childP]);
  await counts(
    get,
    {
      ...filters,
      linkage: JSON.stringify([
        { source: '6.04', points: [{ group: child.id }] },
        { source: '6.12', points: [{ group: 'collegeOrBelow' }] },
      ]),
    },
    [],
  );

  await counts(
    get,
    { ...intersection, ...conditions(eq('institutionId', [parent.id], false)), ...linkage('6.12', 'bachelor') },
    [parentP],
  );
});

async function exportsLogged() {
  const [row] = await x.w.sqlRows<{ count: number }>(sql`SELECT count(*)::int AS count
    FROM audit_operation_logs WHERE tenant_id=${x.w.tenantId}
    AND object_type=${HR_STRUCTURE_OBJECT} AND object_id='6.01' AND behavior='export'`);
  return row!.count;
}

async function expectCandidateDenied(get: ReturnType<typeof reader>['get'], query: Query) {
  for (const path of everyOutlet) {
    const response = await get(`${path}?${suffix(query)}`);
    expect(response.status, path).toBe(403);
    expect(response.headers.get('content-disposition')).toBeNull();
    expect(await response.json()).toEqual({ error: { code: 'FORBIDDEN', message: '部分筛选条件不可用' } });
  }
}

it('AC-HA-F608-T / F-610 旧标量与新条件在 A/D/E 同步拒绝无任职查看权和撤权重放', async () => {
  const caller = reader([x.parentP], false);
  const inputs = [{ employmentType: '合成类别P' }, conditions(eq('employmentType', ['合成类别P']))];
  expect((await caller.get(options)).status).toBe(403);
  await counts(caller.get, {}, [x.parentP]);
  const before = await exportsLogged();
  for (const query of inputs) await expectCandidateDenied(caller.get, query);
  await expectCandidateDenied(caller.get, conditions({ field: 'employmentType', op: 'is_empty' }));
  expect(await exportsLogged()).toBe(before);

  caller.rights.dictionaries = true;
  expect((await caller.get(options)).status).toBe(200);
  for (const query of inputs) await counts(caller.get, query, [x.parentP]);
  expect(await exportsLogged()).toBe(before + 2);
  caller.rights.dictionaries = false;
  for (const query of inputs) await expectCandidateDenied(caller.get, query);

  caller.rights.dictionaries = true;
  await x.w.editCategory(x.q, 'disable');
  for (const query of [
    { employmentType: '合成类别Q' },
    conditions(eq('employmentType', ['合成类别P', '合成类别Q'])),
    conditions({ field: 'employmentType', op: 'ne', values: ['合成类别Q'] }),
  ])
    await expectCandidateDenied(caller.get, query);
  expect(await exportsLogged()).toBe(before + 2);
});

it('AC-HA-F608-N 跨租户候选、字段裁剪、联动失效和看板越权不产出', async () => {
  const caller = reader([x.parentP, x.outsideEmpty]);
  const before = await exportsLogged();
  for (const op of ['eq', 'ne']) {
    await expectCandidateDenied(
      caller.get,
      conditions({
        field: 'departmentId',
        op,
        values: [x.parent.id, x.foreign.id],
      }),
    );
  }
  const selected = { sequenceId: x.sequence.id };
  expect((await json<{ items: Person[] }>(await caller.get(`${sequences}?asOf=${TODAY}`))).items).toContainEqual(
    expect.objectContaining({ id: x.sequence.id }),
  );
  await counts(caller.get, selected, []);
  caller.rights.sequenceName = false;
  await expectCandidateDenied(caller.get, selected);
  await expectCandidateDenied(caller.get, conditions({ field: 'sequenceId', op: 'not_empty' }));
  await expectCandidateDenied(caller.get, linkage('6.04', x.child.id));
  await expectCandidateDenied(caller.get, linkage('6.11', x.outside.id));

  for (const path of everyOutlet) {
    const response = await reader([x.parentP], true, false).get(`${path}?${suffix(conditions())}`);
    expect(response.status).toBe(403);
    expect(response.headers.get('content-disposition')).toBeNull();
  }
  expect(await exportsLogged()).toBe(before + 1);
});

it('AC-HA-F608-N 三出口拒绝混用、非法形状、原始数量与字节超限', async () => {
  const { get } = reader([x.parentP]);
  const before = await exportsLogged();
  for (const path of everyOutlet) {
    for (const query of [
      suffix({ departmentId: x.parent.id, ...conditions() }),
      suffix({ employmentType: '合成类别P', linkage: '[]' }),
      suffix({ departmentIncludeChildren: 'true' }),
      suffix({ employmentType: '' }),
      suffix(conditions({ field: 'employmentType', op: 'contains', values: ['合成类别P'] })),
      suffix(conditions({ field: 'unknown', op: 'all' })),
      suffix(conditions({ field: 'employmentType', op: 'all', values: [] })),
      suffix(conditions(eq('employmentType', ['合成类别P'], false))),
      suffix(conditions(eq('departmentId', Array<string>(21).fill(x.parent.id)))),
      suffix(
        conditions(
          eq('departmentId', Array<string>(17).fill(x.parent.id)),
          eq('institutionId', Array<string>(16).fill(x.parent.id)),
        ),
      ),
      suffix(linkage('6.01', 'none')),
      suffix(linkage('6.04', ...Array<string>(9).fill(x.parent.id))),
      suffix({
        linkage: JSON.stringify([
          { source: '6.04', points: Array<{ group: string }>(8).fill({ group: x.parent.id }) },
          { source: '6.11', points: Array<{ group: string }>(8).fill({ group: x.parent.id }) },
          { source: '6.12', points: [{ group: 'bachelor' }] },
        ]),
      }),
      suffix({
        linkage: JSON.stringify([
          { source: '6.04', points: [{ group: x.parent.id }] },
          { source: '6.05', points: [{ group: 'none' }] },
          { source: '6.06', points: [{ group: 'none' }] },
          { source: '6.11', points: [{ group: x.parent.id }] },
          { source: '6.12', points: [{ group: 'bachelor' }] },
        ]),
      }),

      suffix({ linkage: JSON.stringify([{ source: '6.04', points: [{ group: x.parent.id, series: 'foo' }] }]) }),
      `${suffix(conditions())}&%63onditions=%5B%5D`,
      `${suffix({})}&unknown=1`,
    ]) {
      const response = await get(`${path}?${query}`);
      expect(response.status, path).toBe(400);
      expect(response.headers.get('content-disposition')).toBeNull();
      expect(await response.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    }
    const response = await get(`${path}?${suffix({ conditions: '中'.repeat(700) })}`);
    expect(response.status, path).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } });
    expect(response.headers.get('content-disposition')).toBeNull();
  }
  expect(await exportsLogged()).toBe(before);
});
