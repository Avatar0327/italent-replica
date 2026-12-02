import { bootstrapTenantAdmin } from '@italent/api';
import { sql } from '@italent/db';
import { HR_MOVEMENT_REPORT_OBJECT, MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  MOVEMENT_BASE,
  MOVEMENT_TODAY,
  movementWorld,
  type MovementWorld,
  type ReportTable,
} from './AC-HA-13b-support.js';
import { downloadXlsx, expectModesEqual, exportLogs, newRows, stringsOf } from './AC-HA-F482-support.js';
import { parseCsv } from './AC-HA-roster-support.js';
import { addMember, BASE, createProfile, grant, makeGrantable, setObjectPermission } from './AC-PRM-support.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { formulaCells, valueAt, type Xlsx } from './support/xlsx-read.js';

const database = useTestDb();
const sourceObject = MODULE_OBJECTS.employmentRecord.code;
const fields = ['employmentSource', 'transferTypeCode', 'employType', 'effectiveDate'];
const base = `${MOVEMENT_BASE}/reports`;
const asOf = `asOf=${MOVEMENT_TODAY}`;
const firstSource = '=合成,"来源"';
const lastSource = '合成重聘来源';
const unknownType = 'synthetic_f605_unknown';
const path = (report: string, query: string, file = false) => `${base}/${report}${file ? '/export' : ''}?${query}`;
const dates = (from: string, to = from) => `recordStartFrom=${from}&recordStartTo=${to}`;

async function permissions(w: MovementWorld, visibleOrgId: string) {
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
  const user = await addMember(permission, 'f605-movement-reader');
  const profile = await createProfile(permission, 'f605-movement-reader');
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
  await setFields(HR_MOVEMENT_REPORT_OBJECT, []);
  await setFields(sourceObject, fields);

  const revisions = new Map<string, number>();
  async function saveScope(route: string, body: unknown, key = route) {
    const response = await api.request('PUT', `${BASE}${route}`, {
      ...w.who,
      ifMatch: revisions.get(key) ?? 0,
      body,
    });
    expect(response.status, await response.clone().text()).toBe(200);
    revisions.set(key, ((await response.json()) as { revision: number }).revision);
  }
  const setAll = (object: string, seeAll: boolean) =>
    saveScope(
      `/profiles/${profile.id}/data-scopes/TenantBase`,
      { targetKind: 'page', targetCode: `${object}.list`, seeAll },
      object,
    );
  await saveScope(`/scopes/${user.id}/TenantBase`, {
    kind: 'org_range',
    orgRanges: [{ orgId: visibleOrgId, includeDescendants: false }],
  });
  for (const object of [HR_MOVEMENT_REPORT_OBJECT, sourceObject]) {
    await saveScope(`/scope-policies/TenantBase/${object}/page/${object}.list`, {
      rules: [{ dimension: 'management' }],
    });
    await setAll(object, true);
  }
  return {
    get: (route: string) => api.request('GET', route, { tenant: w.tenantId, user: user.id }),
    setFields,
    setAll,
    user,
  };
}

async function setup() {
  const { db } = database();
  const w = await movementWorld(db);
  const parent = await w.org('合成根部');
  const left = await w.org('合成甲组', parent);
  const right = await w.org('合成乙组', parent);
  const outside = await w.org('合成其他部');
  const rehire = await w.hire('合成重聘', '2026-01-01', left, { employmentSource: firstSource });
  await w.transfer(rehire.id, '2026-02-01', left);
  const formId = 'TenantBase.CrossDepartmentTransferMultiFormView';
  await w.x.sqlRows(sql`INSERT INTO transfer_types(tenant_id,code,name,effective_date,enabled,display_order,form_id)
    VALUES(${w.tenantId},${unknownType},'合成停用类型','2026-01-01',true,12,${formId})`);
  const transfer = await w.x.session.request('POST', `/transfers/employees/${rehire.id}`, {
    ifMatch: (await w.x.session.getEmployee(rehire.id)).revision,
    body: {
      initiator: 'hr',
      transferTypeCode: unknownType,
      formId,
      mode: 'direct',
      effectiveDate: '2026-03-01',
      fields: { departmentId: right.id },
    },
  });
  expect(transfer.status, await transfer.clone().text()).toBeLessThan(300);
  await w.x.sqlRows(sql`UPDATE transfer_types SET enabled=false WHERE tenant_id=${w.tenantId} AND code=${unknownType}`);
  await w.leave(rehire.id, '2026-05-20');
  await w.x.session.business(
    rehire.id,
    {
      kind: 'rehire',
      mode: 'direct',
      effectiveDate: '2026-07-01',
      fields: { departmentId: right.id, employType: 'internal', employmentSource: lastSource },
    },
    (await w.x.session.getEmployee(rehire.id)).revision,
  );
  await w.leave(rehire.id, '2026-07-20');

  const intern = await w.hire('合成实习离职', '2026-04-01', left, { employType: 'intern' });
  await w.leave(intern.id, '2026-04-30');
  await w.hire('合成实习在岗', '2026-04-02', left, { employType: 'intern' });
  await w.hire('合成其他部人员', '2026-02-01', outside, { employmentSource: '合成范围外来源' });

  const access = await permissions(w, left.id);
  return { w, parent, left, right, outside, ...access };
}

type Fixture = Awaited<ReturnType<typeof setup>>;
let x: Fixture;
beforeAll(async () => {
  x = await setup();
});

function logs() {
  return exportLogs(x.w.db, x.w.tenantId, HR_MOVEMENT_REPORT_OBJECT);
}
const parent = () => `${asOf}&parentId=${x.parent.id}`;
const department = () => `${asOf}&departmentId=${x.parent.id}`;

async function report(code: string, query: string): Promise<ReportTable> {
  const response = await x.get(path(code, query));
  expect(response.status, await response.clone().text()).toBe(200);
  const body = (await response.json()) as { tables: ReportTable[] };
  return body.tables[0]!;
}

async function reject(route: string, status: number, code: string) {
  const response = await x.get(route);
  expect(response.status, route).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
  expect(response.headers.get('content-disposition')).toBeNull();
}

function column(table: ReportTable, prefix: string, label: string) {
  const col = table.columns.find((item) => item.key.startsWith(prefix) && item.label === label);
  expect(col, `必须有 ${label} 分项列`).toBeDefined();
  return col!.key;
}

const row = (table: ReportTable, key: string) => table.rows.find((item) => item.key === key)?.cells;

async function csv(query: string) {
  const response = await x.get(path('flow', query, true));
  expect(response.status, '年度下钻可下载 CSV').toBe(200);
  expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8');
  expect(response.headers.get('content-disposition')).toContain(`hr-movement-flow-${MOVEMENT_TODAY}.csv`);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(bytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
  return parseCsv(bytes.subarray(3).toString('utf8'));
}

describe('AC-HA-F605-09 年度、各月、各机构报表及下载', () => {
  it('按各自代表事件展开有权分项，复聘按年去重，月表按月累加', async () => {
    const annual = await report('flow', parent());
    const hires = column(annual, 'hireSource:', lastSource);
    const transfers = column(annual, 'transferType:', '名称不可用');
    expect(transfers).toContain(unknownType);
    expect(annual.columns.map(({ label }) => label)).not.toContain(firstSource);
    expect(annual.columns.map(({ label }) => label)).not.toContain('跨部门调动');
    expect(annual.rows.map(({ key }) => key).sort()).toEqual([x.left.id, x.right.id].sort());
    expect(row(annual, x.right.id)).toMatchObject({ hires: 1, transfers: 1, exits: 1, [hires]: 1, [transfers]: 1 });
    expect(annual.summary.cells).toMatchObject({ yearStart: 1, hires: 1, transfers: 1, exits: 2, yearEnd: 1 });

    const monthly = await report('monthly', department());
    expect(row(monthly, '2026-01')).toMatchObject({ hires: 1 });
    expect(row(monthly, '2026-04')).toMatchObject({ hires: 0, exits: 1 });
    expect(row(monthly, '2026-05')).toMatchObject({ exits: 1 });
    expect(row(monthly, '2026-07')).toMatchObject({ hires: 1, exits: 1 });
    expect(monthly.summary.cells).toMatchObject({ hires: 2, exits: 3 });
    expect(row(monthly, '2026-11')).toEqual({ opening: null, hires: null, exits: null, closing: null, rate: null });
  });

  it('开始日期过滤各事实的任职版本，在事件年度窗内先筛选再去重', async () => {
    const january = await report('flow', `${parent()}&${dates('2026-01-01')}`);
    const first = column(january, 'hireSource:', firstSource);
    expect(january.summary.cells).toMatchObject({
      yearStart: 1,
      yearEnd: 0,
      hires: 1,
      transfers: 0,
      exits: 0,
      [first]: 1,
    });
    expect(row(january, x.left.id)).toMatchObject({ [first]: 1 });
    const february = await report('flow', `${parent()}&${dates('2026-02-01')}`);
    const firstTransfer = column(february, 'transferType:', '跨部门调动');
    expect(february.summary.cells).toMatchObject({
      yearStart: 0,
      hires: 0,
      transfers: 1,
      exits: 0,
      [firstTransfer]: 1,
    });
    const march = await report('flow', `${parent()}&${dates('2026-03-01')}`);
    expect(march.summary.cells).toMatchObject({ hires: 0, transfers: 1, exits: 1, yearEnd: 0 });
    expect((await report('flow', `${parent()}&${dates('2026-05-20')}`)).summary.cells.exits).toBe(0);
    expect((await report('flow', `${parent()}&${dates('2026-04-02')}`)).summary.cells).toMatchObject({
      yearStart: 0,
      yearEnd: 1,
      hires: 0,
      exits: 0,
    });
  });

  it('下钻 CSV 与同一授权页面行列及合计一致，安全转义并只记固定审计摘要', async () => {
    const before = await logs();
    const query = `${parent()}&${dates('2026-01-01')}`;
    const annual = await report('flow', query);
    const rows = await csv(query);
    expect(rows[0]).toEqual([
      '组织',
      ...annual.columns.map(({ label }) => (label === firstSource ? `'${label}` : label)),
    ]);
    expect(rows.slice(1)).toEqual([
      ...annual.rows.map(({ label, cells }) => [label, ...annual.columns.map(({ key }) => String(cells[key] ?? ''))]),
      ['合计', ...annual.columns.map(({ key }) => String(annual.summary.cells[key] ?? ''))],
    ]);
    const written = newRows(before, await logs());
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      actor_user_id: x.user.id,
      object_id: 'flow',
      behavior: 'export',
      result: 'succeeded',
      total_count: 1,
      attachment: null,
    });
    for (const secret of [x.parent.id, firstSource, lastSource, '2026-01-01']) {
      expect(JSON.stringify(written)).not.toContain(secret);
    }
  });

  it('雇佣关系按各时点与事件版本过滤，保留两张 XLSX 的原文件名、数值与公式模式', async () => {
    const before = await logs();
    const query = `${department()}&employType=intern`;
    const flow = await report('flow', query);
    expect(flow.summary.cells).toMatchObject({ yearStart: 0, yearEnd: 1, hires: 0, transfers: 0, exits: 1 });
    const monthly = await report('monthly', query);
    expect(row(monthly, '2026-04')).toMatchObject({ opening: 1, hires: 0, exits: 1, closing: 2 });
    expect(row(monthly, '2026-05')).toMatchObject({ opening: 1, hires: 0, exits: 0, closing: 1 });
    const byOrg = await report('institution', `${query}&month=4`);
    expect(row(byOrg, x.parent.id)).toMatchObject({ opening: 1, hires: 0, exits: 1, closing: 2 });
    const internal = await report('institution', `${department()}&month=4&employType=internal`);
    expect(row(internal, x.parent.id)).toMatchObject({ opening: 1, hires: 0, exits: 0, closing: 1 });
    for (const [code, suffix, name, line, numbers] of [
      ['monthly', '', '各月入离职统计.xlsx', 6, [1, 0, 1, 2]],
      ['institution', '&month=4', '各机构入离职统计.xlsx', 4, [1, 0, 1, 2]],
    ] as const) {
      const files: Xlsx[] = [];
      for (const mode of ['data', 'formula'])
        files.push((await downloadXlsx(x.get, path(code, `${query}${suffix}&mode=${mode}`, true), name)).book);
      expectModesEqual(files[0]!, files[1]!);
      expect(formulaCells(files[0]!)).toEqual([]);
      expect(formulaCells(files[1]!).length).toBeGreaterThan(0);
      expect(['C', 'D', 'E', 'F'].map((key) => valueAt(files[0]!, `${key}${line}`))).toEqual(numbers);
      expect(stringsOf(files[0]!)).not.toContain('intern');
    }
    const written = newRows(before, await logs());
    expect(written).toHaveLength(4);
    for (const log of written) expect(log.attachment).toMatchObject({ filter: { employType: 'intern' } });
  });

  it.each([
    ['employmentSource', 'hireSource'],
    ['transferTypeCode', 'transferType'],
    ['employType', 'employType'],
    ['effectiveDate', 'recordStart'],
  ] as const)('单独撤销 %s 只关闭对应 B54 能力', async (revoked, capability) => {
    const before = await report('flow', parent());
    const granted = fields.filter((field) => field !== revoked);
    await x.setFields(sourceObject, granted);
    try {
      const response = await x.get(path('flow', parent()));
      expect(response.status, await response.clone().text()).toBe(200);
      const body = (await response.json()) as { capabilities: Record<string, unknown>; tables: ReportTable[] };
      const enabled = ['employType', 'hireSource', 'recordStart', 'transferType'];
      expect(Object.keys(body.capabilities).sort()).toEqual(enabled.filter((key) => key !== capability));
      const columns = before.columns.filter(({ key }) => !key.startsWith(`${capability}:`));
      const after = body.tables[0]!;
      expect(after.columns).toEqual(columns);
      expect(after.summary.cells).toEqual(
        Object.fromEntries(columns.map(({ key }) => [key, before.summary.cells[key]])),
      );
      expect((await csv(parent()))[0]).toEqual(['组织', ...columns.map(({ label }) => label)]);

      for (const [field, filter, totals] of [
        ['employType', 'employType=intern', { yearEnd: 1, hires: 0, exits: 1 }],
        ['effectiveDate', dates('2026-01-01'), { yearEnd: 0, hires: 1, exits: 0 }],
      ] as const) {
        const query = `${parent()}&${filter}`;
        if (field === revoked) {
          await reject(path('flow', query), 403, 'FORBIDDEN');
          await reject(path('flow', query, true), 403, 'FORBIDDEN');
        } else {
          expect((await report('flow', query)).summary.cells).toMatchObject(totals);
          await csv(query);
        }
      }
    } finally {
      await x.setFields(sourceObject, fields);
    }
  });

  it('撤字段权后旧分项消失，显式筛选被拒，省份与旧工作地点权均不替代', async () => {
    const before = await report('flow', parent());
    const auditBefore = await logs();
    await x.setFields(sourceObject, ['place', 'placeRegionCode']);
    try {
      const after = await report('flow', parent());
      expect(after.summary.cells).toEqual(
        Object.fromEntries(
          Object.entries(before.summary.cells).filter(
            ([key]) => !key.startsWith('hireSource:') && !key.startsWith('transferType:'),
          ),
        ),
      );
      expect(after.columns.some(({ key }) => /^(hireSource|transferType):/.test(key))).toBe(false);
      const cached = await x.get(path('flow', parent()));
      expect(await cached.json()).toMatchObject({ capabilities: {} });
      const downloadsBefore = await logs();
      const requests = [
        ['flow', `${parent()}&employType=all`, ''],
        ['flow', `${parent()}&${dates('2026-01-01')}`, ''],
        ['monthly', `${asOf}&employType=intern`, '&mode=data'],
        ['institution', `${asOf}&employType=internal&month=4`, '&mode=formula'],
      ] as const;
      for (const [code, query, mode] of requests) {
        await reject(path(code, query), 403, 'FORBIDDEN');
        await reject(path(code, query + mode, true), 403, 'FORBIDDEN');
      }
      expect(await logs()).toEqual(downloadsBefore);
      const file = await csv(parent());
      expect(file[0]).toEqual(['组织', ...after.columns.map(({ label }) => label)]);
      expect(JSON.stringify(file)).not.toContain(lastSource);
      expect(newRows(auditBefore, await logs())).toHaveLength(1);
    } finally {
      await x.setFields(sourceObject, fields);
    }
  });

  it('源范围不能提前替换代表事件，显式过滤先裁源范围，越权下钻只交付表头', async () => {
    await x.setAll(sourceObject, false);
    try {
      const annual = await report('flow', parent());
      expect(annual.summary.cells).toMatchObject({ hires: 1, transfers: 1, exits: 2 });
      const labels = annual.columns.map(({ label }) => label);
      for (const label of [firstSource, lastSource, '跨部门调动', '名称不可用']) expect(labels).not.toContain(label);
      const filtered = await report('flow', `${parent()}&employType=all`);
      const source = column(filtered, 'hireSource:', firstSource);
      const type = column(filtered, 'transferType:', '跨部门调动');
      expect(filtered.summary.cells).toMatchObject({ hires: 1, transfers: 1, exits: 1, [source]: 1, [type]: 1 });

      await x.setAll(HR_MOVEMENT_REPORT_OBJECT, false);
      const drill = `${asOf}&parentId=${x.outside.id.toUpperCase()}`;
      const outside = await report('flow', drill);
      expect(outside.rows).toEqual([]);
      expect(outside.summary.cells).toMatchObject({ hires: 0, transfers: 0, exits: 0, yearEnd: 0 });
      const before = await logs();
      expect(await csv(drill)).toEqual([['组织', ...outside.columns.map(({ label }) => label)]]);
      expect(newRows(before, await logs())).toHaveLength(1);
      expect((await report('flow', parent())).rows.map(({ key }) => key)).toEqual([x.left.id]);
    } finally {
      await x.setAll(HR_MOVEMENT_REPORT_OBJECT, true);
      await x.setAll(sourceObject, true);
    }
  });

  it('错误日期、枚举、重复或不适用参数、省份注入均返回 400，无附件或成功审计', async () => {
    const before = await logs();
    const cases = [
      ['flow', 'recordStartFrom=2026-01-01'],
      ['flow', 'recordStartTo=2026-01-01'],
      ['flow', dates('2026-01-02', '2026-01-01')],
      ['flow', dates('2026-02-30')],
      ['flow', 'employType=external'],
      ['flow', 'employType='],
      ['flow', 'employType=intern&employType=all'],
      ['flow', 'year=2026&year=2026'],
      ['flow', 'parentId=not-a-uuid'],
      ['flow', 'placeRegionCode=440000'],
      ['flow', 'nativeRegionCode=440000'],
      ['flow', 'groupBy=place'],
      ['monthly', dates('2026-01-01')],
      ['institution', 'placeRegionCode=440000'],
    ] as const;
    for (const [code, bad] of cases) {
      await reject(path(code, `${asOf}&${bad}`), 400, 'VALIDATION_FAILED');
      const mode = code === 'flow' ? '' : '&mode=data';
      await reject(path(code, `${asOf}&${bad}${mode}`, true), 400, 'VALIDATION_FAILED');
    }
    for (const bad of ['mode=data', 'page=1', 'asOf=2026-10-06']) {
      await reject(path('flow', `${asOf}&${bad}`, true), 400, 'VALIDATION_FAILED');
    }
    await reject(path('establishment', `${asOf}&employType=all`), 400, 'VALIDATION_FAILED');
    await reject(path('unknown', asOf, true), 404, 'NOT_FOUND');
    expect(await logs()).toEqual(before);
  });
});
