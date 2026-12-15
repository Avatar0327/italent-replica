import { OFFER_VIEWS } from '@italent/domain';
import { test, expect, snapshotFixture, tenant, user } from './fixtures.js';
import { listFixture, offerPermission, offerRow } from './offer-list-fixture.js';

const named = (name: string) => ({ name, exact: true });
test.beforeEach(async ({ page, context, baseURL }) => {
  await context.addCookies([
    { name: 'italent_demo_tenant', value: tenant, url: baseURL! },
    { name: 'italent_demo_user', value: user, url: baseURL! },
  ]);
  await page.unroute('**/api/tenant/**');
  await context.route('**/api/tenant/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/permission/me/snapshot')) return route.fulfill({ json: snapshotFixture });
    if (url.pathname.includes('/permission/me/objects/')) return route.fulfill({ json: offerPermission });
    if (url.pathname.endsWith('/offers/views')) return route.fulfill({ json: { items: OFFER_VIEWS } });
    if (url.pathname.endsWith(`/offers/${offerRow.id}/mail`))
      return route.fulfill({
        json: {
          offerId: offerRow.id,
          name: offerRow.name,
          recipient: offerRow.personalEmail,
          subject: '录用通知',
          notice: { title: '录用通知书', paragraphs: ['合成真实 ID 邮件'] },
          attachments: [],
          cc: [],
          bcc: [],
        },
      });
    if (url.pathname.endsWith(`/offers/${offerRow.id}`))
      return route.fulfill({ json: { ...offerRow, status: 'sent' } });
    return route.fulfill({ json: listFixture([offerRow]) });
  });
});

test('AC-FE-F298 列表到重新读取的详情再到邮件，保留真实 ID 与名称', async ({ page, context }) => {
  await page.goto('/offers');
  await page.getByRole('button', named(offerRow.name)).click();
  const detail = page.getByRole('dialog');
  for (const name of [
    offerRow.departmentName,
    offerRow.departmentFullName,
    offerRow.positionName,
    offerRow.postName,
    offerRow.directManagerName,
  ])
    await expect(detail.getByText(name, { exact: true })).toBeVisible();
  const opened = context.waitForEvent('page');
  await detail.getByRole('button', named('查看Offer邮件')).click();
  const mail = await opened;
  await expect(mail).toHaveURL(new RegExp(`/offers/${offerRow.id}/mail$`));
  await expect(mail.getByRole('heading', named(offerRow.name))).toBeVisible();
  expect(await mail.evaluate(() => window.opener)).toBeNull();
  await expect(page).toHaveURL(/\/offers$/);
  await mail.close();
});

for (const [label, field, name] of [
  ['部门', 'departmentId', 'departmentName'],
  ['职位', 'positionId', 'positionName'],
  ['职务', 'postId', 'postName'],
] as const) {
  test(`AC-FE-F298 ${label}筛选名称为 label，提交仍为 ID`, async ({ page }) => {
    await page.goto('/offers');
    await page.getByRole('button', named('待发二级视图')).click();
    await page.getByRole('menuitem', named('未发起审批')).click();
    await page.getByRole('button', named(`${label} ▾`)).click();
    await page.getByRole('combobox', named(label)).click();
    const request = page.waitForRequest((r) => new URL(r.url()).searchParams.get(field) === offerRow[field]);
    await page
      .locator('.ant-select-dropdown:visible .ant-select-item-option-content')
      .getByText(offerRow[name], { exact: true })
      .click();
    const url = new URL((await request).url());
    expect(url.searchParams.get(field)).toBe(offerRow[field]);
    expect(url.searchParams.get('page')).toBe('1');
    expect(url.searchParams.get('view')).toBe('unsubmitted');
  });
}

test('AC-FE-F650a2 新建实习生：下拉进入，载荷含实习全部必填，校招入口禁用', async ({ page, context }) => {
  const editable = ['entry', 'name', 'personalEmail', 'plannedEntryDate', 'departmentId'];
  const viewableFields = [...offerPermission.viewableFields, 'entry', 'revision'];
  const writer = {
    ...offerPermission,
    viewableFields,
    dataOperations: { read: true, create: true },
    editableFields: editable,
  };
  await context.route('**/api/tenant/permission/me/objects/**', (route) =>
    route.fulfill({ json: { ...writer, buttons: [{ buttonCode: 'create', level: 'list' }] } }),
  );
  // 后端 201 = offerDto（表行去租户 + 派生列），不带列表的 rowActions / 名称列。
  const created = { id: '40000000-0000-4000-8000-000000000653', revision: 1, entry: 'intern', offerType: 'intern' };
  Object.assign(created, {
    source: 'new_hire',
    status: 'pending',
    approvalStatus: 'unsubmitted',
    hasPendingEntry: false,
  });
  await context.route('**/api/tenant/offers', (route) =>
    route.request().method() === 'POST' ? route.fulfill({ status: 201, json: created }) : route.fallback(),
  );
  const department = { id: offerRow.departmentId, name: offerRow.departmentName };
  await context.route('**/api/tenant/org/organizations?*', (route) =>
    // 与真实读口外层一致（org/routes.ts GET /organizations）：items、total、hasDataPermission。
    route.fulfill({ json: { items: [department], total: 1, hasDataPermission: true } }),
  );
  await page.goto('/offers');
  await page.getByRole('button', named('新建实习Offer ▾')).click();
  await expect(page.getByRole('menuitem', named('校招生提前实习'))).toHaveAttribute('aria-disabled', 'true');
  await page.getByRole('menuitem', named('新建实习生')).click();
  const form = page.locator('.form-overlay');
  await form.locator('#name').fill('合成实习生');
  await form.locator('#personalEmail').fill('intern653@example.com');
  await form.locator('#plannedEntryDate').fill('2026-12-20');
  await form.locator('.ant-select-selector').click();
  await page.locator('.ant-select-dropdown:visible .ant-select-item-option').getByText(department.name).click();
  const posted = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/api/tenant/offers'));
  await form.getByRole('button', { name: /^保 ?存$/ }).click();
  const body = { entry: 'intern', name: '合成实习生', personalEmail: 'intern653@example.com' };
  const departmentId = department.id;
  expect((await posted).postDataJSON()).toEqual({ ...body, plannedEntryDate: '2026-12-20', departmentId });
  await expect(form).toBeHidden();
});

// r4 P2-7②：编辑回查迟到成功引发列表重读 503 时新建抽屉开着，遮罩挡住列表上的“重新加载”；
// 抽屉里的重试入口须能用正常鼠标点击（不用 force、不直接调 DOM click），重试成功后草稿仍在、不多写。
test('AC-FE-F650a2 列表重读 503 时抽屉内重新加载：草稿保留，只有原 PUT 一次写', async ({ page, context }) => {
  const fields = ['entry', 'name', 'personalEmail', 'plannedEntryDate', 'departmentId'];
  const row = { ...offerRow, revision: 7, rowActions: { primary: ['edit'], menu: [] } };
  const writer = {
    ...offerPermission,
    viewableFields: [...offerPermission.viewableFields, 'entry', 'revision'],
    dataOperations: { read: true, create: true, update: true },
    editableFields: fields,
    buttons: [
      { buttonCode: 'create', level: 'list' },
      { buttonCode: 'update', level: 'detail' },
    ],
  };
  const writes: string[] = [];
  page.on('request', (r) => r.url().includes('/api/tenant/offers') && r.method() !== 'GET' && writes.push(r.method()));
  let listStatus = 200;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await context.route('**/api/tenant/permission/me/objects/**', (route) => route.fulfill({ json: writer }));
  await context.route('**/api/tenant/offers?*', (route) =>
    listStatus === 200
      ? route.fulfill({ json: listFixture([row]) })
      : route.fulfill({ status: 503, json: { error: { code: 'UNAVAILABLE' } } }),
  );
  const department = { id: row.departmentId, name: row.departmentName };
  await context.route('**/api/tenant/org/organizations?*', (route) =>
    route.fulfill({ json: { items: [department], total: 1, hasDataPermission: true } }),
  );
  await context.route(`**/api/tenant/offers/${row.id}/editing`, (route) => route.fulfill({ json: row }));
  // 编辑保存断网：结果未知，列表留查询入口。
  await context.route(`**/api/tenant/offers/${row.id}`, (route) =>
    route.request().method() === 'PUT' ? route.abort('internetdisconnected') : route.fallback(),
  );
  await context.route('**/api/tenant/commands/*/result', async (route) => {
    const commandId = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-2)!);
    await held;
    row.revision = 8;
    const result = { commandId, status: 'succeeded', commandType: 'PUT /api/tenant/offers/:id', businessType: 'offer' };
    const done = { businessId: row.id, revision: 8, httpStatus: 200, completedAt: '2026-12-15T02:00:00.000Z' };
    await route.fulfill({ json: { ...result, ...done } });
  });
  await page.goto('/offers');
  await page.getByRole('button', named('Offer编辑')).click();
  const form = page.locator('.form-overlay');
  await form.locator('#name').fill('合成甲修改');
  await form.getByRole('button', { name: /^保 ?存$/ }).click();
  await form.getByRole('button', { name: /^取 ?消$/ }).click();
  await page.getByRole('button', named('查询结果')).click();
  await page.getByRole('button', named('新建实习Offer ▾')).click();
  await page.getByRole('menuitem', named('新建实习生')).click();
  await form.locator('#name').fill('合成新建草稿');
  listStatus = 503;
  release();
  const retry = form.getByRole('button', named('重新加载'));
  await expect(retry).toBeVisible();
  listStatus = 200;
  await retry.click();
  await expect(retry).toBeHidden();
  await expect(form.locator('#name')).toHaveValue('合成新建草稿');
  expect(writes).toEqual(['PUT']);
});
