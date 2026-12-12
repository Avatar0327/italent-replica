import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { objectGrant, setupEntries } from './entry-fixtures.js';

async function entries(page: Page, baseURL: string, omit?: string) {
  const state = await setupEntries(page, baseURL);
  await page.route('**/permission/me/objects/*', (route) => {
    const code = new URL(route.request().url()).pathname.split('.').at(-1)!;
    const grant = objectGrant(`TenantBase.${code}`);
    grant.viewableFields.push('collectionStatus', 'materialStatus', 'preparationStatus', 'status', 'required');
    grant.viewableFields = grant.viewableFields.filter((key) => `${code}.${key}` !== omit);
    return route.fulfill({ json: grant });
  });
  const row = {
    ...state.row,
    preparationStatus: 'in_progress',
    collectionStatus: 'not_sent',
    materialStatus: 'partial',
  };
  const queries: URLSearchParams[] = [];
  await page.route('**/pending-entries?*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    queries.push(query);
    const items = [{ ...row, name: '合成人员' + query.get('page') }];
    return route.fulfill({ json: { items, hasMore: true } });
  });
  await page.reload();
  await expect(page.getByText('合成人员1', { exact: true })).toBeVisible();
  return queries;
}

test('F-649a 状态联合筛选回第一页、清除勾选，跨页保留，切视图重置', async ({ page, baseURL }) => {
  const queries = await entries(page, baseURL!);
  const choose = async (label: string, option: string) => {
    const control = page.getByRole('combobox', { name: label });
    await expect(control).toBeAttached();
    await page.locator('.page-filters .ant-select').filter({ has: control }).click();
    await page.locator('.ant-select-dropdown:visible').getByTitle(option, { exact: true }).click();
  };
  const next = page.getByRole('button', { name: '下一页' });
  await next.click();
  await expect(page.getByText('合成人员2')).toBeVisible();
  await page.locator('tr[data-row-key] input[type=checkbox]').check();
  await choose('信息采集状态', '未发送');
  await expect(page.getByText('合成人员1')).toBeVisible();
  await expect(page.locator('tr[data-row-key] input[type=checkbox]')).not.toBeChecked();
  await choose('入职材料状态', '未交齐');
  const latest = () => Object.fromEntries(queries.at(-1)!);
  const both = { collectionStatus: 'not_sent', materialStatus: 'partial' };
  await expect.poll(latest).toMatchObject({ ...both, view: 'all', page: '1' });
  await next.click();
  await expect.poll(latest).toMatchObject({ ...both, page: '2' });
  await page.locator('.page-filters .ant-select').first().hover();
  await page.locator('.page-filters .ant-select-clear').first().click();
  await expect.poll(latest).toEqual({ view: 'all', page: '1', pageSize: '30', materialStatus: 'partial' });
  await page.getByRole('tab', { name: '今日待入职' }).click();
  await expect.poll(latest).toEqual({ view: 'today', page: '1', pageSize: '30' });
});

test('F-649a 列表展示姓名、入职日和三项状态', async ({ page, baseURL }) => {
  await entries(page, baseURL!);
  const row = page.getByRole('row').filter({ hasText: '合成人员1' });
  for (const value of ['2026-10-15', '进行中', '未发送', '未交齐']) await expect(row).toContainText(value);
});

test('F-649a 列表 403 清除行并屏蔽原文', async ({ page, baseURL }) => {
  await entries(page, baseURL!);
  const denied = { error: { code: 'FORBIDDEN', message: '不可披露详情' } };
  await page.route('**/pending-entries?*', (route) => route.fulfill({ status: 403, json: denied }));
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.getByText('暂无访问权限', { exact: true })).toBeVisible();
  await expect(page.getByText(/合成人员1|不可披露详情/)).toHaveCount(0);
});

for (const [omit, hidden, visible, value] of [
  ['EmploymentRecord.collectionStatus', '信息采集状态', '入职材料状态', '未发送'],
  ['OnboardingCollection.status', '信息采集状态', '入职材料状态', '未发送'],
  ['EmploymentRecord.materialStatus', '入职材料状态', '信息采集状态', '未交齐'],
  ['OnboardingMaterial.required', '入职材料状态', '信息采集状态', '未交齐'],
  ['OnboardingMaterial.status', '入职材料状态', '信息采集状态', '未交齐'],
] as const) {
  test(`F-649a 缺 ${omit} 隐藏对应筛选与状态`, async ({ page, baseURL }) => {
    await entries(page, baseURL!, omit);
    await expect(page.getByRole('combobox', { name: visible })).toBeAttached();
    await expect(page.getByRole('combobox', { name: hidden })).toHaveCount(0);
    await expect(page.getByText(value, { exact: true })).toHaveCount(0);
  });
}
