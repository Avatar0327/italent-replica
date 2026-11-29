import { readFileSync } from 'node:fs';
import type { Locator, Page, Route } from '@playwright/test';
import {
  CONTRACT_BOARD_COMPONENTS,
  CONTRACT_BOARD_OBJECT,
  HR_DASHBOARD_INDICATORS,
  HR_DASHBOARD_OBJECT,
  HR_MOVEMENT_COMPONENTS,
  HR_MOVEMENT_OBJECT,
  HR_PROCESS_COMPONENTS,
  HR_PROCESS_DASHBOARD_OBJECT,
  HR_STRUCTURE_COMPONENTS,
  HR_STRUCTURE_OBJECT,
  movementMonths,
} from '@italent/domain';
import { expect, seedDemoUser, snapshotFixture, test } from './fixtures.js';

const prefix = 'ZZ_FER2F_S6_';
const today = snapshotFixture.session.today;
const dept = '10000000-0000-4000-8000-000000000061';
const draftDept = '10000000-0000-4000-8000-000000000062';
const otherTenant = '10000000-0000-4000-8000-000000000093';
const paths = {
  management: /\/analytics\/hr-dashboard(?:\?|$)/,
  structure: /\/analytics\/hr-structure(?:\?|$)/,
  movement: /\/analytics\/hr-movement(?:\?|$)/,
  movementDetail: /\/analytics\/hr-movement\/components\//,
  process: /\/analytics\/hr-process-dashboard(?:\?|$)/,
  processList: /\/analytics\/hr-process-dashboard\/components\//,
  contract: /\/analytics\/contract-board(?:\?|$)/,
};
const allObjects = [
  HR_DASHBOARD_OBJECT,
  HR_STRUCTURE_OBJECT,
  HR_MOVEMENT_OBJECT,
  HR_PROCESS_DASHBOARD_OBJECT,
  CONTRACT_BOARD_OBJECT,
];

function snapshot(page: Page, tenantId = snapshotFixture.session.tenantId) {
  return page.route('**/permission/me/snapshot', (route) =>
    route.fulfill({
      json: {
        ...snapshotFixture,
        session: { ...snapshotFixture.session, tenantId, tenantName: `${prefix}${tenantId}` },
        apps: snapshotFixture.apps.map((app) => (app.app === 'staff' ? { ...app, entryObjects: allObjects } : app)),
      },
    }),
  );
}

const management = (hasDataPermission = true) => ({
  asOf: today,
  hasDataPermission,
  indicators: HR_DASHBOARD_INDICATORS.map((indicator) => ({ ...indicator, value: hasDataPermission ? 3 : 0 })),
});

const structure = () => ({
  asOf: today,
  hasDataPermission: true,
  components: HR_STRUCTURE_COMPONENTS.map((component) => {
    if (component.kind === 'unavailable') return { ...component, value: null, groups: null };
    if (component.kind === 'average') return { ...component, value: 36.5, count: 3, groups: null };
    const item = { key: '甲', label: `${prefix}分组`, count: 3 };
    if (component.code === '6.11') return { ...component, value: 3, groups: [{ ...item, total: 4, ratio: 0.75 }] };
    return { ...component, value: 3, groups: component.kind === 'groups' ? [item] : null };
  }),
});

// 编制表（3.1.36）按 rows 行生成；月份序列与普通分组各一种形态。
function movementGroups(item: (typeof HR_MOVEMENT_COMPONENTS)[number], count: number, tag: string, rows: number) {
  if (item.code === '3.1.36')
    return Array.from({ length: rows }, (_, index) => ({
      key: `10000000-0000-4000-8010-${String(index).padStart(12, '0')}`,
      orgId: null,
      label: `${prefix}${tag}编制${index}`,
      localCapacity: index,
      inclusiveCapacity: index * 2,
      count: index,
      pendingIn: 0,
      pendingOut: 0,
      vacancy: index,
      executionRate: 0.5,
    }));
  if (item.kind === 'series') return movementMonths(today)!.map(({ key }) => ({ key, label: key, count }));
  return [{ key: '["leave"]', label: `${prefix}项`, count, parent: null }];
}

// 真实零值：有数据权限但各组件为 0，仍可保存（§5.2 第 5 条）。
function movement(count = 3, tag = '', rows = 20) {
  return {
    asOf: today,
    hasDataPermission: true,
    components: HR_MOVEMENT_COMPONENTS.map((item) => ({
      ...item,
      value: item.kind === 'series' || item.kind === 'table' ? null : count,
      groups: movementGroups(item, count, tag, rows),
    })),
  };
}

function movementDetail(route: Route) {
  const url = new URL(route.request().url());
  return route.fulfill({
    json: {
      ...HR_MOVEMENT_COMPONENTS.find((item) => url.pathname.endsWith(`/${item.code}`)),
      asOf: url.searchParams.get('asOf'),
      hasDataPermission: true,
      group: url.searchParams.get('group'),
      total: 1,
      page: 1,
      pageSize: 20,
      items: [{ id: `${prefix}row`, employeeId: `${prefix}row`, organizationId: dept }],
    },
  });
}

const processBoard = () => ({
  asOf: today,
  from: '2026-09-14',
  to: today,
  hasDataPermission: true,
  components: HR_PROCESS_COMPONENTS.map((item) => ({
    ...item,
    total: 3,
    hits: null,
    rate: null,
    average: null,
    groups: [],
  })),
});

function processList(route: Route) {
  const url = new URL(route.request().url());
  return route.fulfill({
    json: {
      ...HR_PROCESS_COMPONENTS.find((item) => item.code === 'inFlightList'),
      asOf: today,
      from: url.searchParams.get('from'),
      to: url.searchParams.get('to'),
      hasDataPermission: true,
      total: 20,
      page: 1,
      pageSize: 20,
      items: Array.from({ length: 20 }, (_, index) => ({
        id: `${prefix}id_${index}`,
        instanceId: `${prefix}instance_${index}`,
        title: `${prefix}实例_${index}`,
        category: 'transfer',
        currentNode: `${prefix}节点`,
        currentApproverUserId: null,
        approverStatus: 'left',
        departmentId: null,
        directManagerId: null,
        initiatorUserId: null,
        startedAt: '2026-09-19T17:12:00.000Z',
        arrivedAt: null,
        businessDate: '2026-09-21',
        abnormalTypes: ['expired'],
        waitBucket: 'gt7',
        approvedCount: 0,
      })),
    },
  });
}

const contract = () => ({
  asOf: today,
  hasDataPermission: true,
  components: CONTRACT_BOARD_COMPONENTS.map((component) => ({
    ...component,
    value: 3,
    groups: component.kind === 'groups' ? [{ key: 'fixed', label: '固定期限', count: 3, ratio: 1 }] : null,
  })),
});

const download = (page: Page) => page.getByRole('button', { name: /^下\s*载$/ });
const root = (page: Page) => page.locator('.hr-board-png');
const query = (page: Page) => page.getByRole('button', { name: /^查\s*询$/ });
const tab = (page: Page, name: string) =>
  page.getByRole('navigation', { name: '人事看板' }).getByRole('link', { name, exact: true });
const article = (page: Page, name: string) => page.getByRole('article', { name, exact: true });

async function choose(page: Page, field: string, label: string) {
  const control = page.getByRole('combobox', { name: field, exact: true });
  await expect(control).toBeEnabled();
  await control.press('ArrowDown');
  await page
    .locator('.ant-select-dropdown:visible:not([class*="-leave"])')
    .locator('.ant-select-tree-title, .ant-select-item-option-content')
    .getByText(label, { exact: true })
    .click({ timeout: 8000 });
}

/** 点击下载并解码实际 PNG：校验签名与 IHDR 宽高；捕获期间记录所有网络请求。 */
async function savePng(page: Page, click: (button: Locator) => Promise<void> = (button) => button.click()) {
  const requests: string[] = [];
  const record = (request: { url(): string }) => requests.push(request.url());
  await expect(download(page)).toBeEnabled();
  const rect = await root(page).evaluate((node) => {
    const box = node.getBoundingClientRect();
    return { width: Math.ceil(box.width), height: Math.ceil(box.height) };
  });
  page.on('request', record);
  const saved = page.waitForEvent('download');
  await click(download(page));
  const file = await saved;
  page.off('request', record);
  const bytes = readFileSync((await file.path())!);
  expect(bytes.subarray(1, 4).toString('latin1'), '下载内容是 PNG').toBe('PNG');
  return {
    name: file.suggestedFilename(),
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    base64: bytes.toString('base64'),
    rect,
    requests,
  };
}
type Png = Awaited<ReturnType<typeof savePng>>;

/** 在浏览器内解码两张 PNG，把 part 与 full 中 offset 处同尺寸区域比较（±1px 取最优）。 */
function pixelDiff(page: Page, full: string, part: string, offset: { x: number; y: number }, skipRight = 0) {
  return page.evaluate(
    async ({ full, part, offset, skipRight }) => {
      const load = async (data: string) => {
        const image = new Image();
        image.src = `data:image/png;base64,${data}`;
        await image.decode();
        return image;
      };
      const [whole, piece] = await Promise.all([load(full), load(part)]);
      const width = piece.naturalWidth - skipRight;
      const height = piece.naturalHeight;
      const pixels = (image: HTMLImageElement, x: number, y: number) => {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d')!;
        context.drawImage(image, x, y, width, height, 0, 0, width, height);
        return context.getImageData(0, 0, width, height).data;
      };
      const expected = pixels(piece, 0, 0);
      let best = { mean: Infinity, ratio: 1 };
      for (const dy of [-1, 0, 1])
        for (const dx of [-1, 0, 1]) {
          const actual = pixels(whole, offset.x + dx, offset.y + dy);
          let sum = 0;
          let bad = 0;
          for (let index = 0; index < actual.length; index += 4) {
            const delta =
              Math.abs(actual[index]! - expected[index]!) +
              Math.abs(actual[index + 1]! - expected[index + 1]!) +
              Math.abs(actual[index + 2]! - expected[index + 2]!);
            sum += delta;
            if (delta > 120) bad += 1;
          }
          const mean = sum / (actual.length * 0.75);
          if (mean < best.mean) best = { mean, ratio: bad / (actual.length / 4) };
        }
      return best;
    },
    { full, part, offset, skipRight },
  );
}

/**
 * 把 PNG 中某元素所在区域与该元素的屏幕截图比较，返回平均通道差与明显不同像素比例。
 * 截图前隐藏捕获根外的固定层（顶栏），元素与根的位置在截图后同一时刻读取。
 */
async function diff(page: Page, png: Png, target: Locator, skipRight = 0) {
  await page.evaluate(() => {
    for (const node of document.querySelectorAll<HTMLElement>('body *'))
      if (/fixed|sticky/.test(getComputedStyle(node).position) && !node.closest('.hr-board-png'))
        node.style.visibility = 'hidden';
  });
  const shot = (await target.screenshot()).toString('base64');
  const offset = await target.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const frame = document.querySelector('.hr-board-png')!.getBoundingClientRect();
    return { x: Math.round(box.x - frame.x), y: Math.round(box.y - frame.y) };
  });
  return pixelDiff(page, png.base64, shot, offset, skipRight);
}

async function same(page: Page, png: Png, target: Locator, message: string, skipRight = 0) {
  await expect(target).toBeVisible();
  const result = await diff(page, png, target, skipRight);
  expect(result.mean, `${message}：平均通道差`).toBeLessThan(2.5);
  expect(result.ratio, `${message}：明显不同像素比例`).toBeLessThan(0.03);
}

/** PNG 中某元素所在区域是否为单一底色（不入图节点只留同尺寸空位）。 */
async function blank(page: Page, png: Png, target: Locator) {
  const box = await target.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    const frame = document.querySelector('.hr-board-png')!.getBoundingClientRect();
    return { x: rect.x - frame.x, y: rect.y - frame.y, width: rect.width, height: rect.height };
  });
  return page.evaluate(
    async ({ full, box }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${full}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      const data = context.getImageData(box.x + 2, box.y + 2, box.width - 4, box.height - 4).data;
      let spread = 0;
      for (let index = 0; index < data.length; index += 4)
        for (let channel = 0; channel < 3; channel += 1)
          spread = Math.max(spread, Math.abs(data[index + channel]! - data[channel]!));
      return spread;
    },
    { full: png.base64, box },
  );
}

/** 截住 canvas.toBlob：hold 挂起直到放行，null 模拟浏览器生成失败，empty 模拟空 Blob。 */
async function controlBlob(page: Page) {
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.toBlob;
    const state = { mode: 'pass', held: false, release: () => {} };
    Object.assign(window, { __png: state });
    HTMLCanvasElement.prototype.toBlob = function (this: HTMLCanvasElement, callback, ...rest) {
      if (state.mode === 'null') return void setTimeout(() => callback(null));
      if (state.mode === 'empty') return void setTimeout(() => callback(new Blob([], { type: 'image/png' })));
      if (state.mode !== 'hold') return original.call(this, callback, ...rest);
      state.held = true;
      state.release = () => {
        state.held = false;
        original.call(this, callback, ...rest);
      };
    };
  });
  const mode = (value: string) =>
    page.evaluate((next) => {
      Reflect.get(window, '__png').mode = next;
    }, value);
  return {
    mode,
    held: () => page.waitForFunction(() => Reflect.get(window, '__png').held === true),
    release: () => page.evaluate(() => Reflect.get(window, '__png').release()),
  };
}

function countDownloads(page: Page) {
  const seen: string[] = [];
  page.on('download', (file) => seen.push(file.suggestedFilename()));
  return seen;
}

test.use({ timezoneId: 'America/New_York' });

test.beforeEach(async ({ page }) => {
  await seedDemoUser(page);
  await snapshot(page);
  await page.route('**/analytics/organization-candidates?*', (route) =>
    route.fulfill({
      json: {
        items: [
          { id: dept, name: `${prefix}部门`, parentId: null, enabled: true },
          { id: draftDept, name: `${prefix}草稿部门`, parentId: null, enabled: true },
        ],
      },
    }),
  );
  await page.route('**/job/sequences?*', (route) =>
    route.fulfill({ json: { page: 1, pageSize: 200, hasDataPermission: true, items: [] } }),
  );
  await page.route('**/employment/employment-forms', (route) => route.fulfill({ json: { items: [] } }));
  await page.route('**/employment/employment-types/options', (route) => route.fulfill({ json: { items: [] } }));
  await page.route('**/contracts/master-data/*?*', (route) => route.fulfill({ json: { items: [] } }));
  await page.route(paths.management, (route) => route.fulfill({ json: management() }));
  await page.route(paths.structure, (route) => route.fulfill({ json: structure() }));
  await page.route(paths.movement, (route) => route.fulfill({ json: movement() }));
  await page.route(paths.movementDetail, movementDetail);
  await page.route(paths.process, (route) => route.fulfill({ json: processBoard() }));
  await page.route(paths.processList, processList);
  await page.route(paths.contract, (route) => route.fulfill({ json: contract() }));
});

test('AC-FE-R2f-10 五块看板标题栏下载，文件名取租户时区，PNG 宽高等于捕获根且捕获不发请求', async ({ page }) => {
  // 浏览器在纽约、租户在上海：2026-11-27 16:30:05Z 应落成上海时间 20261128003005。
  await page.clock.setFixedTime(new Date('2026-11-27T16:30:05.000Z'));
  const boards = [
    { path: '/hr-dashboard/management', heading: '人事管理看板', file: '人事管理看板' },
    { path: '/hr-dashboard/structure', heading: '人员结构分析', file: '人员结构分析' },
    { path: '/hr-dashboard/movement', heading: '人员流动分析', file: '人员流动分析' },
    { path: '/hr-dashboard/process', heading: '人事流程看板', file: '人事流程看板' },
    { path: '/hr-contract-board', heading: '合同情况', file: '合同变动｜签署情况统计' },
  ];
  for (const board of boards) {
    await page.goto(board.path);
    const title = page.getByRole('heading', { name: board.heading, exact: true, level: 1 });
    const heading = page.locator('.page-heading').filter({ has: title });
    await expect(heading.getByRole('button', { name: /^下\s*载$/ }), `${board.heading} 标题栏有下载`).toBeVisible();
    const png = await savePng(page);
    expect(png.name).toBe(`${board.file}-20261128003005.png`);
    expect([png.width, png.height], `${board.heading} PNG 宽高`).toEqual([png.rect.width, png.rect.height]);
    expect(png.requests, `${board.heading} 捕获不发请求`).toEqual([]);
    await same(page, png, title, `${board.heading} 标题`);
  }
});

test('AC-FE-R2f-10 B50 已应用筛选入图、脏草稿与抽屉不入图，编制表滚动后只截视口可见行', async ({ page }) => {
  await page.goto('/hr-dashboard/movement');
  await choose(page, '部门', `${prefix}部门`);
  await query(page).click();
  const echo = page.locator('.page-filters > p');
  await expect(echo).toContainText(`${prefix}部门`);
  await choose(page, '部门', `${prefix}草稿部门`);
  await page.keyboard.press('Escape');
  const table = article(page, '编制统计表');
  await expect(table.getByText(`${prefix}编制0`, { exact: true })).toBeVisible();
  const body = table.locator('.ant-table-body');
  await body.evaluate((node) => (node.scrollTop = 200));
  const png = await savePng(page);
  expect([png.width, png.height]).toEqual([png.rect.width, png.rect.height]);
  expect(png.requests).toEqual([]);

  const first = page.locator('.hr-structure-grid > article').first();
  await same(page, png, echo, '已应用筛选回显');
  await same(page, png, page.locator('.hr-dashboard-date'), '统计日期');
  await same(page, png, first.locator('h2'), '首个组件');
  await same(page, png, table.locator('h2'), '末个组件');
  await same(page, png, table.locator('.ant-table-header'), '编制表表头');
  await same(page, png, body, '编制表视口可见行', 20);
  const editor = page.locator('.page-filters > .ant-space');
  await expect(editor).toContainText(`${prefix}草稿部门`);
  expect(await blank(page, png, editor), '筛选编辑区（含脏草稿）在图中只留空位').toBeLessThanOrEqual(2);
  const details = first.getByRole('button', { name: '查看详情', exact: true });
  expect(await blank(page, png, details), '查看详情不入图').toBeLessThanOrEqual(2);

  // 抽屉打开时生成：抽屉在捕获根外，图像与关闭时同一（抽屉遮住标题栏，用 DOM 事件触发下载）。
  await details.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  const drawn = await savePng(page, (button) => button.dispatchEvent('click'));
  expect([drawn.width, drawn.height], '抽屉打开时宽高不变').toEqual([png.width, png.height]);
  const drawer = await pixelDiff(page, png.base64, drawn.base64, { x: 0, y: 0 });
  expect(drawer.mean, '抽屉打开时图像不含抽屉').toBeLessThan(1);
});

test('AC-FE-R2f-10 窄布局下 B51 四分区同图并覆盖首屏以下，7.2.05 滚动后只截可见行', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto('/hr-dashboard/process');
  const listName = HR_PROCESS_COMPONENTS.find((item) => item.code === 'inFlightList')!.name;
  const list = article(page, listName);
  await expect(list.getByText(`${prefix}实例_0`, { exact: true })).toBeVisible();
  const body = list.locator('.ant-table-body');
  await body.evaluate((node) => (node.scrollTop = 250));
  const png = await savePng(page);
  expect([png.width, png.height]).toEqual([png.rect.width, png.rect.height]);
  expect(png.width, '窄布局按当前内容栏宽度').toBeLessThan(1024);
  expect(png.height, '整板纵向全长，超过一屏').toBeGreaterThan(720 * 2);
  expect(png.requests).toEqual([]);
  const sections = page.locator('.hr-process-section');
  await expect(sections).toHaveCount(4);
  for (let index = 0; index < 4; index += 1)
    await same(page, png, sections.nth(index).locator('h2'), `第 ${index + 1} 分区标题`);
  await same(page, png, sections.nth(3).locator('article').last().locator('h3'), '末个组件');
  await same(page, png, body, '7.2.05 视口可见行', 20);
});

// 占位式（经典）滚动条：无头 Chromium 默认带 --hide-scrollbars，去掉后再配自定义滚动条样式，两轴各占 14px。
const classic = test.extend({ launchOptions: [{ ignoreDefaultArgs: ['--hide-scrollbars'] }, { scope: 'worker' }] });

/** 按客户区边界在 PNG 上取条带，返回条带内命中的单元格标记（行、列下标）。 */
function markersIn(page: Page, png: Png, strip: { x: number; y: number; width: number; height: number }) {
  return page.evaluate(
    async ({ full, strip }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${full}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      const data = context.getImageData(strip.x, strip.y, strip.width, strip.height).data;
      const rows = new Set<number>();
      const columns = new Set<number>();
      for (let index = 0; index < data.length; index += 4) {
        const [red, green, blue] = [data[index]!, data[index + 1]!, data[index + 2]!];
        // 标记色 rgb(200 - 8r, 40 + 12c, 91)：蓝通道固定，红绿通道可逆推出行列。
        const [row, column] = [(200 - red) / 8, (green - 40) / 12];
        if (blue !== 91 || !Number.isInteger(row) || !Number.isInteger(column) || row < 0 || column < 0) continue;
        rows.add(row);
        columns.add(column);
      }
      return { rows: [...rows].sort((a, b) => a - b), columns: [...columns].sort((a, b) => a - b) };
    },
    { full: png.base64, strip },
  );
}

classic('AC-FE-R2f-10 占位式滚动条下 7.2.05 横纵滚动，PNG 按原表体客户区裁切，不含视口外行列', async ({ page }) => {
  await page.addInitScript(() => {
    document.addEventListener('readystatechange', () => {
      if (document.readyState !== 'interactive') return;
      const style = document.createElement('style');
      // antd 表体设了 scrollbar-color，Chromium 遇到它会忽略 ::-webkit-scrollbar，这里统一还原为 auto。
      style.textContent =
        '*{scrollbar-color:auto!important;scrollbar-width:auto!important}' +
        '::-webkit-scrollbar{width:14px;height:14px}::-webkit-scrollbar-thumb{background:#888}';
      document.head.append(style);
    });
  });
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.goto('/hr-dashboard/process');
  const listName = HR_PROCESS_COMPONENTS.find((item) => item.code === 'inFlightList')!.name;
  const list = article(page, listName);
  await expect(list.getByText(`${prefix}实例_0`, { exact: true })).toBeVisible();
  const body = list.locator('.ant-table-body');
  // 两轴都滚到中间；单元格涂成可逆推行列的纯色、文字透明，PNG 中按像素精确判定行列。
  const layout = await body.evaluate((node: HTMLElement) => {
    node.scrollIntoView({ block: 'center' });
    node.scrollTop = 250;
    node.scrollLeft = Math.round((node.scrollWidth - node.clientWidth) / 2);
    const frame = document.querySelector('.hr-board-png')!.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    const left = box.left - frame.left + node.clientLeft;
    const top = box.top - frame.top + node.clientTop;
    const rows = [...node.querySelectorAll<HTMLElement>('tbody > tr.ant-table-row')];
    let unpainted = 0;
    rows.forEach((row, r) =>
      [...row.children].forEach((cell, c) => {
        const style = (cell as HTMLElement).style;
        const marker = `rgb(${200 - 8 * r}, ${40 + 12 * c}, 91)`;
        // antd 单元格背景有 0.2s 过渡；关掉过渡让标记色立即生效，PNG 才是纯标记色（F-595）。
        style.transition = 'none';
        style.background = marker;
        style.color = 'transparent';
        if (getComputedStyle(cell).backgroundColor !== marker) unpainted += 1;
      }),
    );
    const at = (x: number, y: number) => {
      const cell = document.elementFromPoint(frame.left + x, frame.top + y)?.closest('td');
      const row = cell?.parentElement;
      return row ? { row: rows.indexOf(row as HTMLElement), column: [...row.children].indexOf(cell) } : null;
    };
    const right = left + node.clientWidth;
    const bottom = top + node.clientHeight;
    return {
      unpainted,
      gutter: { x: node.offsetWidth - node.clientWidth, y: node.offsetHeight - node.clientHeight },
      overflow: { x: node.scrollWidth - node.clientWidth, y: node.scrollHeight - node.clientHeight },
      scroll: { x: node.scrollLeft, y: node.scrollTop },
      client: { left: Math.round(left), top: Math.round(top), right: Math.floor(right), bottom: Math.floor(bottom) },
      edge: { right: at(right - 2, top + 20), bottom: at(left + 20, bottom - 2) },
    };
  });
  // 截图前标记色须已落到计算样式上，否则 PNG 里是过渡中途色，标记解不出、占位处断言也形同虚设。
  expect(layout.unpainted, '单元格标记色即时生效（无过渡中途色）').toBe(0);
  expect(layout.gutter, '两轴都有 14px 占位式滚动条').toEqual({ x: 14, y: 14 });
  expect(layout.overflow.x, '表格横向溢出').toBeGreaterThan(100);
  expect(layout.scroll.x).toBeGreaterThan(50);
  expect(layout.scroll.y).toBe(250);
  const png = await savePng(page);
  expect([png.width, png.height]).toEqual([png.rect.width, png.rect.height]);
  const { client, gutter, edge } = layout;
  const height = client.bottom - client.top - 4;
  const width = client.right - client.left - 4;

  const rightEdge = await markersIn(page, png, { x: client.right - 2, y: client.top + 2, width: 1, height });
  expect.soft(rightEdge.columns, '客户区右缘内侧是该处屏幕上的列').toEqual([edge.right!.column]);
  const rightGutter = { x: client.right + 1, y: client.top + 2, width: gutter.x - 2, height };
  expect.soft((await markersIn(page, png, rightGutter)).columns, '竖向滚动条占位处不得出现视口外的列').toEqual([]);

  const bottomEdge = await markersIn(page, png, { x: client.left + 2, y: client.bottom - 2, width, height: 1 });
  expect.soft(bottomEdge.rows, '客户区下缘内侧是该处屏幕上的行').toEqual([edge.bottom!.row]);
  const bottomGutter = { x: client.left + 2, y: client.bottom + 1, width, height: gutter.y - 2 };
  expect.soft((await markersIn(page, png, bottomGutter)).rows, '横向滚动条占位处不得出现视口外的行').toEqual([]);
});

test('AC-FE-R2f-10 单击锁、生成失败、空 Blob 与看板过大都不保存文件', async ({ page }) => {
  const blob = await controlBlob(page);
  const saved = countDownloads(page);
  await page.goto('/hr-dashboard/movement');
  await expect(download(page)).toBeEnabled();

  await blob.mode('hold');
  await download(page).click();
  await blob.held();
  await expect(page.getByRole('status').filter({ hasText: '正在生成图片' })).toBeVisible();
  await expect(download(page)).toBeDisabled();
  await download(page).dispatchEvent('click');
  await blob.mode('pass');
  const file = page.waitForEvent('download');
  await blob.release();
  await file;
  await expect(page.getByText('正在生成图片')).toHaveCount(0);
  expect(saved, '连击只生成一份').toHaveLength(1);

  for (const mode of ['null', 'empty']) {
    await blob.mode(mode);
    await download(page).click();
    await expect(page.getByRole('alert').filter({ hasText: '图片生成失败，请重试' })).toBeVisible();
    await expect(download(page)).toBeEnabled();
  }
  expect(saved).toHaveLength(1);

  await blob.mode('pass');
  await page.addStyleTag({ content: '.hr-board-png { min-height: 60000px; }' });
  await download(page).click();
  await expect(page.getByRole('alert').filter({ hasText: '看板过大，无法生成图片' })).toBeVisible();
  expect(saved).toHaveLength(1);
});

test('AC-FE-R2f-10/11 生成中换筛选、滚动、详情 403 或离开页面都丢弃结果', async ({ page }) => {
  const blob = await controlBlob(page);
  const saved = countDownloads(page);
  let denied = false;
  await page.route(paths.movementDetail, (route) => (denied ? route.fulfill({ status: 403 }) : movementDetail(route)));
  await page.goto('/hr-dashboard/movement');
  const table = article(page, '编制统计表');
  await expect(table.getByText(`${prefix}编制0`, { exact: true })).toBeVisible();
  await blob.mode('hold');
  const settle = async () => {
    await blob.release();
    await expect(page.getByText('正在生成图片')).toHaveCount(0);
  };

  await download(page).click();
  await blob.held();
  await choose(page, '部门', `${prefix}部门`);
  await query(page).click();
  await expect(page.locator('.page-filters > p')).toContainText(`${prefix}部门`);
  await settle();

  await download(page).click();
  await blob.held();
  await table.locator('.ant-table-body').evaluate((node) => node.scrollBy(0, 120));
  await settle();
  await expect(page.getByRole('alert').filter({ hasText: '图片生成失败，请重试' })).toBeVisible();

  denied = true;
  await download(page).click();
  await blob.held();
  const cell = page
    .locator('.hr-structure-grid > article')
    .first()
    .getByRole('button', { name: /^查看详情：/ });
  await cell.first().click();
  await expect(page.getByText('无权查看该看板', { exact: true })).toBeVisible();
  await settle();
  await expect(download(page), '当前请求被拒绝后停用下载').toBeDisabled();

  await page.goto('/hr-dashboard/movement');
  await expect(download(page)).toBeEnabled();
  await blob.mode('hold');
  await download(page).click();
  await blob.held();
  await tab(page, '人员结构分析').click();
  await expect(page.getByRole('heading', { name: '人员结构分析', level: 1 })).toBeVisible();
  await blob.release();
  await expect(download(page)).toBeEnabled();
  expect(saved, '版本、授权或页面变化后不得保存旧图').toEqual([]);
});

test('AC-FE-R2f-10/11 生成中编制表翻页（两页等高、滚动在顶部）丢弃上一页图片', async ({ page }) => {
  const blob = await controlBlob(page);
  const saved = countDownloads(page);
  await page.route(paths.movement, (route) => route.fulfill({ json: movement(3, '', 40) }));
  await page.goto('/hr-dashboard/movement');
  const table = article(page, '编制统计表');
  await expect(table.getByText(`${prefix}编制0`, { exact: true })).toBeVisible();
  await blob.mode('hold');
  await download(page).click();
  await blob.held();
  await table.locator('.ant-pagination-item-2').click();
  await expect(table.getByText(`${prefix}编制20`, { exact: true }), '第 2 页确实显示').toBeVisible();
  await expect(table.getByText(`${prefix}编制0`, { exact: true })).toHaveCount(0);
  await blob.mode('pass');
  await blob.release();
  await expect(page.getByText('正在生成图片')).toHaveCount(0);
  await expect(page.getByRole('alert').filter({ hasText: '图片生成失败，请重试' }), '翻页后丢弃旧页图片').toBeVisible();
  expect(saved, '生成中翻页不得保存上一页图片').toEqual([]);

  const png = await savePng(page);
  await same(page, png, table.locator('.ant-table-body'), '重新下载为第 2 页', 20);
});

test('AC-FE-R2f-11 迟到回执、401、换租户与无数据权限停用下载，真实零值可保存', async ({ page }) => {
  // 同 S3：切页签不取消在途请求，确保旧回执真的迟到落地。
  await page.addInitScript(() => {
    const fetch = window.fetch;
    window.fetch = (input, options) =>
      fetch(input, String(input).includes('/hr-movement?') ? { ...options, signal: undefined } : options);
  });
  let release!: () => void;
  const late = new Promise<void>((resolve) => (release = resolve));
  let reads = 0;
  let status = 200;
  await page.route(paths.movement, async (route) => {
    const tenant = route.request().headers()['x-tenant-id'];
    if (tenant === otherTenant) return route.fulfill({ json: movement(0, '新租户') });
    reads += 1;
    if (reads === 2) await late;
    if (status !== 200) return route.fulfill({ status, json: { error: { code: 'UNAUTHENTICATED' } } });
    return route.fulfill({ json: movement(3, reads > 1 ? '迟到' : '') });
  });
  await page.goto('/hr-dashboard/movement');
  await expect(download(page)).toBeEnabled();
  const pending = page.waitForRequest(paths.movement);
  await query(page).click();
  await pending;
  await expect(download(page), '等待迟到回执时不能下载旧图').toBeDisabled();
  await tab(page, '人员结构分析').click();
  await expect(download(page)).toBeEnabled();
  const settled = page.waitForResponse(paths.movement);
  release();
  await settled;
  await expect(page.getByText(`${prefix}迟到编制0`)).toHaveCount(0);

  status = 401;
  await tab(page, '人员流动分析').click();
  await expect(page.getByRole('heading', { name: '人员流动分析', level: 1 })).toBeVisible();
  // 先等登录态提示真正出现，避免在请求未完成（本来就停用）时提前通过。
  await expect(page.getByText('请选择演示身份或提供会话上下文')).toBeVisible();
  await expect(download(page), '401 交给会话态，停用下载').toBeDisabled();

  await snapshot(page, otherTenant);
  await page.goto('/hr-dashboard/movement');
  const table = article(page, '编制统计表');
  await expect(table.getByText(`${prefix}新租户编制0`, { exact: true })).toBeVisible();
  const png = await savePng(page);
  expect(png.requests).toEqual([]);
  await same(page, png, page.locator('.hr-structure-grid > article').first().locator('h2'), '新租户真实零值组件');
  await same(page, png, table.locator('.ant-table-body'), '新租户编制表', 20);

  await page.route(paths.management, (route) => route.fulfill({ json: management(false) }));
  await tab(page, '人事管理看板').click();
  await expect(page.getByText('无数据权限').first()).toBeVisible();
  await expect(download(page), '无数据权限停用下载').toBeDisabled();
});
