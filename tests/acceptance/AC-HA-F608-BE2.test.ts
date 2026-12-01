/** B50 计算与请求契约测试，使用注入的权限夹具。生产授权验收见 AC-HA-F608-BE2-permission.test.ts。 */
import type { Authorizer } from '@italent/api';
import { sql } from '@italent/db';
import { HR_MOVEMENT_OBJECT } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, expect, it } from 'vitest';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { structureWorld, type Board, type DetailPage } from './AC-HA-13a-support.js';
import {
  groupKey as key,
  MOVEMENT_BASE as BASE,
  MOVEMENT_TODAY as TODAY,
  movementClient,
  movementWorld,
  type MovementWorld,
} from './AC-HA-13b-support.js';
import { parseCsv } from './AC-HA-roster-support.js';

const database = useTestDb();
const detail = (code: string) => `${BASE}/components/${code}`;
const outlets = [BASE, detail('6.30'), `${detail('6.30')}/export`];
type Query = Record<string, string>;
type Person = { id: string };
type Get = ReturnType<typeof movementClient>['get'];

let w: MovementWorld;
let foreign: Person;
let capA: string;
let capB: string;
let outsideCap: string;
let unassigned: Person;

beforeAll(async () => {
  w = await movementWorld(database().db);
  const other = await structureWorld(w.db, 'f608-be2-foreign');
  foreign = await other.org('甲部');
  unassigned = await w.hire('无部门员工', '2026-01-01', w.A, { departmentId: null });
  async function create(path: string, body: Record<string, unknown>) {
    const response = await w.call('POST', `/api/tenant/establishment/${path}`, { ifMatch: 0, body });
    expect(response.status, await response.clone().text()).toBe(201);
    return ((await response.json()) as Person).id;
  }
  const schemeId = await create('schemes', {
    name: '合成编制方案',
    periodType: 'annual',
    startMonth: 1,
    maintenanceMode: 'local',
    subdivision: 'none',
    startDate: '2026-01-01',
  });
  const cap = (org: Person, localCapacity: number) =>
    create('capacities', {
      orgId: org.id,
      schemeId,
      periodStart: '2026-01-01',
      localCapacity,
      strictControl: false,
    });
  capA = await cap(w.A, 10);
  capB = await cap(w.B, 5);
  outsideCap = await cap(w.H, 2);
}, 600_000);

const condition = (op: string, values?: string[]): Query => ({
  conditions: JSON.stringify([{ field: 'departmentId', op, values }]),
});
const source = (code: string, ...groups: string[]) => ({ source: code, points: groups.map((group) => ({ group })) });
const link = (...sources: ReturnType<typeof source>[]): Query => ({ linkage: JSON.stringify(sources) });
const suffix = (query: Query) => new URLSearchParams({ asOf: TODAY, ...query }).toString();

function reader(people: Person[] | null = null) {
  const rights = { view: true, people };
  const authorize: Authorizer = ({ action, resource }) =>
    rights.view && action === 'object.view' && resource === HR_MOVEMENT_OBJECT;
  registerScopeProvider(authorize, {
    authorize: async (request) => authorize(request),
    scope: async () => ({
      ...EMPTY_SCOPE,
      all: rights.people === null,
      hasDataPermission: true,
      terms: rights.people
        ? [{ dimension: 'management', orgIds: [], personIds: rights.people.map(({ id }) => id) }]
        : [],
    }),
    fields: async () => new Set(),
  });
  return { ...movementClient(w.db, w.who, authorize), rights };
}

async function json<T>(response: Response) {
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as T;
}

async function board(get: Get, query: Query) {
  return json<Board>(await get(`${BASE}?${suffix(query)}`));
}

function card(result: Board, code: string) {
  return result.components.find((component) => component.code === code)!;
}

async function rows(get: Get, code: string, query: Query, expected: [Person, Person | null][]) {
  const path = detail(code);
  const d = await json<DetailPage>(await get(`${path}?${suffix(query)}&pageSize=100`));
  const projected = expected
    .map(([person, org]) => ({
      id: person.id,
      employeeId: person.id,
      organizationId: org?.id ?? null,
      employeeName: null,
      organizationName: null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  expect(d.total, `${code} 授权明细总数`).toBe(projected.length);
  expect([...d.items].sort((a, b) => a.id.localeCompare(b.id))).toEqual(projected);
  const exported = await get(`${path}/export?${suffix(query)}`);
  expect(exported.status, await exported.clone().text()).toBe(200);
  expect(exported.headers.get('content-disposition')).toBe(`attachment; filename="hr-movement-${code}-${TODAY}.csv"`);
  expect(parseCsv(await exported.text())).toEqual([
    ['明细行 ID', '员工 ID', '组织 ID'],
    ...d.items.map(({ id, employeeId, organizationId }) => [id, employeeId, organizationId ?? '']),
  ]);
}

it('AC-HA-F608-02 两部门与父子重叠只计一次，联动不改变时点、离职率和编制', async () => {
  const { A, A1, B, T, R, p } = w;
  const { get } = reader();
  const filters = condition('eq', [A.id.toUpperCase(), A1.id, B.id, A.id]);
  const picked = { ...filters, ...link(source('6.29', key('leave', T.vol, R.dev))) };
  const baseline = await board(get, filters);
  const linked = await board(get, picked);
  expect(card(linked, '6.30'), '6.30 只保留所选离职原因匹配人员').toMatchObject({
    value: 1,
    groups: [
      { key: key('leave', T.vol), count: 1 },
      { key: key('leave', T.vol, null), parent: key('leave', T.vol), count: 1 },
    ],
  });
  expect(card(linked, '6.31')).toMatchObject({
    value: 1,
    groups: expect.arrayContaining([expect.objectContaining({ key: 'under6m', count: 1 })]),
  });
  for (const code of ['6.25', '6.26', '6.27', '6.28', '6.29', '6.32', '3.1.36']) {
    expect(card(linked, code)).toEqual(card(baseline, code));
  }
  expect(card(linked, '6.28').groups).toContainEqual(
    expect.objectContaining({ key: '2026-04', opening: 7, closing: 5, count: 2, rate: 0.3333 }),
  );
  expect(card(linked, '3.1.36').groups).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ key: capA, count: 4, localCapacity: 10, inclusiveCapacity: 10 }),
      expect.objectContaining({ key: capB, count: 1, localCapacity: 5, inclusiveCapacity: 5 }),
    ]),
  );
  expect(card(linked, '3.1.36').groups).toHaveLength(2);
  await rows(get, '6.25', { ...picked, group: '2026-10' }, [
    [p.old, A1],
    [p.oct1, A],
    [p.reg, A1],
    [p.orgAdj, A1],
    [p.intern, B],
  ]);
  await rows(get, '6.28', { ...picked, group: '2026-04' }, [
    [p.m30, A],
    [p.m31, B],
  ]);
  await rows(get, '3.1.36', { ...picked, group: capA.toUpperCase() }, [
    [p.old, A1],
    [p.oct1, A],
    [p.reg, A1],
    [p.orgAdj, A1],
  ]);
  await rows(get, '3.1.36', { ...picked, group: outsideCap }, []);
  await rows(get, '6.30', { ...picked, group: key('leave', T.vol, null) }, [[p.m30, A]]);
  await rows(get, '6.31', { ...picked, group: 'under6m' }, [[p.m30, A]]);
});

it('AC-HA-F608-02 同源父子并集、异源交集，退出分组与空值保留原元组', async () => {
  const { A, B, T, R, W, p } = w;
  const { get } = reader();
  const filters = condition('eq', [A.id, B.id]);
  const reasons = source('6.29', key('leave', T.vol), key('leave', T.vol, R.dev));
  const destinations = source('6.30', key('leave', T.vol, null));
  const tenure = source('6.31', 'under6m');
  for (const [code, query, expected] of [
    [
      '6.31',
      { ...filters, ...link(reasons) },
      [
        [p.jan31, A],
        [p.m30, A],
      ],
    ],
    ['6.31', { ...filters, ...link(reasons, destinations) }, [[p.m30, A]]],
    ['6.29', { ...filters, ...link(destinations, tenure) }, [[p.m30, A]]],
    [
      '6.30',
      { ...filters, ...link(tenure) },
      [
        [p.m30, A],
        [p.m31, B],
      ],
    ],
    ['6.31', { ...filters, ...link(source('6.29', key('retirement', null))) }, [[p.retired, A]]],
    [
      '6.31',
      { ...filters, ...link(source('6.29', key('leave', T.inv)), source('6.30', key('leave', T.vol, W.peer))) },
      [],
    ],
  ] satisfies [string, Query, [Person, Person][]][]) {
    expect(card(await board(get, query), code).value, `${code} 联动概览人数`).toBe(expected.length);
    await rows(get, code, query, expected);
  }
});

it('AC-HA-F608-02 最新离职先定窗口归属，再按部门和图点过滤', async () => {
  const { A, B, T, R } = w;
  const employee = await w.hire('跨部门重聘员工', '2026-01-03', A);
  await w.leave(employee.id, '2026-01-27', { type: T.vol, reason: R.pay });
  await w.x.session.business(
    employee.id,
    {
      kind: 'hire',
      mode: 'direct',
      effectiveDate: '2026-02-03',
      fields: { employType: 'internal', departmentId: B.id },
    },
    (await w.x.session.getEmployee(employee.id)).revision,
  );
  await w.leave(employee.id, '2026-02-27', { type: T.inv });
  const { get } = reader([employee]);
  const onlyA = condition('eq', [A.id]);
  await rows(get, '6.29', onlyA, []);
  await rows(get, '6.26', { ...onlyA, group: 'exit:2026-01' }, [[employee, A]]);
  await rows(
    get,
    '6.30',
    {
      ...condition('eq', [A.id, B.id]),
      ...link(source('6.29', key('leave', T.inv))),
    },
    [[employee, B]],
  );
});

it('AC-HA-F608-02 部门空值、全选和否定按真值表，合法候选可在统计范围外', async () => {
  const { A, B, H, p } = w;
  const { get } = reader([p.oct1, p.intern, unassigned]);
  const group = '2026-10';
  for (const [op, values, expected] of [
    ['eq', [H.id, A.id], [[p.oct1, A]]],
    ['eq', [H.id], []],
    ['ne', [A.id, H.id], [[p.intern, B]]],
    ['is_empty', undefined, [[unassigned, null]]],
    [
      'not_empty',
      undefined,
      [
        [p.oct1, A],
        [p.intern, B],
      ],
    ],
    [
      'all',
      undefined,
      [
        [p.oct1, A],
        [p.intern, B],
        [unassigned, null],
      ],
    ],
  ] satisfies [string, string[] | undefined, [Person, Person | null][]][]) {
    const query = condition(op, values);
    expect(card(await board(get, query), '6.25').groups).toContainEqual(
      expect.objectContaining({ key: group, count: expected.length }),
    );
    await rows(get, '6.25', { ...query, group }, expected);
  }
});

async function exportLogs() {
  const [result] = await w.x.sqlRows<{ count: number }>(sql`SELECT count(*)::int AS count
    FROM audit_operation_logs WHERE tenant_id=${w.tenantId}
    AND object_type=${HR_MOVEMENT_OBJECT} AND behavior='export' AND result='succeeded'`);
  return result!.count;
}

async function reject(get: Get, path: string, query: string, status: number, code: string, message?: string) {
  const response = await get(`${path}?${query}`);
  expect(response.status, path).toBe(status);
  expect(response.headers.get('content-disposition')).toBeNull();
  expect(response.headers.get('content-type')).toContain('application/json');
  const body: unknown = await response.json();
  if (message) expect(body).toEqual({ error: { code, message } });
  else expect(body).toMatchObject({ error: { code } });
}

async function selectionDenied(get: Get, path: string, query: Query) {
  await reject(get, path, suffix(query), 403, 'FORBIDDEN', '部分筛选条件不可用');
}

it('AC-HA-F608-T 异租户同名部门旧标量、新条件在 A/D/E 同形拒绝，混用均拒绝', async () => {
  const { A, p } = w;
  const { get } = reader([p.jan31, p.m30]);
  const legacy = { departmentId: A.id };
  expect(card(await board(get, legacy), '6.30').value).toBe(2);
  await rows(get, '6.30', legacy, [
    [p.jan31, A],
    [p.m30, A],
  ]);
  const before = await exportLogs();
  const mixed: Query[] = [{ conditions: '[]' }, { linkage: '[]' }];
  for (const path of outlets) {
    for (const query of [{ departmentId: foreign.id }, condition('eq', [foreign.id])]) {
      await selectionDenied(get, path, query);
    }
    for (const params of mixed) {
      await reject(get, path, suffix({ departmentId: A.id, ...params }), 400, 'VALIDATION_FAILED');
    }
  }
  expect(await exportLogs()).toBe(before);
  const structured = condition('eq', [A.id]);
  expect(card(await board(get, structured), '6.30').value).toBe(2);
  await rows(get, '6.30', structured, [
    [p.jan31, A],
    [p.m30, A],
  ]);
});

it('AC-HA-F608-N 无权混值、联动点撤权及看板越权均无明细、文件或成功导出日志', async () => {
  const { A, T, R, p } = w;
  const { get, rights } = reader([p.m30, p.jan31]);
  const selected = { ...condition('eq', [A.id]), ...link(source('6.29', key('leave', T.vol, R.dev))) };
  await rows(get, '6.30', selected, [[p.m30, A]]);
  const before = await exportLogs();
  rights.people = [p.jan31];
  for (const path of [...outlets, detail('6.29')]) {
    // 本卡自身也必须复核所有来源点。
    await selectionDenied(get, path, selected);
  }
  await selectionDenied(get, `${detail('6.25')}/export`, { ...selected, group: '2026-10' });
  for (const op of ['eq', 'ne']) {
    for (const path of outlets) await selectionDenied(get, path, condition(op, [A.id, foreign.id]));
  }
  expect(card(await board(get, condition('eq', [A.id])), '6.30').value).toBe(1);
  await selectionDenied(get, outlets[2]!, link(source('6.31', '2to5y')));
  await selectionDenied(get, outlets[2]!, link(source('6.29', key('leave', T.vol, 'missing'))));
  rights.view = false;
  for (const path of outlets) await reject(get, path, suffix(selected), 403, 'FORBIDDEN');
  expect(await exportLogs()).toBe(before);
});

it('AC-HA-F608-N 三出口拒绝非法运算符、冲突形状、重复参数、值数、点数和字节超限', async () => {
  const { A, T } = w;
  const { get } = reader();
  const before = await exportLogs();
  for (const path of outlets) {
    for (const query of [
      suffix(condition('contains', [A.id])),
      suffix({ conditions: '[{"field":"unknown","op":"all"}]' }),
      suffix({
        conditions: JSON.stringify([{ field: 'departmentId', op: 'eq', values: [A.id], includeChildren: false }]),
      }),
      suffix({
        conditions: JSON.stringify([
          { field: 'departmentId', op: 'all' },
          { field: 'departmentId', op: 'is_empty' },
        ]),
      }),
      suffix(condition('all', [])),
      suffix(condition('eq', Array<string>(21).fill(A.id))),
      suffix({ departmentId: '' }),
      suffix(link(source('6.32', A.id))),
      suffix(link(source('6.29', key('retirement', 'reason')))),
      suffix(link(source('6.30', key('leave')))),
      suffix(link(source('6.29', '["leave",1]'))),
      suffix(link(source('6.31', 'unknown'))),
      suffix(link(source('6.29', ...Array<string>(9).fill(key('leave', T.vol))))),
      suffix(
        link(
          source('6.29', ...Array<string>(8).fill(key('leave', T.vol))),
          source('6.30', ...Array<string>(8).fill(key('leave', T.vol))),
          source('6.31', 'under6m'),
        ),
      ),
      suffix(link(source('6.31', 'under6m'), source('6.31', '6mto1y'))),
      suffix({ linkage: JSON.stringify([{ source: '6.31', points: [{ group: 'under6m', series: 'x' }] }]) }),
      `${suffix(condition('all'))}&%63onditions=%5B%5D`,
      `${suffix({})}&unknown=1`,
    ])
      await reject(get, path, query, 400, 'VALIDATION_FAILED');
    await reject(get, path, suffix({ conditions: '中'.repeat(700) }), 413, 'PAYLOAD_TOO_LARGE');
  }
  await reject(get, outlets[2]!, `${suffix({})}&page=1`, 400, 'VALIDATION_FAILED');
  await reject(get, `${detail('6.32')}/export`, suffix({}), 404, 'NOT_FOUND');
  expect(await exportLogs()).toBe(before);
});
