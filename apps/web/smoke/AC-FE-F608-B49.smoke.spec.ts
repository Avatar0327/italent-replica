import type { Page, Route } from '@playwright/test';
import { HR_STRUCTURE_COMPONENTS, HR_STRUCTURE_OBJECT } from '@italent/domain';
import { expect, seedDemoUser, snapshotFixture, test } from './fixtures.js';

const asOf = snapshotFixture.session.today;
const institution = '10000000-0000-4000-8000-000000000608';
const branch = '10000000-0000-4000-8000-000000000609';
const overview = /\/analytics\/hr-structure\?/;
const details = /\/analytics\/hr-structure\/components\/[\d.]+\?/;
const exportPath = /\/analytics\/hr-structure\/components\/[\d.]+\/export\?/;
const options = '**/employment/employment-types/options';
const card = (page: Page, n: string) =>
  page.getByRole('article', { name: HR_STRUCTURE_COMPONENTS.find(({ code }) => code === n)!.name, exact: true });
const queries = (route: Route) => new URL(route.request().url()).searchParams;
const request = (page: Page, path: RegExp) => page.waitForRequest(path).then((req) => new URL(req.url()).searchParams);
const field = (page: Page, name: string) => page.getByRole('combobox', { name, exact: true });
const query = (page: Page) => page.getByRole('button', { name: /^查\s*询$/ });
const png = (page: Page) => page.getByRole('button', { name: /下载.*PNG/i });
const point = (page: Page, code: string, label: string) =>
  card(page, code).getByRole('button', { name: new RegExp(label) });
const openDetails = (page: Page, code: string) =>
  card(page, code).getByRole('button', { name: '查看详情', exact: true });

function board(value = 6) {
  const points = [
    { key: institution, label: '合成机构甲', count: 2, ratio: 0.5, total: 4 },
    { key: branch, label: '合成机构乙', count: 1, ratio: 0.5, total: 2 },
    { key: '10000000-0000-4000-8000-000000000610', label: '合成零分子', count: 0, ratio: 0.0, total: 1 },
  ];
  return {
    asOf,
    hasDataPermission: true,
    components: HR_STRUCTURE_COMPONENTS.flatMap((component) => {
      if (!['6.01', '6.04', '6.07', '6.09', '6.11'].includes(component.code)) return [];
      const groups =
        component.code === '6.04' || component.code === '6.11'
          ? points
          : component.code === '6.07'
            ? [{ key: 'probation', label: '合成试用', count: 2 }]
            : null;
      return [{ ...component, groups, value: component.kind === 'unavailable' ? null : value }];
    }),
  };
}

function detailResponse() {
  return {
    ...HR_STRUCTURE_COMPONENTS.find(({ code }) => code === '6.11'),
    asOf,
    hasDataPermission: true,
    group: institution,
    page: 1,
    pageSize: 20,
    total: 1,
    items: [{ id: 'row', employeeId: 'synthetic-employee', organizationId: institution }],
  };
}

async function choose(page: Page, name: string, label: string) {
  await field(page, name).click();
  await page
    .locator('.ant-select-dropdown:visible:not([class*="-leave"])')
    .getByText(label, { exact: true })
    .click({ timeout: 5000 });
  await field(page, name).press('Escape');
}

function reject(route: Route) {
  return route.fulfill({
    status: 403,
    json: { error: { code: 'FORBIDDEN', message: '服务端示例失败值 synthetic-denied-value' } },
  });
}

test.beforeEach(async ({ page }) => {
  await seedDemoUser(page);
  await page.route('**/permission/me/snapshot', (route) =>
    route.fulfill({
      json: {
        ...snapshotFixture,
        apps: snapshotFixture.apps.map((app) =>
          app.app === 'staff' ? { ...app, entryObjects: [HR_STRUCTURE_OBJECT] } : app,
        ),
      },
    }),
  );
  await page.route('**/analytics/organization-candidates?*', (route) =>
    route.fulfill({
      json: {
        items: [
          { id: institution, name: '合成机构甲', parentId: null, enabled: true },
          { id: branch, name: '合成机构乙', parentId: institution, enabled: false },
        ],
      },
    }),
  );
  await page.route('**/job/sequences?*', reject);
  await page.route('**/employment/employment-forms', (route) => route.fulfill({ json: { items: [] } }));
  await page.route(options, (route) =>
    route.fulfill({ json: { items: ['合成人员甲', '合成人员乙'].map((name) => ({ name })) } }),
  );
  await page.route(overview, (route) => route.fulfill({ json: board() }));
  await page.route(details, (route) => route.fulfill({ json: detailResponse() }));
});

test('F608-06 图点键盘联动、同源追加与异源叠加，取消后恢复己方目标', async ({ page }) => {
  await page.goto('/hr-dashboard/structure');
  await expect(point(page, '6.04', '合成机构甲')).toBeVisible();
  const next = request(page, overview);
  await point(page, '6.04', '合成机构甲').press('Enter');
  await expect(page.getByRole('dialog'), '图点激活整板联动，明细只从独立入口打开').toHaveCount(0, { timeout: 1000 });
  expect((await next).get('linkage')).toBe(JSON.stringify([{ source: '6.04', points: [{ group: institution }] }]));
  await expect(point(page, '6.04', '合成机构甲')).toHaveAttribute('aria-pressed', 'true');
  await expect(card(page, '6.01').getByText(/联动.*合成机构甲/)).toBeVisible();
  await expect(card(page, '6.04').getByText(/联动.*合成机构甲/)).toHaveCount(0);
  await expect(point(page, '6.11', '合成零分子')).toHaveCount(0);
  await point(page, '6.04', '合成机构乙').press('Space');
  await expect(point(page, '6.04', '合成机构乙')).toHaveAttribute('aria-pressed', 'true');
  const overlay = request(page, overview);
  await point(page, '6.07', '合成试用').click();
  expect(JSON.parse((await overlay).get('linkage')!)).toEqual([
    { source: '6.04', points: [{ group: institution }, { group: branch }] },
    { source: '6.07', points: [{ group: 'probation' }] },
  ]);
  await page.getByRole('button', { name: /移除联动.*合成机构甲/ }).click();
  await expect(point(page, '6.04', '合成机构甲')).toHaveAttribute('aria-pressed', 'false');
  const clear = request(page, overview);
  await page.getByRole('button', { name: '清除联动' }).click();
  expect((await clear).has('linkage')).toBe(false);
});

test('F608-06 草稿与已应用隔离，A/D/CSV 同条件且 PNG 用当前成功结果', async ({ page }) => {
  await page.goto('/hr-dashboard/structure');
  await choose(page, '人员类别运算符', '不等于');
  await choose(page, '人员类别', '合成人员甲');
  await choose(page, '人员类别', '合成人员乙');
  const submitted = request(page, overview);
  await query(page).click();
  const conditions = JSON.stringify([{ field: 'employmentType', op: 'ne', values: ['合成人员甲', '合成人员乙'] }]);
  expect((await submitted).get('conditions')).toBe(conditions);
  await expect(page.getByText(/已应用筛选.*不等于.*合成人员甲.*合成人员乙/)).toBeVisible();
  await choose(page, '人员类别运算符', '为空');
  await point(page, '6.04', '合成机构甲').click();
  await expect(point(page, '6.04', '合成机构甲')).toHaveAttribute('aria-pressed', 'true');
  const selected = request(page, details);
  await openDetails(page, '6.11').click();
  const d = await selected;
  expect(d.get('conditions')).toBe(conditions);
  expect(d.get('linkage')).toBe(JSON.stringify([{ source: '6.04', points: [{ group: institution }] }]));
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByText('synthetic-employee')).toBeVisible();
  await page.route(exportPath, (route) =>
    route.fulfill({
      contentType: 'text/csv; charset=utf-8',
      headers: { 'Content-Disposition': 'attachment; filename="hr-structure-6.11.csv"' },
      body: '\ufeffid,employeeId,organizationId\r\nrow,synthetic-employee,organization',
    }),
  );
  const exported = request(page, exportPath);
  const file = page.waitForEvent('download');
  await drawer.getByRole('button', { name: '下载明细' }).click();
  d.delete('page');
  d.delete('pageSize');
  expect(Object.fromEntries(await exported)).toEqual(Object.fromEntries(d));
  expect((await file).suggestedFilename()).toMatch(/\.csv$/);
  await page.keyboard.press('Escape');
  const image = page.waitForEvent('download');
  await png(page).click();
  expect((await image).suggestedFilename()).toMatch(/\.png$/);
  const committed = request(page, overview);
  await query(page).click();
  const newQuery = await committed;
  expect(JSON.parse(newQuery.get('conditions')!)).toEqual([{ field: 'employmentType', op: 'is_empty' }]);
  expect(newQuery.has('linkage')).toBe(false);
});

test('F608-N 无权候选和超编码字节不提交，A 拒绝后旧标签、详情及 PNG 失效', async ({ page }) => {
  let count = 0;
  let refuse = false;
  const longNames = Array.from({ length: 4 }, (_, index) => `${index}${'测'.repeat(199)}`);
  await page.route(options, (route) => route.fulfill({ json: { items: longNames.map((name) => ({ name })) } }));
  await page.route(overview, (route) => {
    count++;
    return refuse && queries(route).has('linkage') ? reject(route) : route.fulfill({ json: board() });
  });
  await page.goto('/hr-dashboard/structure');
  await expect(field(page, '职位序列运算符')).toBeDisabled();
  await choose(page, '人员类别运算符', '等于');
  await expect(query(page)).toBeDisabled();
  for (const name of longNames) await choose(page, '人员类别', name);
  await expect(page.getByText('请缩小筛选范围后重试')).toBeVisible();
  await expect(query(page)).toBeDisabled();
  expect(count).toBe(1);
  await point(page, '6.04', '合成机构甲').click();
  await expect(point(page, '6.04', '合成机构甲')).toHaveAttribute('aria-pressed', 'true');
  await openDetails(page, '6.11').click();
  await expect(page.getByText('synthetic-employee')).toBeVisible();
  await page.keyboard.press('Escape');
  refuse = true;
  await point(page, '6.07', '合成试用').click();
  await expect(page.getByText('部分筛选条件不可用', { exact: true })).toBeVisible();
  await expect(page.getByRole('article')).toHaveCount(0);
  await expect(page.getByText(/synthetic-denied-value|合成机构甲/)).toHaveCount(0);
  await expect(png(page)).toBeDisabled();
  expect(count).toBe(3);
  await page.getByRole('button', { name: '清除条件并查询' }).click();
  await expect(card(page, '6.01')).toBeVisible();
  expect(count).toBe(4);
});
