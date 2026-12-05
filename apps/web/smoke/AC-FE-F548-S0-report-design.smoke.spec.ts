import { expect, snapshotFixture, tenant, test, user } from './fixtures.js';

const objectCode = 'TenantBase.HrReportDesign';

for (const canView of [false, true]) {
  test(`AC-HA-F548-01 报表设计入口与直链按对象查看权显示（查看权 ${canView}）`, async ({ page, baseURL }) => {
    await page.context().addCookies([
      { name: 'italent_demo_tenant', value: tenant, url: baseURL! },
      { name: 'italent_demo_user', value: user, url: baseURL! },
    ]);
    await page.route('**/permission/me/snapshot', (route) =>
      route.fulfill({
        json: {
          ...snapshotFixture,
          apps: snapshotFixture.apps.map((app) =>
            app.app === 'staff'
              ? { ...app, entryObjects: [...app.entryObjects, 'TenantBase.HrRoster', ...(canView ? [objectCode] : [])] }
              : app,
          ),
        },
      }),
    );

    await page.goto('/hr-report-design');
    const sidebar = page.locator('.shell-sidebar');
    const entry = sidebar.getByText('报表设计', { exact: true });
    const workspace = page.locator('.shell-workspace');
    if (canView) {
      await expect(entry).toBeVisible();
      await expect(workspace.getByRole('heading', { name: '报表设计' })).toBeVisible();
      await expect(workspace.getByRole('button', { name: '新建报表' })).toHaveCount(0);
    } else {
      await expect(workspace.getByText('暂无访问权限', { exact: true })).toBeVisible();
      await expect(entry).toHaveCount(0);
    }
    await expect(sidebar.getByText('报表', { exact: true })).toBeVisible();
  });
}
