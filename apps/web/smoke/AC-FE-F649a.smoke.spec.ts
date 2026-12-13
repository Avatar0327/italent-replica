import type { Page, Route } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { entryId, nextId, objectGrant, setupEntries } from './entry-fixtures.js';

async function entries(page: Page, baseURL: string, omit?: string) {
  const state = await setupEntries(page, baseURL);
  const objects: string[] = [];
  await page.route('**/permission/me/objects/*', (route) => {
    const code = new URL(route.request().url()).pathname.split('.').at(-1)!;
    objects.push(code);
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
  const choose = async (label: string, option: string) => {
    const control = page.getByRole('combobox', { name: label });
    await expect(control).toBeAttached();
    await page.locator('.page-filters .ant-select').filter({ has: control }).click();
    await page.locator('.ant-select-dropdown:visible').getByTitle(option, { exact: true }).click();
  };
  return { queries, choose, objects, row, revoke: (field: string) => (omit = field) };
}

test('F-649a 状态联合筛选回第一页、清除勾选，跨页保留，切视图重置', async ({ page, baseURL }) => {
  const { queries, choose } = await entries(page, baseURL!);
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
    const { objects } = await entries(page, baseURL!, omit);
    await expect(page.getByRole('combobox', { name: visible })).toBeAttached();
    await expect(page.getByRole('combobox', { name: hidden })).toHaveCount(0);
    await expect(page.getByRole('columnheader', { name: hidden })).toHaveCount(0);
    const source = hidden === '信息采集状态' ? 'OnboardingCollection' : 'OnboardingMaterial';
    expect(objects.includes(source)).toBe(!omit.startsWith('EmploymentRecord.'));
    await expect(page.getByText(value, { exact: true })).toHaveCount(0);
  });
}

for (const first of [0, 1]) {
  test(`F-649a 延迟删除回执时切筛选，${first ? '写后刷新' : '筛选查询'}先返回`, async ({ page, baseURL }) => {
    const { choose, row } = await entries(page, baseURL!);
    await page.getByRole('tab', { name: '已取消入职' }).click();
    await page.getByRole('button', { name: '删除人员', exact: true }).click();
    let deletion: Route | undefined;
    await page.route(`**/pending-entries/${entryId}`, (route) => {
      deletion = route;
    });
    await page.getByRole('button', { name: '是', exact: true }).click();
    await expect.poll(() => deletion?.request().method()).toBe('DELETE');
    const reads: Route[] = [];
    await page.route('**/pending-entries?*', (route) => {
      reads.push(route);
    });
    await choose('入职材料状态', '未交齐');
    await expect.poll(() => reads.length).toBe(1);
    await deletion!.fallback();
    await expect.poll(() => reads.length).toBe(2);
    for (const index of [first, 1 - first]) {
      const route = reads[index]!;
      const item = index ? { ...row, id: nextId, name: '筛选后剩余人员' } : row;
      await route.fulfill({ json: { items: [item] } });
      await (await route.request().response())!.finished();
    }
    await expect(page.getByText('筛选后剩余人员')).toBeVisible();
    await expect(page.locator('.entries-page .ant-spin-spinning')).toHaveCount(0);
    for (const read of reads)
      expect(Object.fromEntries(new URL(read.request().url()).searchParams)).toMatchObject({
        view: 'cancelled',
        materialStatus: 'partial',
        page: '1',
      });
  });
}

test('F-649a 选中筛选后撤权，重试只带仍可见条件回首页', async ({ page, baseURL }) => {
  const { choose, revoke, queries } = await entries(page, baseURL!);
  await choose('信息采集状态', '未发送');
  await choose('入职材料状态', '未交齐');
  await expect.poll(() => queries.at(-1)?.get('materialStatus')).toBe('partial');
  revoke('OnboardingCollection.status');
  const retries: URLSearchParams[] = [];
  await page.route('**/pending-entries?*', (route) => {
    const query = new URL(route.request().url()).searchParams;
    retries.push(query);
    if (!query.has('collectionStatus')) return route.fallback();
    return route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN' } } });
  });
  await page.getByRole('button', { name: '下一页' }).click();
  await page.getByRole('button', { name: '重新加载' }).click();
  await expect.poll(() => retries.length).toBeGreaterThan(1);
  expect(retries.slice(1).map((q) => Object.fromEntries(q))).toEqual([
    { view: 'all', page: '1', pageSize: '30', materialStatus: 'partial' },
  ]);
  await expect(page.getByText('合成人员1')).toBeVisible();
  await expect(page.getByRole('combobox', { name: '信息采集状态' })).toHaveCount(0);
  await expect(page.getByRole('columnheader', { name: '信息采集状态' })).toHaveCount(0);
});

for (const when of ['复核中', '材料权限 503', '材料权限断网', '复核完成'] as const) {
  test(`F-649a2 ${when}收到删除成功回执，复核确认后只按有权条件查询`, async ({ page, baseURL }) => {
    const { choose, revoke, row, queries } = await entries(page, baseURL!);
    await page.getByRole('tab', { name: '已取消入职' }).click();
    await choose('信息采集状态', '未发送');
    await choose('入职材料状态', '未交齐');
    await expect.poll(() => queries.at(-1)?.get('materialStatus')).toBe('partial');
    let deletion: Route | undefined;
    let permission: Route | undefined;
    await page.route(`**/pending-entries/${entryId}`, (route) => {
      deletion = route;
    });
    await page.getByRole('button', { name: '删除人员', exact: true }).click();
    await page.getByRole('button', { name: '是', exact: true }).click();
    await expect.poll(() => deletion?.request().method()).toBe('DELETE');
    revoke('OnboardingCollection.status');
    if (when === '复核完成')
      await page.route('**/permission/me/objects/TenantBase.OnboardingCollection', (route) =>
        route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN' } } }),
      );
    await page.route(
      '**/permission/me/objects/TenantBase.OnboardingMaterial',
      (route) => {
        permission = route;
      },
      { times: 1 },
    );
    const reads: URLSearchParams[] = [];
    await page.route('**/pending-entries?*', (route) => {
      const query = new URL(route.request().url()).searchParams;
      if (query.get('page') === '2') return route.fulfill({ status: 403, json: { error: { code: 'FORBIDDEN' } } });
      reads.push(query);
      const items = [{ ...row, id: nextId, name: '复核结果' + reads.length }];
      return route.fulfill({ json: { items } });
    });
    const retry = page.getByRole('button', { name: '重新加载' });
    await page.getByRole('button', { name: '下一页' }).click();
    await retry.click();
    await expect.poll(() => !!permission).toBe(true);
    const failed = when === '材料权限 503' || when === '材料权限断网';
    if (failed) {
      if (when === '材料权限断网') await permission!.abort();
      else await permission!.fulfill({ status: 503, json: { error: { code: 'SERVICE_UNAVAILABLE' } } });
      await expect(page.getByText('权限复核失败，请重新加载')).toBeVisible();
      await expect(page.locator('.page-filters').getByText('未交齐', { exact: true })).toBeVisible();
      await expect(retry).toBeEnabled();
    } else if (when === '复核完成') {
      await permission!.fallback();
      await expect(page.getByText('复核结果1')).toBeVisible();
    }
    await deletion!.fallback();
    await expect(page.getByText('操作成功', { exact: true })).toBeVisible();
    if (when !== '复核完成') {
      expect(reads).toHaveLength(0);
      if (failed) await retry.click();
      else await permission!.fallback();
    }
    const count = when === '复核完成' ? 2 : 1;
    await expect(page.getByText('复核结果' + count)).toBeVisible();
    expect(reads).toHaveLength(count);
    for (const query of reads)
      expect(Object.fromEntries(query)).toEqual({
        view: 'cancelled',
        page: '1',
        pageSize: '30',
        materialStatus: 'partial',
      });
    await expect(page.getByRole('combobox', { name: '信息采集状态' })).toHaveCount(0);
  });
}

for (const refresh of ['返回旧行', '失败'] as const) {
  test(`F-649a2 删除成功后刷新${refresh}，同一行不能再发删除`, async ({ page, baseURL }) => {
    const { row } = await entries(page, baseURL!);
    await page.getByRole('tab', { name: '已取消入职' }).click();
    const remove = page.getByRole('button', { name: '删除人员', exact: true });
    await expect(remove).toBeEnabled();
    const deletes: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'DELETE') deletes.push(request.url());
    });
    const held: Route[] = [];
    await page.route('**/pending-entries?*', (route) => {
      held.push(route);
    });
    await remove.click();
    await page.getByRole('button', { name: '是', exact: true }).click();
    await expect(page.getByText('操作成功', { exact: true })).toBeVisible();
    await expect.poll(() => held.length).toBe(1);
    await expect.poll(() => deletes.length).toBe(1);
    await expect(remove).toHaveCount(0);
    if (refresh === '失败') await held[0]!.fulfill({ status: 503, json: { error: { code: 'SERVICE_UNAVAILABLE' } } });
    else await held[0]!.fulfill({ json: { items: [{ ...row, name: '刷新旧行' }] } });
    await (await held[0]!.request().response())!.finished();
    if (refresh === '失败') await expect(page.getByRole('button', { name: '重新加载' })).toBeVisible();
    await expect(page.getByText('刷新旧行')).toHaveCount(0);
    await expect(remove).toHaveCount(0);
    expect(deletes).toHaveLength(1);
  });
}
