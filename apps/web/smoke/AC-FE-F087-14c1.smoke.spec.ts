// F-087-14c1 浏览器验收：持有职责转交对象时任职应用下出现“职责转交”菜单，三页签可切换并按 tab 读记录；
// 无本对象时看不到菜单。夹具形状：记录 = GET /duty-transfers/records 的 { total, items: DutyRecordView[] }
// （apps/api/src/modules/duty-transfer/records.ts）；人员名 = GET /personnel/employees/:id 的 { id, name }。数据全部为合成值。
import type { Page } from '@playwright/test';
import { expect, seedDemoUser, snapshotFixture, test } from './fixtures.js';

const OBJECT = 'TenantBase.DutyTransferCommon';
const FIELDS = ['employeeId', 'receiverId', 'dutyType', 'dutyDetails', 'status', 'transferDate'].concat([
  'transferTime',
  'batchId',
  'source',
  'operatorId',
]);
const E1 = '87140000-0000-4000-8000-000000000001';
const E2 = '87140000-0000-4000-8000-000000000002';
const record = {
  id: '81400000-0000-4000-8000-000000000001',
  employeeId: E1,
  receiverId: E2,
  dutyType: 1,
  dutyDetails: '合成研发部 负责人',
  status: 0,
  transferDate: '2026-11-02',
  transferTime: null,
  batchId: null,
  source: 1,
  operatorId: null,
  failure: null,
};

async function setup(page: Page, granted: boolean) {
  const tabs: (string | null)[] = [];
  const apps = snapshotFixture.apps.map((app) =>
    app.app === 'transfer' && granted ? { ...app, entryObjects: [...app.entryObjects, OBJECT] } : app,
  );
  await page.route('**/api/tenant/permission/me/snapshot', (route) =>
    route.fulfill({ json: { ...snapshotFixture, apps } }),
  );
  await page.route(`**/api/tenant/permission/me/objects/${OBJECT}`, (route) =>
    route.fulfill({
      json: { objectCode: OBJECT, dataOperations: {}, viewableFields: FIELDS, editableFields: [], buttons: [] },
    }),
  );
  await page.route('**/api/tenant/duty-transfers/records?*', (route) => {
    tabs.push(new URL(route.request().url()).searchParams.get('tab'));
    return route.fulfill({ json: { total: 1, items: [record] } });
  });
  await page.route('**/api/tenant/personnel/employees/*', (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1);
    return route.fulfill({ json: { id, name: id === E1 ? '合成员工甲' : '合成员工乙' } });
  });
  await seedDemoUser(page);
  return tabs;
}

test('F-087-14c1 管理员可见职责转交菜单，三页签切换后按页签读记录', async ({ page }) => {
  const tabs = await setup(page, true);
  await page.goto('/transfer');
  await page.getByRole('menuitem', { name: '职责转交', exact: true }).click();
  await expect(page).toHaveURL(/\/duty-transfers$/);
  const table = page.locator('.duty-transfer-page table');
  await expect(table.locator('thead th')).toHaveText([
    '被转交人',
    '数据来源',
    '职责类型',
    '职责描述',
    '接收人',
    '转交状态',
    '转交时间',
  ]);
  await expect(table.locator('tbody tr.ant-table-row').first()).toContainText('合成员工甲');
  await page.getByRole('tab', { name: '待生效转交记录' }).click();
  await expect(table.locator('thead th')).toHaveText([
    '被转交人',
    '职责类型',
    '职责描述',
    '转交日期',
    '接收人',
    '操作人',
  ]);
  await expect(table.locator('tbody')).toContainText('2026-11-02');
  await page.getByRole('tab', { name: '已完成转交记录' }).click();
  // 开发模式 StrictMode 会让首个读取发两次（前一次被中止），按相邻去重后核对页签顺序。
  await expect.poll(() => tabs.filter((tab, i) => tab !== tabs[i - 1])).toEqual(['all', 'pending', 'completed']);
});

test('F-087-14c1 无职责转交对象的账号看不到菜单', async ({ page }) => {
  await setup(page, false);
  await page.goto('/transfer');
  await expect(page.getByRole('menuitem', { name: '离职管理', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: '职责转交', exact: true })).toHaveCount(0);
});
