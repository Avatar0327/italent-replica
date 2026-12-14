import { test, expect, seedDemoUser, snapshotFixture } from './fixtures.js';
import type { Page } from '@playwright/test';

// F-651E2：办理人待办 → 任务详情抽屉 → 填表提交 → 回读待办。夹具形状同后端真实返回：
// 列表 { items, todos }（integration-task-routes），详情带 formFields / formValues（integration-task-read projectTask），
// 办理回执 { id, revision, status }（integration-task-complete）。
const object = 'TenantBase.OnboardingIntegration';
const id = '40000000-0000-4000-8000-000000000001';
const task = { id, name: '合成任务', description: '合成描述', status: 'open', revision: 3, dueOn: '2026-12-20' };
// antd 会在两个汉字的按钮文字中间插空格（“提 交”），按钮名按去空白匹配。
const submit = /^提\s*交$/;
const detail = /^详\s*情$/;
const formFields = [{ code: 'note', label: '合成说明', kind: 'text', required: true }];

async function integration(page: Page, buttons: object[]) {
  let todos = [task];
  const posts: unknown[] = [];
  // 入口对象随快照下发（GET /permission/me/snapshot apps[].entryObjects），本人融入计划挂在调动应用下。
  const apps = snapshotFixture.apps.map((app) =>
    app.app === 'transfer' ? { ...app, entryObjects: [...app.entryObjects, object] } : app,
  );
  await page.route('**/api/tenant/permission/me/snapshot', (route) =>
    route.fulfill({ json: { ...snapshotFixture, apps } }),
  );
  await page.route('**/api/tenant/permission/me/objects/**', (route) =>
    route.fulfill({
      json: {
        objectCode: object,
        dataOperations: { view: true, update: true },
        viewableFields: ['id', 'name', 'description', 'status', 'revision', 'dueOn', 'formValues'],
        editableFields: ['formValues'],
        buttons,
      },
    }),
  );
  await page.route('**/api/tenant/onboarding/my/integration/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/complete')) {
      posts.push(route.request().postDataJSON());
      todos = [];
      return route.fulfill({ json: { id, revision: 4, status: 'completed' } });
    }
    if (path.includes('/tasks/')) return route.fulfill({ json: { ...task, formFields, formValues: null } });
    return route.fulfill({ json: { items: [], todos } });
  });
  await seedDemoUser(page);
  await page.goto('/my-integration');
  await page.getByRole('tab', { name: '办理人待办' }).click();
  await page.getByRole('button', { name: detail }).click();
  return posts;
}

test('AC-FE-F651E2 办理人打开任务详情填写表单提交，成功后回读待办', async ({ page }) => {
  const posts = await integration(page, [{ buttonCode: 'BE16.IntegrationComplete', level: 'detail' }]);
  const drawer = page.locator('.integration-task');
  await expect(drawer).toContainText('合成描述');
  await drawer.getByLabel('合成说明').fill('合成办理意见');
  await drawer.getByRole('button', { name: submit }).click();
  await expect(drawer).toHaveCount(0);
  await expect(page.getByRole('button', { name: detail })).toHaveCount(0);
  expect(posts).toEqual([{ values: { note: '合成办理意见' } }]);
});

test('AC-FE-F651E2 缺办理按钮时只读查看，不显示提交', async ({ page }) => {
  await integration(page, []);
  const drawer = page.locator('.integration-task');
  await expect(drawer).toContainText('合成说明');
  await expect(drawer.getByRole('button', { name: submit })).toHaveCount(0);
});
