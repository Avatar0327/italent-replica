import type { Authorizer } from '@italent/api';
import { sql } from '@italent/db';
import { CONTRACT_BOARD_OBJECT, HR_STRUCTURE_OBJECT, MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, expect, it } from 'vitest';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import {
  boardClient,
  CONTRACT_BOARD_BASE as BASE,
  contractKit,
  managementScope,
  structureWorld,
  TODAY,
  type Board,
  type BoardClient,
  type DetailPage,
} from './AC-HA-13a-support.js';
import { parseCsv } from './AC-HA-roster-support.js';

const database = useTestDb();
const COMPANY = MODULE_OBJECTS.contractCompany.code;
const TYPE = MODULE_OBJECTS.contractType.code;
const MASTERS = '/api/tenant/contracts/master-data';
const changeCodes = ['changeCreate', 'changeChange', 'changeRenew', 'changeTerminate'] as const;
const detail = (code: string) => `${BASE}/components/${code}`;
const outlets = [BASE, detail('signByType'), `${detail('signByType')}/export`] as const;
type Query = Record<string, string>;
type Row = { id: string; employeeId: string };
type ContractOverview = Board & { changeFrom: string; changeTo: string };

async function fixture() {
  const w = await structureWorld(database().db, 'f608-be4');
  const k = await contractKit(w);
  const inside = await w.org('合成范围内部门');
  const outside = await w.org('合成范围外部门');
  const a = await k.master('companies', '合成法人甲');
  const b = await k.master('companies', '合成法人乙');
  const hidden = await k.master('companies', '合成范围外法人');
  const labor = await k.master('types', '合成合同类型一');
  const other = await k.master('types', '合成合同类型二');
  const foreign = await contractKit(await structureWorld(database().db, 'f608-be4-foreign'));
  const foreignCompany = await foreign.master('companies', '合成法人甲');
  const foreignType = await foreign.master('types', '合成合同类型一');
  const hire = (name: string, department = inside) => w.hire(name, { date: '2020-01-01', department });
  const dual = await hire('合成多合同员工');
  const single = await hire('合成单合同员工');
  const out = await hire('合成范围外员工', outside);
  const sign = async (
    employeeId: string,
    companyId: string,
    typeId: string,
    effectiveDate: string,
    endDate?: string,
  ): Promise<Row> => ({
    employeeId,
    ...(await k.command({
      operation: 'create',
      employeeId,
      fields: { companyId, typeId, effectiveDate, endDate, termType: endDate ? 'fixed' : 'indefinite' },
    })),
  });
  const aFixed = await sign(dual.id, a.id, labor.id, '2026-01-01', '2026-10-20');
  const bOlder = await sign(dual.id, b.id, labor.id, '2026-02-01');
  const bNewer = await sign(dual.id, b.id, labor.id, '2026-03-01');
  const aIndefinite = await sign(single.id, a.id, other.id, '2026-04-01');
  const outContract = await sign(out.id, hidden.id, labor.id, '2026-04-01');
  const changeIds = await w.sqlRows<{ id: string; employeeId: string; resultId: string }>(
    sql`SELECT id, employee_id AS "employeeId", result_id AS "resultId" FROM contract_requests
      WHERE tenant_id=${w.tenantId} AND operation='create'`,
  );
  const createRow = (contract: Row) => changeIds.find(({ resultId }) => resultId === contract.id)!;
  const changes = await Promise.all(
    (['change', 'renew', 'terminate'] as const).map(async (operation) => {
      const id = await k.rawRequest(dual.id, aFixed, {
        operation,
        status: 'effective',
        companyId: a.id,
        typeId: labor.id,
        effectiveDate: '2026-05-01',
      });
      if (operation === 'terminate')
        await w.sqlRows(sql`UPDATE contract_requests SET actual_termination_date='2026-05-01'
          WHERE tenant_id=${w.tenantId} AND id=${id}`);
      return { id, employeeId: dual.id };
    }),
  );
  return {
    w,
    inside,
    a,
    b,
    hidden,
    labor,
    other,
    foreignCompany,
    foreignType,
    aFixed,
    bOlder,
    bNewer,
    aIndefinite,
    outContract,
    createRow,
    changes,
  };
}

let x: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  x = await fixture();
}, 120_000);

function reader() {
  const rights = {
    board: true,
    company: true,
    type: true,
    companyAll: true,
    typeAll: true,
    companyName: true,
    typeId: true,
  };
  const authorize: Authorizer = ({ action, resource }) => {
    if (action !== 'object.view') return false;
    if (resource === COMPANY) return rights.company;
    if (resource === TYPE) return rights.type;
    return resource === HR_STRUCTURE_OBJECT || (resource === CONTRACT_BOARD_OBJECT && rights.board);
  };
  registerScopeProvider(authorize, {
    authorize: async (request) => authorize(request),
    scope: async ({ objectCode }) => {
      if (objectCode === CONTRACT_BOARD_OBJECT) return managementScope(x.w.tenantId, [x.inside.id]);
      const all = objectCode === COMPANY ? rights.companyAll : rights.typeAll;
      return { ...EMPTY_SCOPE, all, hasDataPermission: all };
    },
    fields: async (_tenant, _user, objectCode) => {
      const fields = new Set(['id', 'name']);
      if (objectCode === COMPANY && !rights.companyName) fields.delete('name');
      if (objectCode === TYPE && !rights.typeId) fields.delete('id');
      return fields;
    },
  });
  return { ...boardClient(x.w.db, x.w.who, authorize), rights };
}

const condition = (field: string, op: string, ...values: string[]) => ({
  field,
  op,
  ...(values.length ? { values } : {}),
});
const conditions = (...entries: unknown[]): Query => ({ conditions: JSON.stringify(entries) });
const link = (source: string, ...groups: string[]) => ({ source, points: groups.map((group) => ({ group })) });
const linkage = (...entries: ReturnType<typeof link>[]): Query => ({ linkage: JSON.stringify(entries) });
const query = (params: Query = {}) => new URLSearchParams({ asOf: TODAY, ...params }).toString();
const at = (path: string, params: Query = {}) => `${path}?${query(params)}`;
const grouped = (board: Board, code: string) => board.components.find((c) => c.code === code)!;

async function overview(c: BoardClient, params: Query = {}) {
  const response = await c.get(at(BASE, params));
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as ContractOverview;
}

async function expectRows(c: BoardClient, code: string, params: Query, expected: Row[]) {
  const path = detail(code);
  const response = await c.get(at(path, { ...params, pageSize: '200' }));
  expect(response.status, await response.clone().text()).toBe(200);
  const page = (await response.json()) as DetailPage;
  expect(page.total, `${code} 明细总数`).toBe(expected.length);
  expect(page.items).toEqual(
    [...expected]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(({ id, employeeId }) => ({ id, employeeId, organizationId: null })),
  );
  const file = await c.get(at(`${path}/export`, params));
  expect(file.status).toBe(200);
  expect(file.headers.get('content-disposition')).toBe(
    `attachment; filename="contract-board-${code}-${params.asOf ?? TODAY}.csv"`,
  );
  expect(parseCsv(await file.text())).toEqual([
    [code.startsWith('change') ? '申请单 ID' : '合同记录 ID', '员工 ID', '组织 ID'],
    ...page.items.map(({ id, employeeId, organizationId }) => [id, employeeId, organizationId ?? '']),
  ]);
}

it('AC-HA-F608-05 签署目标按同份合同做交并集，组内保留最新代表且 A/D/E 同行', async () => {
  const c = reader();
  const byA = linkage(link('signByCompany', x.a.id.toUpperCase()));
  const byIndefinite = linkage(link('signByTermType', 'indefinite'));
  const both = linkage(link('signByCompany', x.a.id), link('signByTermType', 'indefinite'));
  expect(grouped(await overview(c, byA), 'signByTermType').groups?.map(({ count }) => count)).toEqual([1, 1, 0, 0]);
  expect(grouped(await overview(c, both), 'signByType')).toMatchObject({
    value: 1,
    groups: [{ key: x.other.id, count: 1 }],
  });
  await expectRows(c, 'signByType', { ...both, group: x.other.id }, [x.aIndefinite]);
  await expectRows(c, 'signByType', { ...both, group: x.labor.id }, []);
  await expectRows(c, 'signByTermType', { ...linkage(link('signByCompany', x.b.id)), group: 'indefinite' }, [x.bNewer]);
  await expectRows(
    c,
    'signByTermType',
    {
      ...linkage(link('signByCompany', x.a.id, x.b.id, x.b.id.toUpperCase())),
      group: 'indefinite',
    },
    [x.bNewer, x.aIndefinite],
  );
  await expectRows(c, 'signByType', byIndefinite, [x.bNewer, x.aIndefinite]);
  await expectRows(c, 'signByType', linkage(link('signByCompany', x.b.id), link('signByTermType', 'fixed')), []);
  const byOther = linkage(link('signByType', x.other.id));
  await expectRows(c, 'signByCompany', byOther, [x.aIndefinite]);
  await expectRows(c, 'signByTermType', byOther, [x.aIndefinite]);
  expect(grouped(await overview(c, byOther), 'signByType').value).toBe(2);
  const withCompany = conditions(condition('companyId', 'eq', x.a.id));
  await expectRows(c, 'signByType', { ...withCompany, ...byIndefinite }, [x.aIndefinite]);
  const allCounts = grouped(await overview(c, byIndefinite), 'signByCompany');
  expect(allCounts.groups).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ key: x.a.id, count: 1, ratio: 0.5 }),
      expect.objectContaining({ key: x.b.id, count: 1, ratio: 0.5 }),
    ]),
  );
});

it('AC-HA-F608-05 公司和类型多值作用于同一行，期限空谓词走三种主体', async () => {
  const c = reader();
  const eq = conditions(
    condition('companyId', 'eq', x.a.id, x.b.id),
    condition('typeId', 'eq', x.labor.id, x.other.id),
  );
  const board = await overview(c, eq);
  expect(grouped(board, 'changeCreate').value).toBe(4);
  expect(grouped(board, 'signByType').value).toBe(2);
  expect(grouped(board, '3.1.17').value).toBe(1);
  await expectRows(c, 'changeCreate', eq, [x.aFixed, x.bOlder, x.bNewer, x.aIndefinite].map(x.createRow));
  const ne = conditions(condition('companyId', 'ne', x.b.id, x.hidden.id));
  await expectRows(c, 'signByType', ne, [x.aFixed, x.aIndefinite]);
  const sameRow = conditions(condition('companyId', 'eq', x.a.id), condition('termType', 'eq', 'indefinite'));
  await expectRows(c, 'signByType', sameRow, [x.aIndefinite]);
  await expectRows(c, 'changeCreate', sameRow, [x.createRow(x.aIndefinite)]);
  await expectRows(c, '3.1.17', sameRow, []);
  const noCross = conditions(condition('companyId', 'eq', x.b.id), condition('typeId', 'eq', x.other.id));
  expect((await overview(c, noCross)).components.map(({ value }) => value)).toEqual(Array<number>(8).fill(0));
  // 候选主数据可选性独立于人员范围：范围外法人的等于请求合法，但所有统计均为空。
  expect(
    (await overview(c, conditions(condition('companyId', 'eq', x.hidden.id)))).components.map(({ value }) => value),
  ).toEqual(Array<number>(8).fill(0));
  const empty = conditions(condition('termType', 'is_empty'));
  expect((await overview(c, empty)).components.map(({ value }) => value)).toEqual(Array<number>(8).fill(0));
  for (const code of ['changeCreate', 'signByTermType', '3.1.17']) await expectRows(c, code, empty, []);
  const notEmpty = conditions(condition('termType', 'not_empty'));
  expect(await overview(c, notEmpty)).toEqual(await overview(c, conditions(condition('termType', 'all'))));
  await expectRows(c, 'signByTermType', { ...notEmpty, group: 'none' }, []);
});

it('AC-HA-F608-05 变动日期只约束四卡，默认区间回显，签署联动不约束变动及到期', async () => {
  const c = reader();
  const full = await overview(c);
  expect(full).toMatchObject({ changeFrom: '2026-01-01', changeTo: '2026-12-31' });
  const dates = { changeFrom: '2026-05-01', changeTo: '2026-05-01' };
  const narrow = await overview(c, dates);
  expect(narrow).toMatchObject(dates);
  expect(narrow.components.slice(4)).toEqual(full.components.slice(4));
  expect(full.components.slice(0, 4).map(({ value }) => value)).toEqual([4, 1, 1, 1]);
  expect(narrow.components.slice(0, 4).map(({ value }) => value)).toEqual([0, 1, 1, 1]);
  for (const [index, code] of changeCodes.entries()) {
    const rows = index === 0 ? [] : [x.changes[index - 1]!];
    await expectRows(c, code, { ...dates, ...linkage(link('signByCompany', x.b.id)) }, rows);
  }
  for (const code of [...changeCodes, '3.1.17']) {
    const linked = await overview(c, { ...dates, ...linkage(link('signByTermType', 'indefinite')) });
    expect(grouped(linked, code)).toEqual(grouped(narrow, code));
  }
});

async function exportsLogged() {
  const [row] = await x.w.sqlRows<{ count: number }>(sql`SELECT count(*)::int AS count
    FROM audit_operation_logs WHERE tenant_id=${x.w.tenantId}
    AND object_type=${CONTRACT_BOARD_OBJECT} AND behavior='export' AND result='succeeded'`);
  return row!.count;
}

async function expectError(c: BoardClient, path: string, status: number, code: string, message?: string) {
  const response = await c.get(path);
  expect(response.status, path.split('?')[0]).toBe(status);
  expect(response.headers.get('content-disposition')).toBeNull();
  expect(response.headers.get('content-type')).toContain('application/json');
  const body = await response.json();
  if (message) expect(body).toEqual({ error: { code, message } });
  else expect(body).toMatchObject({ error: { code } });
}

async function expectSelectionDenied(c: BoardClient, params: Query) {
  for (const path of outlets) await expectError(c, at(path, params), 403, 'FORBIDDEN', '部分筛选条件不可用');
}

it('AC-HA-F608-05 时点上下界的默认全年区间可以从 A 原样传给 D/E', async () => {
  const c = reader();
  for (const asOf of ['0001-01-02', '9999-12-01']) {
    const year = asOf.slice(0, 4);
    const { changeFrom, changeTo } = await overview(c, { asOf });
    expect([changeFrom, changeTo]).toEqual([`${year}-01-01`, `${year}-12-31`]);
    await expectRows(c, 'changeCreate', { asOf, changeFrom, changeTo }, []);
  }
  await expectError(c, at(BASE, { changeFrom: '0001-01-01' }), 400, 'VALIDATION_FAILED');
  await expectError(c, at(BASE, { changeTo: '9999-12-31' }), 400, 'VALIDATION_FAILED');
});

it('AC-HA-F608-T 公司主数据查看权撤销前旧新 A/D/E 均成功，撤销后通用 403 且没有成功日志', async () => {
  const c = reader();
  const inputs = [{ companyId: x.a.id }, conditions(condition('companyId', 'eq', x.a.id))];
  const candidates = await c.get(`${MASTERS}/companies`);
  expect(candidates.status).toBe(200);
  expect(await candidates.json()).toMatchObject({
    items: expect.arrayContaining([{ id: x.a.id, name: '合成法人甲' }]),
  });
  await expectRows(c, 'signByType', inputs[0]!, [x.aFixed, x.aIndefinite]);
  const beforeLegacy = await exportsLogged();
  c.rights.company = false;
  await expectSelectionDenied(c, inputs[0]!);
  expect(await exportsLogged()).toBe(beforeLegacy);
  c.rights.company = true;
  for (const input of inputs) {
    expect(grouped(await overview(c, input), 'signByType').value).toBe(2);
    await expectRows(c, 'signByType', input, [x.aFixed, x.aIndefinite]);
  }
  const before = await exportsLogged();
  c.rights.company = false;
  for (const input of inputs) await expectSelectionDenied(c, input);
  await expectSelectionDenied(c, conditions(condition('companyId', 'is_empty')));
  expect(await exportsLogged()).toBe(before);
  expect((await c.get(`${MASTERS}/companies`)).status).toBe(403);
  expect(grouped(await overview(c), 'signByType').value).toBe(2);
  // 联动以当前签署图分组为授权来源，不能沿用为公司候选权限。
  await expectRows(c, 'signByType', linkage(link('signByCompany', x.a.id)), [x.aFixed, x.aIndefinite]);
  for (const path of outlets)
    for (const key of ['conditions', 'linkage'])
      await expectError(c, at(path, { companyId: x.a.id, [key]: '[]' }), 400, 'VALIDATION_FAILED');
  expect(await exportsLogged()).toBe(before + 1);
});

it('AC-HA-F608-05 法人前十按过滤后全分组算占比，截断外有样本的联动点依然有效', async () => {
  const c = reader();
  const k = await contractKit(x.w);
  const contracts: { companyId: string; contract: Row }[] = [
    { companyId: x.a.id, contract: x.aIndefinite },
    { companyId: x.b.id, contract: x.bNewer },
  ];
  for (let index = 1; index <= 9; index++) {
    const { id: companyId } = await k.master('companies', `合成额外法人${index}`);
    const { employeeId } = x.bNewer;
    const { id } = await k.command({
      operation: 'create',
      employeeId,
      fields: { companyId, typeId: x.labor.id, termType: 'indefinite', effectiveDate: '2026-04-01' },
    });
    contracts.push({ companyId, contract: { id, employeeId } });
  }
  const filtered = conditions(condition('termType', 'eq', 'indefinite'));
  const count = grouped(await overview(c, filtered), 'signByCompany');
  expect(count.value).toBe(11);
  expect(count.groups).toHaveLength(10);
  expect(count.groups?.every(({ count, ratio }) => count === 1 && ratio === 0.0909)).toBe(true);
  const { companyId, contract } = contracts.find((item) => !count.groups!.some(({ key }) => key === item.companyId))!;
  await expectRows(c, 'signByTermType', { ...filtered, ...linkage(link('signByCompany', companyId)) }, [contract]);
});

it('AC-HA-F608-N 混入异租户、撤范围或隐字段以及伪造联动均拒绝整个 A/D/E', async () => {
  const c = reader();
  const before = await exportsLogged();
  for (const op of ['eq', 'ne']) {
    await expectSelectionDenied(c, conditions(condition('companyId', op, x.a.id, x.foreignCompany.id)));
    await expectSelectionDenied(c, conditions(condition('typeId', op, x.labor.id, x.foreignType.id)));
  }
  c.rights.companyAll = false;
  expect(await (await c.get(`${MASTERS}/companies`)).json()).toEqual({ items: [] });
  await expectSelectionDenied(c, { companyId: x.a.id });
  await expectSelectionDenied(c, conditions(condition('companyId', 'not_empty')));
  c.rights.companyAll = true;
  c.rights.companyName = false;
  await expectSelectionDenied(c, conditions(condition('companyId', 'eq', x.a.id)));
  c.rights.typeId = false;
  await expectSelectionDenied(c, { typeId: x.labor.id });
  c.rights.typeId = true;
  c.rights.type = false;
  await expectSelectionDenied(c, conditions(condition('typeId', 'is_empty')));
  await expectSelectionDenied(c, linkage(link('signByCompany', x.a.id, x.hidden.id)));
  await expectSelectionDenied(c, linkage(link('signByType', x.foreignType.id)));
  await expectSelectionDenied(c, linkage(link('signByTermType', 'none')));
  await expectSelectionDenied(c, {
    ...conditions(condition('termType', 'eq', 'fixed')),
    ...linkage(link('signByTermType', 'indefinite')),
  });
  // 即使该点不作用于所请求的数字卡、到期卡，也必须复核。
  for (const code of ['changeCreate', '3.1.17'])
    for (const path of [detail(code), `${detail(code)}/export`])
      await expectError(
        c,
        at(path, linkage(link('signByCompany', x.hidden.id))),
        403,
        'FORBIDDEN',
        '部分筛选条件不可用',
      );
  c.rights.board = false;
  for (const path of outlets) await expectError(c, at(path), 403, 'FORBIDDEN');
  expect(await exportsLogged()).toBe(before);
});

it('AC-HA-F608-N 三出口拒绝非法操作、重复与超数量，按编码后的 6144 字节判定', async () => {
  const c = reader();
  const before = await exportsLogged();
  for (const path of outlets) {
    for (const invalid of [
      query(conditions(condition('termType', 'contains', 'fixed'))),
      query(conditions(condition('unknown', 'all'))),
      query(conditions(condition('termType', 'all', 'fixed'))),
      query(conditions(condition('termType', 'eq', 'none'))),
      query(conditions(condition('termType', 'is_empty'), condition('termType', 'not_empty'))),
      query(conditions({ ...condition('companyId', 'eq', x.a.id), includeChildren: false })),
      query(conditions(condition('companyId', 'eq', ...Array<string>(21).fill(x.a.id)))),
      query(
        conditions(
          condition('companyId', 'eq', ...Array<string>(20).fill(x.a.id)),
          condition('typeId', 'ne', ...Array<string>(13).fill(x.labor.id)),
        ),
      ),
      query(linkage(link('signByCompany', ...Array<string>(9).fill(x.a.id)))),
      query(
        linkage(
          link('signByCompany', ...Array<string>(8).fill(x.a.id)),
          link('signByType', ...Array<string>(8).fill(x.labor.id)),
          link('signByTermType', 'fixed'),
        ),
      ),
      query(linkage(link('signByCompany', x.a.id), link('signByCompany', x.b.id))),
      query(linkage(link('changeCreate', x.a.id))),
      query({ linkage: JSON.stringify([{ source: 'signByCompany', points: [{ group: x.a.id, series: 'x' }] }]) }),
      `${query(conditions())}&%63onditions=%5B%5D`,
      `${query()}&unknown=1`,
    ])
      await expectError(c, `${path}?${invalid}`, 400, 'VALIDATION_FAILED');
    await expectError(c, at(path, { conditions: '中'.repeat(700) }), 413, 'PAYLOAD_TOO_LARGE');
    const prefix = `${query(conditions())}&linkage=`;
    const remaining = 6144 - Buffer.byteLength(`${prefix}%5B%5D`);
    const accepted = prefix + '+'.repeat(remaining % 3) + '%20'.repeat(Math.floor(remaining / 3)) + '%5B%5D';
    expect(Buffer.byteLength(accepted)).toBe(6144);
    expect((await c.get(`${path}?${accepted}`)).status).toBe(200);
    await expectError(c, `${path}?${accepted}+`, 413, 'PAYLOAD_TOO_LARGE');
  }
  expect(await exportsLogged()).toBe(before + 1);
});
