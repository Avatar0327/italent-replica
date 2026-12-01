import { bootstrapTenantAdmin, type Authorizer } from '@italent/api';
import { sql } from '@italent/db';
import { CONTRACT_BOARD_OBJECT, MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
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
import {
  addMember,
  BASE as PERMISSION,
  createProfile,
  grant,
  makeGrantable,
  setObjectPermission,
  type PermissionWorld,
  type ProfileBody,
} from './AC-PRM-support.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const COMPANY = MODULE_OBJECTS.contractCompany.code;
const TYPE = MODULE_OBJECTS.contractType.code;
const MASTERS = '/api/tenant/contracts/master-data';
const changeCodes = ['changeCreate', 'changeChange', 'changeRenew', 'changeTerminate'] as const;
const detail = (code: string) => `${BASE}/components/${code}`;
const outlets = [BASE, detail('signByType'), `${detail('signByType')}/export`] as const;
type Reader = Pick<BoardClient, 'get'>;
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
    outside,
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

function calculationReader() {
  const authorize: Authorizer = ({ action, resource }) =>
    action === 'object.view' && (resource === CONTRACT_BOARD_OBJECT || resource === COMPANY || resource === TYPE);
  registerScopeProvider(authorize, {
    authorize: async (request) => authorize(request),
    scope: async ({ objectCode }) =>
      objectCode === CONTRACT_BOARD_OBJECT
        ? managementScope(x.w.tenantId, [x.inside.id])
        : { ...EMPTY_SCOPE, all: true, hasDataPermission: true },
    fields: async () => new Set(['id', 'name']),
  });
  return boardClient(x.w.db, x.w.who, authorize);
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

async function overview(c: Reader, params: Query = {}) {
  const response = await c.get(at(BASE, params));
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as ContractOverview;
}

async function expectRows(c: Reader, code: string, params: Query, expected: Row[]) {
  const path = detail(code);
  const response = await c.get(at(path, { ...params, pageSize: '200' }));
  expect(response.status, await response.clone().text()).toBe(200);
  const page = (await response.json()) as DetailPage;
  expect(page.total, `${code} 明细总数`).toBe(expected.length);
  expect(page.items).toEqual(
    [...expected]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(({ id, employeeId }) => ({
        id,
        employeeId,
        organizationId: null,
        employeeName: null,
        organizationName: null,
      })),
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

async function exportsLogged(userId: string) {
  const [row] = await x.w.sqlRows<{ count: number }>(sql`SELECT count(*)::int AS count
    FROM audit_operation_logs WHERE tenant_id=${x.w.tenantId}
    AND actor_user_id=${userId} AND object_type=${CONTRACT_BOARD_OBJECT} AND behavior='export' AND result='succeeded'`);
  return row!.count;
}

async function expectError(
  c: Reader,
  path: string,
  status: number,
  code: string,
  message?: string,
  assertion = path.split('?')[0],
) {
  const response = await c.get(path);
  expect(response.status, assertion).toBe(status);
  expect(response.headers.get('content-disposition')).toBeNull();
  expect(response.headers.get('content-type')).toContain('application/json');
  const body = await response.json();
  if (message) expect(body).toEqual({ error: { code, message } });
  else expect(body).toMatchObject({ error: { code } });
}

describe('F-608 BE-4 计算与参数测试（注入授权夹具）', () => {
  it('AC-HA-F608-05 签署目标按同份合同做交并集，组内保留最新代表且 A/D/E 同行', async () => {
    const c = calculationReader();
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
    await expectRows(c, 'signByTermType', { ...linkage(link('signByCompany', x.b.id)), group: 'indefinite' }, [
      x.bNewer,
    ]);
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
    const c = calculationReader();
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
    const c = calculationReader();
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

  it('AC-HA-F608-05 时点上下界的默认全年区间可以从 A 原样传给 D/E', async () => {
    const c = calculationReader();
    for (const asOf of ['0001-01-02', '9999-12-01']) {
      const year = asOf.slice(0, 4);
      const { changeFrom, changeTo } = await overview(c, { asOf });
      expect([changeFrom, changeTo]).toEqual([`${year}-01-01`, `${year}-12-31`]);
      await expectRows(c, 'changeCreate', { asOf, changeFrom, changeTo }, []);
    }
    await expectError(c, at(BASE, { changeFrom: '0001-01-01' }), 400, 'VALIDATION_FAILED');
    await expectError(c, at(BASE, { changeTo: '9999-12-31' }), 400, 'VALIDATION_FAILED');
  });

  it('AC-HA-F608-05 法人前十按过滤后全分组算占比，截断外有样本的联动点依然有效', async () => {
    const c = calculationReader();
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

  it('AC-HA-F608-N 三出口拒绝非法操作、重复与超数量，按编码后的 6144 字节判定', async () => {
    const c = calculationReader();
    const before = await exportsLogged(x.w.who.user);
    for (const path of outlets) {
      for (const key of ['conditions', 'linkage'])
        await expectError(c, at(path, { companyId: x.a.id, [key]: '[]' }), 400, 'VALIDATION_FAILED');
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
    expect(await exportsLogged(x.w.who.user)).toBe(before + 1);
  });
});

type Grant = { id: string; revision: number };

async function permissionReader(world: PermissionWorld, tag: string) {
  const user = await addMember(world, `f608-r2-${tag}`);
  const reader = {
    userId: user.id,
    get: (path: string) =>
      world.api.request('GET', path, {
        tenant: world.tenant.id,
        user: user.id,
      }),
  };
  const board = await createProfile(world, `f608-r2-${tag}-board`);
  const company = await createProfile(world, `f608-r2-${tag}-company`);
  const type = await createProfile(world, `f608-r2-${tag}-type`);

  async function setFields(profile: ProfileBody, objectCode: string, names: readonly string[]) {
    const response = await setObjectPermission(
      world,
      profile,
      {
        dataOperations: { create: false, update: false, delete: false },
        fields: names.map((fieldCode) => ({ fieldCode, view: true, edit: false })),
        buttons: [],
      },
      objectCode,
    );
    expect(response.status, await response.clone().text()).toBe(200);
  }

  const putScope = async (path: string, ifMatch: number, body: Record<string, unknown>) => {
    const response = await world.api.request('PUT', path, { ...world.asAdmin, ifMatch, body });
    expect(response.status, await response.clone().text()).toBe(200);
    return ((await response.json()) as { revision: number }).revision;
  };
  const setListScope = (profile: ProfileBody, targetCode: string, seeAll: boolean, revision: number) =>
    putScope(`${PERMISSION}/profiles/${profile.id}/data-scopes/TenantBase`, revision, {
      targetKind: 'entity',
      targetCode,
      seeAll,
    });
  const setBoardScope = (orgIds: string[], revision: number) =>
    putScope(`${PERMISSION}/scopes/${user.id}/TenantBase`, revision, {
      kind: 'org_range',
      orgRanges: orgIds.map((orgId) => ({ orgId, includeDescendants: false })),
    });

  const grantProfile = async (profile: ProfileBody) => {
    const response = await grant(world, user.id, profile.id);
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as Grant;
  };
  const revoke = async ({ id, revision }: Grant) => {
    const response = await world.api.request('POST', `${PERMISSION}/grants/${id}/revoke`, {
      ...world.asAdmin,
      ifMatch: revision,
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ id, status: 'revoked' });
  };

  await setFields(board, CONTRACT_BOARD_OBJECT, []);
  await setFields(company, COMPANY, ['id', 'name']);
  await setFields(type, TYPE, ['id', 'name']);
  await makeGrantable(world, [board.id, company.id, type.id]);
  const boardGrant = await grantProfile(board);
  const companyGrant = await grantProfile(company);
  await grantProfile(type);

  const companyScopeRevision = await setListScope(company, COMPANY, true, 0);
  await setListScope(type, TYPE, true, 0);
  const boardScopeRevision = await setBoardScope([x.inside.id, x.outside.id], 0);

  return {
    ...reader,
    boardGrant,
    companyGrant,
    companyScopeRevision,
    boardScopeRevision,
    revoke,
    setBoardScope,
    restoreBoard: () => grantProfile(board),
    restoreCompany: () => grantProfile(company),
    setCompanyScope: (seeAll: boolean, revision: number) => setListScope(company, COMPANY, seeAll, revision),
    setTypeFields: (names: readonly string[]) => setFields(type, TYPE, names),
  };
}

function candidateInputs(field: 'companyId' | 'typeId', id: string): Query[] {
  return [{ [field]: id }, conditions(condition(field, 'eq', id))];
}

function companyLink(companyId: string) {
  return linkage(link('signByCompany', companyId));
}

async function readAuthorized(c: Reader, params: Query, rows: Row[]) {
  const board = await overview(c, params);
  expect(board.hasDataPermission).toBe(true);
  expect(grouped(board, 'signByType').value).toBe(rows.length);
  await expectRows(c, 'signByType', params, rows);
}

async function readChoices(c: Reader, kind: 'companies' | 'types') {
  const response = await c.get(`${MASTERS}/${kind}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as { items: unknown[] };
}

async function rejectReplays(c: Reader & { userId: string }, reason: string, ...inputs: Query[]) {
  const before = await exportsLogged(c.userId);
  for (const params of inputs)
    for (const [index, path] of outlets.entries())
      await expectError(
        c,
        at(path, params),
        403,
        'FORBIDDEN',
        '部分筛选条件不可用',
        `${reason} / ${Object.keys(params).join('+')} / ${['A', 'D', 'E'][index]}`,
      );
  expect(await exportsLogged(c.userId), reason).toBe(before);
}

describe('F-608 BE-4 真实权限验收（生产授权器与持久化权限）', () => {
  let world: PermissionWorld;
  beforeAll(async () => {
    const { w } = x;
    const api = tenantApi(w.db, { authorize: undefined, clock: () => new Date(`${TODAY}T01:00:00Z`) });
    const adminRecord = await bootstrapTenantAdmin(w.db, { tenantId: w.tenantId, userId: w.who.user }, cmd());
    world = { db: w.db, tenant: w.session.tenant, admin: w.session.user, asAdmin: w.who, api, adminRecord };
  });

  it('AC-HA-F608-T 真实撤销公司查看授权，旧新条件三出口同时拒绝，签署联动保留', async () => {
    const c = await permissionReader(world, 'view');
    const inputs = candidateInputs('companyId', x.a.id);
    const linked = companyLink(x.a.id);
    const rows = [x.aFixed, x.aIndefinite];
    const before = await exportsLogged(c.userId);
    expect((await readChoices(c, 'companies')).items).toContainEqual({ id: x.a.id, name: '合成法人甲' });
    for (const params of [...inputs, linked]) await readAuthorized(c, params, rows);
    expect(await exportsLogged(c.userId)).toBe(before + 3);

    await c.revoke(c.companyGrant);
    expect((await c.get(`${MASTERS}/companies`)).status).toBe(403);
    await rejectReplays(c, '撤公司查看授权', ...inputs, conditions(condition('companyId', 'is_empty')));
    // §5.1：公司选择器撤权后，仍获看板披露的来源点可以联动。
    await readAuthorized(c, linked, rows);

    await c.restoreCompany();
    for (const params of inputs) await readAuthorized(c, params, rows);
    expect(await exportsLogged(c.userId)).toBe(before + 6);
  }, 120_000);

  it('AC-HA-F608-N 真实撤类型名称字段与公司列表全范围，旧新条件三出口分别拒绝并可恢复', async () => {
    const c = await permissionReader(world, 'candidates');
    const typeInputs = candidateInputs('typeId', x.other.id);
    const companies = candidateInputs('companyId', x.a.id);
    const linked = companyLink(x.a.id);
    expect((await readChoices(c, 'types')).items).toContainEqual({ id: x.other.id, name: '合成合同类型二' });
    for (const params of typeInputs) await readAuthorized(c, params, [x.aIndefinite]);

    await c.setTypeFields(['id']);
    expect((await readChoices(c, 'types')).items).toContainEqual({ id: x.other.id });
    await rejectReplays(c, '撤合同类型名称字段', ...typeInputs, conditions(condition('typeId', 'is_empty')));
    await readAuthorized(c, linked, [x.aFixed, x.aIndefinite]);
    await c.setTypeFields(['id', 'name']);
    for (const params of typeInputs) await readAuthorized(c, params, [x.aIndefinite]);

    const rows = [x.aFixed, x.aIndefinite];
    for (const params of companies) await readAuthorized(c, params, rows);
    const revision = await c.setCompanyScope(false, c.companyScopeRevision);
    expect(await readChoices(c, 'companies')).toEqual({ items: [] });
    await rejectReplays(c, '撤公司列表全范围', ...companies, conditions(condition('companyId', 'not_empty')));
    await readAuthorized(c, linked, rows);

    await c.setCompanyScope(true, revision);
    for (const params of companies) await readAuthorized(c, params, rows);
  }, 120_000);

  it('AC-HA-F608-N 真实缩看板范围使旧签署点失效，仍可查询有权样本及合法空结果', async () => {
    const c = await permissionReader(world, 'scope');
    const lost = companyLink(x.hidden.id);
    const kept = companyLink(x.a.id);
    const keptRows = [x.aFixed, x.aIndefinite];
    await readAuthorized(c, lost, [x.outContract]);
    await readAuthorized(c, kept, keptRows);

    const revision = await c.setBoardScope([x.inside.id], c.boardScopeRevision);
    await rejectReplays(c, '看板缩至保留部门', lost, linkage(link('signByCompany', x.a.id, x.hidden.id)));
    await readAuthorized(c, kept, keptRows);
    for (const params of candidateInputs('companyId', x.hidden.id)) await readAuthorized(c, params, []);

    const beforeOther = await exportsLogged(c.userId);
    for (const code of ['changeCreate', '3.1.17'])
      for (const path of [detail(code), `${detail(code)}/export`])
        await expectError(c, at(path, lost), 403, 'FORBIDDEN', '部分筛选条件不可用');
    expect(await exportsLogged(c.userId)).toBe(beforeOther);

    await c.setBoardScope([x.inside.id, x.outside.id], revision);
    await readAuthorized(c, lost, [x.outContract]);
  }, 120_000);

  it('AC-HA-F608-N 异租户候选旧新三出口拒绝，混值、失效联动及对象撤权拒绝', async () => {
    const c = await permissionReader(world, 'denied');
    const positive = companyLink(x.a.id);
    const rows = [x.aFixed, x.aIndefinite];
    await readAuthorized(c, positive, rows);
    for (const params of candidateInputs('companyId', x.a.id)) await readAuthorized(c, params, rows);
    for (const params of candidateInputs('typeId', x.other.id)) await readAuthorized(c, params, [x.aIndefinite]);

    await rejectReplays(c, '异租户公司旧新对照', ...candidateInputs('companyId', x.foreignCompany.id));
    await rejectReplays(c, '异租户类型旧新对照', ...candidateInputs('typeId', x.foreignType.id));
    for (const op of ['eq', 'ne'])
      await rejectReplays(
        c,
        '异租户混值',
        conditions(condition('companyId', op, x.a.id, x.foreignCompany.id)),
        conditions(condition('typeId', op, x.labor.id, x.foreignType.id)),
      );
    await rejectReplays(
      c,
      '来源分组无当前可见样本',
      linkage(link('signByType', x.foreignType.id)),
      linkage(link('signByTermType', 'none')),
      { ...conditions(condition('termType', 'eq', 'fixed')), ...linkage(link('signByTermType', 'indefinite')) },
    );

    await c.revoke(c.boardGrant);
    const before = await exportsLogged(c.userId);
    for (const path of outlets) await expectError(c, at(path), 403, 'FORBIDDEN');
    expect(await exportsLogged(c.userId)).toBe(before);

    await c.restoreBoard();
    await readAuthorized(c, positive, rows);
  }, 120_000);
});
