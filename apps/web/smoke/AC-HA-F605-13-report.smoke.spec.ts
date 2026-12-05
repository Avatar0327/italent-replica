import type { Page, Route } from '@playwright/test';
import { actionButton } from './action-button.js';
import { expect, seedDemoUser, snapshotFixture, tenant, test } from './fixtures.js';
import { movementPage, qualityPage, reportCatalog } from './hr-reports-fixtures.js';

const today = snapshotFixture.session.today;
const base = '/api/tenant/analytics';
const main = (page: Page) => page.locator('.shell-workspace');
const query = (page: Page) => actionButton(main(page), '查询');
const reasonName = '离职类型与原因';
const featureName = '离职人员属性';
const region = (page: Page, name: string) => main(page).getByRole('region', { name, exact: true });
const report = (kind: string, code: string, file = false) =>
  `**${base}/${kind}/reports/${code}${file ? '/export' : ''}?*`;
const movement = (code: string, file = false) => report('hr-movement', code, file);
const params = (route: Route) => new URL(route.request().url()).searchParams;
const deny = (route: Route) => route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN' } } });
const csv = (route: Route, name: string, text: string) =>
  route.fulfill({
    contentType: 'text/csv; charset=utf-8',
    headers: { 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' },
    body: '\ufeff' + text,
  });

function deferred() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { wait, release };
}

async function select(page: Page, field: string, option: string) {
  await main(page).getByRole('combobox', { name: field, exact: true }).press('ArrowDown');
  await page.locator('.ant-select-dropdown:visible').getByText(option, { exact: true }).click();
}

async function download(page: Page, tableName: string, name: string) {
  const file = page.waitForEvent('download');
  await actionButton(region(page, tableName), '下载').click();
  expect((await file).suggestedFilename()).toBe(name);
}

function outflow(p: URLSearchParams, permitted = true) {
  const groupBy = p.get('groupBy');
  const groups = {
    place: { table: 'places', key: '130000', label: '河北省' },
    level: { table: 'levels', key: 'synthetic', label: '合成职级' },
    sequence: { table: 'sequences', key: 'synthetic', label: '合成序列' },
  };
  const { table, key, label } = groupBy === 'place' || groupBy === 'level' ? groups[groupBy] : groups.sequence;
  return {
    ...movementPage('outflow', p),
    name: '员工流出统计',
    capabilities: permitted
      ? { employType: ['internal', 'intern', 'all'], recordStart: true, groupBy: ['sequence', 'level', 'place'] }
      : {},
    ...(groupBy && { groupBy }),
    ...Object.fromEntries(
      ['employType', 'recordStartFrom', 'recordStartTo'].flatMap((key) => (p.has(key) ? [[key, p.get(key)]] : [])),
    ),
    tables: [
      {
        key: 'reasons',
        name: reasonName,
        columns: [{ key: 'count', label: '人数' }],
        rows: [{ key: 'reason', label: '合成类型 / 合成原因', cells: { count: 1 } }],
        summary: { cells: { count: 1 } },
      },
      {
        key: table,
        name: featureName,
        columns: [{ key: 'total', label: '合计' }],
        rows: [{ key, label, cells: { total: 1 } }],
        summary: { cells: { total: 1 } },
      },
    ],
  };
}

test.beforeEach(async ({ page }) => {
  await seedDemoUser(page);
  await page.route('**/permission/me/snapshot', (route) =>
    route.fulfill({
      json: {
        ...snapshotFixture,
        apps: snapshotFixture.apps.map((app) =>
          app.app === 'staff'
            ? { ...app, entryObjects: ['TenantBase.HrMovementReport', 'TenantBase.HrStructureReport'] }
            : app,
        ),
      },
    }),
  );
  await page.route('**/hr-analysis/reports', (route) => route.fulfill({ json: reportCatalog() }));
});

async function verifyAppliedOutflow(page: Page, reads: URLSearchParams[], exports: URLSearchParams[]) {
  const feature = region(page, featureName);
  await expect(feature.getByRole('columnheader').first()).toHaveText('职务序列');
  await expect(main(page).getByRole('combobox', { name: '分组维度' }), '展示回执允许的分组').toBeEnabled();
  expect(reads[0]?.has('groupBy')).toBe(false);
  expect(reads[0]?.has('employType')).toBe(false);
  await select(page, '分组维度', '职级');
  await query(page).click();
  await expect(feature.getByRole('columnheader').first()).toHaveText('职级');
  await expect(feature.getByText('合成职级')).toBeVisible();
  await select(page, '分组维度', '工作地省份');
  await download(page, featureName, `hr-movement-outflow-levels-${today}.csv`);
  expect(exports.at(-1)?.get('groupBy')).toBe('level');
  await select(page, '雇佣关系', '实习生');
  await main(page).getByLabel('任职开始日期起').fill('2026-01-01');
  await query(page).click();
  await expect(main(page).getByText('请检查筛选条件和日期范围')).toBeVisible();
  expect(reads).toHaveLength(2);
  await main(page).getByLabel('任职开始日期止').fill('2026-03-01');
  await query(page).click();
  await expect(feature.getByRole('columnheader').first()).toHaveText('工作地省份');
  await expect(feature.getByText('河北省')).toBeVisible();
  const applied = Object.fromEntries(reads.at(-1)!);
  expect(applied).toMatchObject({
    employType: 'intern',
    groupBy: 'place',
    recordStartFrom: '2026-01-01',
    recordStartTo: '2026-03-01',
  });
  for (const [name, key] of [
    [reasonName, 'reasons'],
    [featureName, 'places'],
  ] as const) {
    await download(page, name, `hr-movement-outflow-${key}-${today}.csv`);
    expect(Object.fromEntries(exports.at(-1)!)).toEqual({ ...applied, table: key });
  }
}

test('AC-HA-F605-13 流出按成功结果逐表下载，草稿维度不改变文件，撤权丢弃迟到附件且不重放', async ({ page }) => {
  const delayed = deferred();
  const reads: URLSearchParams[] = [];
  const exports: URLSearchParams[] = [];
  const downloads: string[] = [];
  let snapshots = 0;
  let permitted = true;
  let pause = false;
  page.on('download', (file) => downloads.push(file.suggestedFilename()));
  page.on('request', (request) => {
    if (request.url().endsWith('/permission/me/snapshot')) snapshots += 1;
  });
  // 模拟文件传输已经进入浏览器，即使取消网络请求仍返回成功。
  await page.addInitScript(() => {
    const fetchFile = window.fetch;
    window.fetch = (input, init) =>
      fetchFile(input, String(input).includes('/outflow/export') ? { ...init, signal: undefined } : init);
  });
  await page.route(movement('outflow'), (route) => {
    const p = params(route);
    reads.push(p);
    if (!permitted && ['groupBy', 'recordStartFrom', 'employType'].some((key) => p.has(key))) return deny(route);
    return route.fulfill({ json: outflow(p, permitted) });
  });
  await page.route(movement('outflow', true), async (route) => {
    const p = params(route);
    exports.push(p);
    expect(route.request().headers()['x-tenant-id']).toBe(tenant);
    const table = p.get('table');
    if (table === 'places' && pause) await delayed.wait;
    else if (!permitted) return deny(route);
    return csv(route, `hr-movement-outflow-${table}-${today}.csv`, '合计,1\r\n');
  });
  await page.goto('/hr-movement-reports/outflow');
  await verifyAppliedOutflow(page, reads, exports);
  const feature = region(page, featureName);
  pause = true;
  try {
    await actionButton(feature, '下载').click();
    await expect.poll(() => exports.length).toBe(4);
    permitted = false;
    await actionButton(region(page, reasonName), '下载').click();
    await expect(main(page).getByText('无权导出该报表')).toBeVisible();
    await expect(main(page).getByRole('table')).toHaveCount(0);
    await expect(main(page).getByRole('combobox', { name: '分组维度' })).toHaveCount(0);
    await expect(main(page).getByRole('combobox', { name: '雇佣关系' })).toHaveCount(0);
    await expect(main(page).getByLabel('任职开始日期起')).toHaveCount(0);
    await expect(main(page).getByText('河北省')).toHaveCount(0);
    await expect(query(page)).toBeEnabled();
    expect(snapshots).toBe(2);
    expect(reads).toHaveLength(3);
    const arrived = page.waitForResponse(
      (response) => response.status() === 200 && response.url().includes('/outflow/export'),
    );
    delayed.release();
    await arrived;
    await query(page).click();
    await expect(feature.getByRole('columnheader').first()).toHaveText('职务序列');
    expect(reads.filter((p) => p.get('groupBy') === 'place')).toHaveLength(1);
    expect(exports).toHaveLength(5);
    expect(downloads).toHaveLength(3);
  } finally {
    delayed.release();
  }
});

test('AC-HA-F605-13 任职结构按服务端列序下载 CSV，撤权后查询移除旧动态列', async ({ page }) => {
  let permitted = true;
  const exports: URLSearchParams[] = [];
  await page.route(report('hr-structure', 'position'), (route) => {
    const body = qualityPage();
    const source = { key: 'source:合成推荐', label: '合成推荐' };
    const category = { key: 'category:synthetic', label: '合成类别' };
    const columns = permitted ? [...body.columns, source, category] : body.columns;
    const cells = permitted ? { ...body.rows[0]!.cells, [source.key]: 1, [category.key]: 0 } : body.rows[0]!.cells;
    return route.fulfill({
      json: {
        ...body,
        asOf: today,
        report: 'position',
        columns,
        rows: [{ ...body.rows[0]!, cells }],
        summary: { cells },
      },
    });
  });
  const fileName = `hr-structure-position-${today}.csv`;
  await page.route(report('hr-structure', 'position', true), (route) => {
    exports.push(params(route));
    return permitted ? csv(route, fileName, '一级组织,合计,男,合成推荐,合成类别\r\n') : deny(route);
  });
  await page.goto('/hr-structure-reports/position');
  await expect(main(page).locator('thead th')).toHaveText(['一级组织', '合计', '男', '合成推荐', '合成类别']);
  await expect(actionButton(main(page), '下载'), '任职结构应提供当前表 CSV').toBeEnabled();
  const saved = page.waitForEvent('download');
  await actionButton(main(page), '下载').click();
  expect((await saved).suggestedFilename()).toBe(fileName);
  expect(Object.fromEntries(exports[0]!)).toEqual({
    asOf: today,
    employType: 'internal',
    departmentIncludeChildren: 'true',
  });
  permitted = false;
  await actionButton(main(page), '下载').click();
  await expect(main(page).getByText('无权导出该报表')).toBeVisible();
  await expect(main(page).locator('thead th')).toHaveCount(0);
  await query(page).click();
  await expect(main(page).locator('thead th')).toHaveText(['一级组织', '合计', '男']);
  expect(exports).toHaveLength(2);
});
