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
const png = (page: Page) => page.locator('.page-heading').getByRole('button', { name: /^下\s*载$/ });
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

function detailResponse(route: Route) {
  return {
    ...HR_STRUCTURE_COMPONENTS.find(({ code }) => code === '6.11'),
    asOf,
    hasDataPermission: true,
    group: queries(route).get('group'),
    page: 1,
    pageSize: 20,
    total: 1,
    items: [{ id: 'row', employeeId: 'synthetic-employee', organizationId: institution }],
  };
}

async function choose(page: Page, name: string, label: string) {
  const control = field(page, name);
  await expect(control).toBeEnabled();
  await control.press('ArrowDown');
  await page
    .locator('.ant-select-dropdown:visible:not([class*="-leave"])')
    .locator('.ant-select-item-option-content')
    .filter({ hasText: new RegExp(`^${label}$`) })
    .click({ timeout: 5000 });
  if ((await control.getAttribute('aria-expanded')) === 'true') await control.press('Escape');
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
  await page.route(details, (route) => route.fulfill({ json: detailResponse(route) }));
});

test('F608-06 图点键盘联动、同源追加与异源叠加，取消后恢复己方目标', async ({ page }) => {
  await page.goto('/hr-dashboard/structure');
  await expect(point(page, '6.04', '合成机构甲')).toBeVisible();
  const next = request(page, overview);
  void next.catch(() => {});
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
  await page.addInitScript(() => {
    const serialize = XMLSerializer.prototype.serializeToString;
    XMLSerializer.prototype.serializeToString = function (node) {
      if (node instanceof Element && node.classList.contains('hr-board-png')) {
        const visible = node.cloneNode(true) as Element;
        for (const child of visible.querySelectorAll<HTMLElement>('[style]')) {
          if (child.style.visibility === 'hidden') child.remove();
        }
        Reflect.set(window, '__f608Capture', visible.textContent);
      }
      return serialize.call(this, node);
    };
  });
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
  await selected;
  const grouped = request(page, details);
  await choose(page, '分组', '合成机构甲');
  const d = await grouped;
  expect(d.get('group')).toBe(institution);
  expect(d.get('conditions')).toBe(conditions);
  expect(d.get('linkage')).toBe(JSON.stringify([{ source: '6.04', points: [{ group: institution }] }]));
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByText('synthetic-employee')).toBeVisible();
  await page.route(exportPath, (route) =>
    route.fulfill({
      contentType: 'text/csv; charset=utf-8',
      headers: { 'Content-Disposition': `attachment; filename="hr-structure-6.11-${asOf}.csv"` },
      body: '\ufeff明细行 ID,员工 ID,部门 ID\r\nrow,synthetic-employee,organization',
    }),
  );
  const exported = request(page, exportPath);
  const file = page.waitForEvent('download');
  await drawer.getByRole('button', { name: /^导\s*出$/ }).click();
  d.delete('page');
  d.delete('pageSize');
  expect(Object.fromEntries(await exported)).toEqual(Object.fromEntries(d));
  expect((await file).suggestedFilename()).toBe(`hr-structure-6.11-${asOf}.csv`);
  const image = page.waitForEvent('download', { timeout: 15000 });
  await png(page).dispatchEvent('click');
  expect((await image).suggestedFilename()).toMatch(/\.png$/);
  const captured = await page.evaluate(() => Reflect.get(window, '__f608Capture') as string);
  expect(captured).toContain('人员类别 不等于 合成人员甲、合成人员乙');
  expect(captured).toContain('联动 机构人数统计：合成机构甲');
  for (const excluded of ['为空', '清除联动', 'synthetic-employee', '查看详情']) {
    expect(captured).not.toContain(excluded);
  }
  await drawer.getByRole('button', { name: '关闭' }).click();
  await expect(drawer).toHaveCount(0);
  const committed = request(page, overview);
  await query(page).click();
  const newQuery = await committed;
  expect(JSON.parse(newQuery.get('conditions')!)).toEqual([{ field: 'employmentType', op: 'is_empty' }]);
  expect(newQuery.has('linkage')).toBe(false);
});

test('F608-N 无权候选和超编码字节不提交，A 拒绝后旧标签、详情及 PNG 失效', async ({ page }) => {
  let count = 0;
  let refuse = false;
  const downloads: string[] = [];
  page.on('download', (file) => downloads.push(file.suggestedFilename()));
  await page.addInitScript(() => {
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (callback, ...args) {
      Reflect.set(window, '__releaseF608Png', () => toBlob.call(this, callback, ...args));
    };
  });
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
  await png(page).click();
  await expect.poll(() => page.evaluate(() => typeof Reflect.get(window, '__releaseF608Png'))).toBe('function');
  refuse = true;
  await point(page, '6.07', '合成试用').click();
  await expect(page.getByText('部分筛选条件不可用', { exact: true })).toBeVisible();
  await expect(page.getByRole('article')).toHaveCount(0);
  await expect(page.getByText(/synthetic-denied-value|合成机构甲/)).toHaveCount(0);
  await expect(png(page)).toBeDisabled();
  await page.evaluate(() => Reflect.get(window, '__releaseF608Png')());
  await expect(page.getByText('正在生成图片')).toHaveCount(0);
  expect(downloads).toEqual([]);
  expect(count).toBe(3);
  await page.getByRole('button', { name: '清除条件并查询' }).click();
  await expect(card(page, '6.01')).toBeVisible();
  expect(count).toBe(4);
});

test('F608-N 切换筛选取消旧 CSV，E 撤权使同版概览、明细和 PNG 失效', async ({ page }) => {
  await page.addInitScript(() => {
    const fetch = window.fetch;
    window.fetch = async (path, options) => {
      const response = await fetch(path, options);
      if (String(path).includes('/export?') && response.ok) {
        const blob = response.blob.bind(response);
        response.blob = async () => {
          const file = await blob();
          await new Promise<void>((resolve) => Reflect.set(window, '__releaseF608Csv', resolve));
          return file;
        };
      }
      return response;
    };
  });
  const received: string[] = [];
  page.on('download', (file) => received.push(file.suggestedFilename()));
  await page.route(exportPath, (route) =>
    route.fulfill({ contentType: 'text/csv', body: '\ufeff明细行 ID\r\n旧版本' }),
  );
  await page.goto('/hr-dashboard/structure');
  await expect(card(page, '6.01')).toBeVisible();
  await openDetails(page, '6.11').click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.getByText('synthetic-employee')).toBeVisible();
  await drawer.getByRole('button', { name: /^导\s*出$/ }).click();
  await expect.poll(() => page.evaluate(() => typeof Reflect.get(window, '__releaseF608Csv'))).toBe('function');
  await page.locator('.hr-dashboard-filters form').evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect(drawer).toHaveCount(0);
  await page.evaluate(() => Reflect.get(window, '__releaseF608Csv')());
  await expect(card(page, '6.01')).toBeVisible();
  expect(received).toEqual([]);

  await point(page, '6.11', '合成机构甲').click();
  await expect(point(page, '6.11', '合成机构甲')).toHaveAttribute('aria-pressed', 'true');
  await page.route(exportPath, reject);
  await openDetails(page, '6.11').click();
  await expect(drawer.getByText('synthetic-employee')).toBeVisible();
  await drawer.getByRole('button', { name: /^导\s*出$/ }).click();
  await expect(page.getByText('部分筛选条件不可用', { exact: true })).toBeVisible();
  await expect(drawer).toHaveCount(0);
  await expect(page.getByRole('article')).toHaveCount(0);
  await expect(png(page)).toBeDisabled();
  expect(received).toEqual([]);
});
