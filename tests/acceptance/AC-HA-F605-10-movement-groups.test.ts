import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { bootstrapTenantAdmin } from '@italent/api';
import { HR_MOVEMENT_REPORT_OBJECT, MODULE_OBJECTS, PERSONNEL_OBJECT } from '@italent/domain';
import { pgErrorCode, useTestDb } from '@italent/testkit';
import { beforeAll, expect, it } from 'vitest';
import {
  MOVEMENT_BASE,
  MOVEMENT_TODAY,
  movementWorld,
  type MovementWorld,
  type ReportTable,
} from './AC-HA-13b-support.js';
import { exportLogs, newRows } from './AC-HA-F482-support.js';
import { parseCsv } from './AC-HA-roster-support.js';
import { addMember, BASE, createProfile, grant, makeGrantable, setObjectPermission } from './AC-PRM-support.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const acceptance = 'AC-HA-F605-10';
const source = MODULE_OBJECTS.employmentRecord.code;
const fields = ['placeRegionCode', 'levelId', 'effectiveDate', 'employType', 'place'];
const start = (date: string) => `recordStartFrom=${date}&recordStartTo=${date}`;
const root = `${MOVEMENT_BASE}/reports`;

async function reader(w: MovementWorld, orgId: string) {
  const adminRecord = await bootstrapTenantAdmin(w.db, { tenantId: w.tenantId, userId: w.who.user }, cmd());
  const api = tenantApi(w.db, { authorize: undefined, clock: () => new Date(`${MOVEMENT_TODAY}T01:00:00Z`) });
  const permission = {
    db: w.db,
    tenant: w.x.session.tenant,
    admin: w.x.session.user,
    api,
    adminRecord,
    asAdmin: w.who,
  };
  const user = await addMember(permission, 'f605-event-reader');
  const profile = await createProfile(permission, 'f605-event-reader');
  await makeGrantable(permission, [profile.id]);
  expect((await grant(permission, user.id, profile.id)).status).toBe(201);
  async function setFields(object: string, shown: readonly string[]) {
    const response = await setObjectPermission(
      permission,
      profile,
      {
        dataOperations: { create: false, update: false, delete: false },
        fields: shown.map((fieldCode) => ({ fieldCode, view: true, edit: false })),
        buttons: [],
      },
      object,
    );
    expect(response.status, await response.clone().text()).toBe(200);
  }
  const revisions = new Map<string, number>();
  async function save(route: string, body: unknown, key = route) {
    const response = await api.request('PUT', `${BASE}${route}`, {
      ...w.who,
      ifMatch: revisions.get(key) ?? 0,
      body,
    });
    expect(response.status, await response.clone().text()).toBe(200);
    revisions.set(key, ((await response.json()) as { revision: number }).revision);
  }
  const all = (object: string, seeAll: boolean) =>
    save(
      `/profiles/${profile.id}/data-scopes/TenantBase`,
      { targetKind: 'page', targetCode: `${object}.list`, seeAll },
      object,
    );
  await setFields(HR_MOVEMENT_REPORT_OBJECT, []);
  await setFields(source, fields);
  await setFields(PERSONNEL_OBJECT, ['nativeRegionCode', 'registAddress']);
  await save(`/scopes/${user.id}/TenantBase`, {
    kind: 'org_range',
    orgRanges: [{ orgId, includeDescendants: false }],
  });
  for (const object of [source, HR_MOVEMENT_REPORT_OBJECT]) {
    await save(`/scope-policies/TenantBase/${object}/page/${object}.list`, { rules: [{ dimension: 'management' }] });
    await all(object, true);
  }
  return {
    get: (route: string) => api.request('GET', route, { tenant: w.tenantId, user: user.id }),
    all,
    setFields,
    user,
  };
}

async function fixture() {
  const w = await movementWorld(database().db);
  const parent = await w.org('合成事件根部');
  const inside = await w.org('合成可见部门', parent);
  const outside = await w.org('合成范围外部门', parent);
  async function level(name: string, rank: number) {
    const id = randomUUID();
    await w.x.sqlRows(sql`INSERT INTO job_level_objects (id, tenant_id) VALUES (${id}, ${w.tenantId})`);
    await w.x
      .sqlRows(sql`INSERT INTO job_level_versions (tenant_id, object_id, version_no, code, name, start_date, level)
      VALUES (${w.tenantId}, ${id}, 1, ${'F605_' + rank}, ${name}, '2026-01-01', ${rank})`);
    return id;
  }
  const entryLevel = await level('合成入职级', 1);
  const exitLevel = await level('合成离职级', 2);
  const laterLevel = await level('合成重聘级', 3);
  const first = await w.hire('合成先入后出', '2026-01-01', inside, {
    levelId: entryLevel,
    sequenceId: w.S1.id,
    placeRegionCode: '440000',
  });
  async function adjust(employeeId: string, effectiveDate: string, changed: Record<string, unknown>) {
    return w.x.session.business(
      employeeId,
      {
        kind: 'org_adjustment',
        mode: 'direct',
        effectiveDate,
        fields: changed,
      },
      (await w.x.session.getEmployee(employeeId)).revision,
    );
  }
  await adjust(first.id, '2026-03-01', { levelId: exitLevel, placeRegionCode: '130000' });
  await w.leave(first.id, '2026-05-20', { type: w.T.vol, reason: w.R.dev });
  await w.x.session.business(
    first.id,
    {
      kind: 'rehire',
      mode: 'direct',
      effectiveDate: '2026-08-01',
      fields: { departmentId: outside.id, employType: 'internal', levelId: laterLevel, placeRegionCode: '110000' },
    },
    (await w.x.session.getEmployee(first.id)).revision,
  );

  // 底表非空，最新记录快照显式清空。两段都验，防止入职或离职 SQL 用 COALESCE。
  const blank = await w.x.session.employee('合成清空任职');
  const blankEntry = await w.x.session.business(
    blank.id,
    {
      kind: 'hire',
      mode: 'direct',
      effectiveDate: '2026-02-01',
      fields: { employType: 'internal', departmentId: inside.id, placeRegionCode: '110000' },
    },
    blank.revision,
  );
  const blankPredecessor = await adjust(blank.id, '2026-04-01', { placeRegionCode: '110000' });
  for (const record of [blankPredecessor, blankEntry]) {
    const response = await w.x.session.request('PATCH', `/records/${record.id}`, {
      ifMatch: record.revision,
      body: { fields: { placeRegionCode: null } },
    });
    expect(response.status, await response.clone().text()).toBe(200);
  }
  await w.leave(blank.id, '2026-06-20');

  const hidden = await w.hire('合成范围外员工', '2026-02-02', outside, { placeRegionCode: '310000' });
  await w.leave(hidden.id, '2026-07-20', { type: w.T.inv, reason: w.R.pay });
  return {
    w,
    parent,
    inside,
    first,
    blankPredecessor,
    entryLevel,
    exitLevel,
    laterLevel,
    ...(await reader(w, inside.id)),
  };
}

let x: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  x = await fixture();
});

function route(code: string, query = '', file = false) {
  const params = `asOf=${MOVEMENT_TODAY}&departmentId=${x.parent.id}`;
  return `${root}/${code}${file ? '/export' : ''}?${params}${query ? `&${query}` : ''}`;
}
function logs() {
  return exportLogs(x.w.db, x.w.tenantId, HR_MOVEMENT_REPORT_OBJECT);
}
async function report(code: string, query = '') {
  const response = await x.get(route(code, query));
  expect(response.status, `报表应应用查询参数 ${query}`).toBe(200);
  return (await response.json()) as {
    groupBy?: string;
    capabilities: { groupBy?: string[] };
    tables: ReportTable[];
  };
}
const totals = (table: ReportTable) => table.rows.map(({ key, label, cells }) => [key, label, cells.total]);
async function reject(code: string, query: string, file: boolean, status: number) {
  const response = await x.get(route(code, query, file));
  expect(response.status, `${code} ${query}${file ? ' 下载' : ''}`).toBe(status);
  expect(await response.json()).toMatchObject({
    error: { code: status === 403 ? 'FORBIDDEN' : status === 404 ? 'NOT_FOUND' : 'VALIDATION_FAILED' },
  });
  expect(response.headers.get('content-disposition')).toBeNull();
}
async function csv(code: string, query: string, suffix = '') {
  const response = await x.get(route(code, query, true));
  expect(response.status, `${code} 应下载当前已授权表格`).toBe(200);
  expect(response.headers.get('content-disposition')).toBe(
    `attachment; filename="hr-movement-${code}${suffix}-${MOVEMENT_TODAY}.csv"`,
  );
  expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8');
  expect(response.headers.get('cache-control')).toBe('no-store');
  const bytes = Buffer.from(await response.arrayBuffer());
  expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  return parseCsv(bytes.subarray(3).toString());
}
function csvRows(table: ReportTable, header: string) {
  // 夹具中的启用类型字典有两对重名，CSV 按 §7.1 区分第二列。
  const labels = table.columns.map(({ label }, index) =>
    table.columns.slice(0, index).some((column) => column.label === label) ? `${label}（2）` : label,
  );
  const cells = (row: Record<string, number | null>) => table.columns.map(({ key }) => String(row[key] ?? ''));
  return [
    [header, ...labels],
    ...table.rows.map(({ label, cells: row }) => [label, ...cells(row)]),
    ...(table.rows.length ? [['合计', ...cells(table.summary.cells)]] : []),
  ];
}

it(`${acceptance} 按事件快照切换序列、职级、省份，开始日期在年度去重前筛选`, async () => {
  const entry = start('2026-01-01');
  const exit = start('2026-03-01');
  const defaultInflow = await report('inflow');
  expect(defaultInflow).not.toHaveProperty('groupBy');
  expect(defaultInflow.capabilities?.groupBy).toEqual(['sequence', 'level', 'place']);
  const sequence = await report('inflow', `groupBy=sequence&${entry}`);
  expect(totals(sequence.tables[0]!)).toEqual([[x.w.S1.id, '技术序列', 1]]);
  expect((await report('outflow')).tables.map(({ key }) => key)).toEqual(['reasons', 'sequences']);
  const hires = await report('inflow', `groupBy=level&${entry}&employType=internal`);
  expect(hires.groupBy).toBe('level');
  expect(totals(hires.tables[0]!)).toEqual([[x.entryLevel, '合成入职级', 1]]);
  const leaves = await report('outflow', `groupBy=level&${exit}`);
  expect(leaves.tables.map(({ key }) => key)).toEqual(['reasons', 'levels']);
  expect(totals(leaves.tables[1]!)).toEqual([[x.exitLevel, '合成离职级', 1]]);
  expect(totals((await report('inflow', 'groupBy=level')).tables[0]!)).toContainEqual([x.laterLevel, '合成重聘级', 1]);

  expect(totals((await report('inflow', `groupBy=place&${entry}`)).tables[0]!)).toEqual([['440000', '广东省', 1]]);
  expect(totals((await report('inflow', `groupBy=place&${start('2026-02-01')}`)).tables[0]!)).toEqual([
    ['none', '未填', 1],
  ]);
  expect(totals((await report('outflow', 'groupBy=place')).tables[1]!)).toEqual([
    ['130000', '河北省', 1],
    ['310000', '上海市', 1],
    ['none', '未填', 1],
  ]);
  expect((await report('outflow', `groupBy=place&${start('2026-05-20')}`)).tables[1]?.summary.cells.total).toBe(0);
});

it(`${acceptance} 改当前档案籍贯后两种历史事件仍归原省，两个流出文件及流入文件逐格吻合`, async () => {
  const entry = `groupBy=place&${start('2026-01-01')}`;
  const exit = 'groupBy=place';
  const firstFile = await csv('inflow', entry);
  const before = [await report('inflow', entry), await report('outflow', exit)];
  expect(firstFile).toEqual(csvRows(before[0]!.tables[0]!, '工作地省份'));
  const profile = `/api/tenant/personnel/employees/${x.first.id}`;
  let response = await x.w.call('GET', profile);
  expect(response.status).toBe(200);
  const { revision } = (await response.json()) as { revision: number };
  response = await x.w.call('PATCH', profile, { ifMatch: revision, body: { nativeRegionCode: '110000' } });
  expect(response.status, await response.clone().text()).toBe(200);

  expect([await report('inflow', entry), await report('outflow', exit)]).toEqual(before);
  const audit = await logs();
  expect(await csv('inflow', entry)).toEqual(csvRows(before[0]!.tables[0]!, '工作地省份'));
  expect(await csv('outflow', `${exit}&table=reasons`, '-reasons')).toEqual(
    csvRows(before[1]!.tables[0]!, '离职类型 / 原因'),
  );
  expect(await csv('outflow', `${exit}&table=places`, '-places')).toEqual(csvRows(before[1]!.tables[1]!, '工作地省份'));
  const written = newRows(audit, await logs());
  expect(written.map(({ object_id }) => object_id).sort()).toEqual(['inflow', 'outflow', 'outflow']);
  for (const log of written)
    expect(log).toMatchObject({
      actor_user_id: x.user.id,
      result: 'succeeded',
      behavior: 'export',
      total_count: 1,
      attachment: null,
    });
  expect(new Set(written.filter((row) => row.object_id === 'outflow').map(({ summary }) => summary)).size).toBe(2);
  for (const value of [x.parent.id, x.first.id, '440000', '河北省', '2026-01-01']) {
    expect(JSON.stringify(written)).not.toContain(value);
  }
});

it(`${acceptance} 职级和默认序列可分别下载，空流出只写表头且记一条成功日志`, async () => {
  const level = 'groupBy=level';
  const levels = (await report('outflow', level)).tables[1]!;
  expect(await csv('outflow', `${level}&table=levels`, '-levels')).toEqual(csvRows(levels, '职级'));
  const sequences = (await report('outflow')).tables[1]!;
  expect(await csv('outflow', 'table=sequences', '-sequences')).toEqual(csvRows(sequences, '职务序列'));

  const empty = `groupBy=place&${start('2026-05-20')}`;
  const places = (await report('outflow', empty)).tables[1]!;
  expect(places.rows).toEqual([]);
  const audit = await logs();
  expect(await csv('outflow', `${empty}&table=places`, '-places')).toEqual(csvRows(places, '工作地省份'));
  expect(newRows(audit, await logs())).toHaveLength(1);
});

it(`${acceptance} 报表与任职范围各自裁剪，越权代表事件不计未填，且保留原因表的原候选`, async () => {
  await x.all(source, false);
  try {
    const flowIn = await report('inflow', 'groupBy=place');
    expect(totals(flowIn.tables[0]!)).toEqual([['none', '未填', 1]]);
    expect(flowIn.tables[0]?.summary.cells.total).toBe(1);
    const exit = await report('outflow', 'groupBy=place');
    expect(totals(exit.tables[1]!)).toEqual([
      ['130000', '河北省', 1],
      ['none', '未填', 1],
    ]);
    expect(exit.tables[1]?.summary.cells.total).toBe(2);
    expect(exit.tables[0]).toEqual((await report('outflow')).tables[0]);
    expect(exit.tables[0]?.summary.cells.count).toBe(3);
    expect(await csv('outflow', 'groupBy=place&table=places', '-places')).toEqual(
      csvRows(exit.tables[1]!, '工作地省份'),
    );
    expect(totals((await report('inflow', 'groupBy=place&employType=all')).tables[0]!)).toEqual([
      ['440000', '广东省', 1],
      ['none', '未填', 1],
    ]);

    await x.all(HR_MOVEMENT_REPORT_OBJECT, false);
    await x.all(source, true);
    const restricted = await report('outflow', 'groupBy=place');
    expect(restricted.tables[0]?.summary.cells.count).toBe(2);
    expect(restricted.tables[1]).toEqual(exit.tables[1]);
    expect(await csv('outflow', 'groupBy=place&table=reasons', '-reasons')).toEqual(
      csvRows(restricted.tables[0]!, '离职类型 / 原因'),
    );
  } finally {
    await x.all(source, true);
    await x.all(HR_MOVEMENT_REPORT_OBJECT, true);
  }
});

it(`${acceptance} 撤工作地省份或职级后重验已应用维度，其他字段授权与全范围不放行`, async () => {
  expect((await report('outflow', 'groupBy=place')).tables[1]?.rows).not.toHaveLength(0);
  const audit = await logs();
  try {
    await x.setFields(
      source,
      fields.filter((field) => field !== 'placeRegionCode'),
    );
    for (const code of ['inflow', 'outflow']) {
      expect((await report(code)).capabilities.groupBy).toEqual(['sequence', 'level']);
      await reject(code, 'groupBy=place', false, 403);
    }
    await reject('inflow', 'groupBy=place', true, 403);
    for (const table of ['places', 'reasons', 'sequences', 'unknown', '']) {
      await reject('outflow', `groupBy=place&table=${table}`, true, 403);
    }
    expect((await report('outflow')).tables.map(({ key }) => key)).toEqual(['reasons', 'sequences']);
    await x.setFields(
      source,
      fields.filter((field) => field !== 'levelId'),
    );
    expect((await report('outflow')).capabilities.groupBy).toEqual(['sequence', 'place']);
    await reject('outflow', 'groupBy=level', false, 403);
    await reject('outflow', 'groupBy=level&table=levels', true, 403);
    await x.setFields(source, []);
    expect((await report('outflow')).capabilities).not.toHaveProperty('groupBy');
    await reject('outflow', 'groupBy=place&table=places', true, 403);
    expect(await logs()).toEqual(audit);
  } finally {
    await x.setFields(source, fields);
  }
});

it(`${acceptance} 拒绝非法维度、表键和各出口不适用的参数，失败无附件和审计`, async () => {
  const audit = await logs();
  for (const query of [
    'groupBy=',
    'groupBy=city',
    'groupBy=place&groupBy=place',
    'placeRegionCode=440000',
    'nativeRegionCode=440000',
    'recordStartFrom=2026-01-01',
    'employType=external',
  ]) {
    for (const code of ['inflow', 'outflow']) {
      await reject(code, query, false, 400);
      await reject(code, query + (code === 'outflow' ? '&table=reasons' : ''), true, 400);
    }
  }
  for (const query of [
    '',
    'table=',
    'table=unknown',
    'table=places',
    'table=reasons&table=reasons',
    'groupBy=level&table=sequences',
    'groupBy=place&table=levels',
    'table=reasons&mode=data',
    'table=reasons&page=1',
  ]) {
    await reject('outflow', query, true, 400);
  }
  for (const [code, query, file] of [
    ['outflow', 'table=reasons', false],
    ['inflow', 'table=inflow', true],
    ['inflow', 'mode=data', true],
    ['flow', 'groupBy=level', false],
    ['monthly', 'groupBy=place&mode=data', true],
  ] as const)
    await reject(code, query, file, 400);
  await reject('unknown', '', true, 404);
  expect(await logs()).toEqual(audit);
});

it(`${acceptance} 市级和不存在编码无法写入离职前驱快照，合法 NULL 归组及合计保持`, async () => {
  const before = (await report('outflow')).tables[0];
  for (const code of ['440100', '999999']) {
    const attempt = withTenant(x.w.db, x.w.tenantId, (tx) =>
      tx.execute(sql`
      INSERT INTO employment_payload_versions
      SELECT (jsonb_populate_record(NULL::employment_payload_versions,
        to_jsonb(v) || jsonb_build_object('id', ${randomUUID()}::uuid, 'version_no', v.version_no + 1,
          'previous_version_id', v.id, 'place_region_code', ${code}::text))).*
      FROM employment_payload_versions v WHERE v.business_id=${x.blankPredecessor.id}
      ORDER BY v.version_no DESC LIMIT 1
    `),
    );
    await expect(attempt).rejects.toSatisfy((error: Error) => {
      const cause = error.cause as { constraint?: string; constraint_name?: string };
      return (
        pgErrorCode(error) === '23503' &&
        (cause.constraint ?? cause.constraint_name) === 'employment_payload_versions_place_region_fk'
      );
    });
  }
  const after = await report('outflow', 'groupBy=place');
  expect(after.tables[0]).toEqual(before);
  expect(totals(after.tables[1]!)).toEqual([
    ['130000', '河北省', 1],
    ['310000', '上海市', 1],
    ['none', '未填', 1],
  ]);
});
